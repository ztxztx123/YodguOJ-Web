"""通过真实 Flask 会话、临时 SQLite 和官方 A+B ZIP 验证出题与可见性。"""
import hashlib
import io
import json
import re
import tempfile
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from unittest.mock import patch

from app import create_app
from oj import auth, packages
from oj.db import get_db


SAMPLE = (Path(__file__).resolve().parents[1] / "examples" / "A+B.zip").read_bytes()
DIGEST = hashlib.sha256(SAMPLE).hexdigest()
PASSWORD = "Test-pass-028"
TEACHER = "/teacher/problems"
STUDENT = "/student/problems"


def replacement():
    """构造限制不同的新题包，能区分改标题时继承的是历史包还是最新包。"""
    buf = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(SAMPLE)) as source, zipfile.ZipFile(buf, "w") as target:
        for name in source.namelist():
            data = source.read(name)
            if name == "problem.json":
                meta = json.loads(data)
                meta.update(title="新版本", time_limit_ms=3000, memory_limit_mib=512)
                data = json.dumps(meta, ensure_ascii=False).encode()
            elif name == "statement.md":
                data = "未发布的新版题面".encode()
            target.writestr(name, data)
    return buf.getvalue()


class ProblemTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.config = {"TESTING": True, "INSTANCE_PATH": temp.name}
        self.app = create_app(self.config)
        cli = self.app.test_cli_runner().invoke(
            args=["init-admin", "--username", "admin", "--display-name", "管理员"],
            input=f"{PASSWORD}\n{PASSWORD}\n",
        )
        self.assertEqual(cli.exit_code, 0, cli.output)
        self.teacher = self.account("teacher1", "teacher")

    def login(self, username):
        client = self.app.test_client()

        def token(path):
            result = client.get(path)
            self.assertEqual(result.status_code, 200)
            return re.search(r'<meta name="csrf-token" content="([^"]+)"', result.text).group(1)

        result = client.post("/login", json={"username": username, "password": PASSWORD},
                             headers={"X-CSRF-Token": token("/login")})
        self.assertEqual(result.status_code, 200, result.text)
        client.environ_base["HTTP_X_CSRF_TOKEN"] = token("/")
        return client

    def account(self, username, role):
        result = self.app.test_cli_runner().invoke(
            args=["create-user", "--admin", "admin", "--username", username,
                  "--display-name", username, "--role", role],
            input=f"{PASSWORD}\n{PASSWORD}\n{PASSWORD}\n",
        )
        self.assertEqual(result.exit_code, 0, result.output)
        return self.login(username)

    def upload(self, path=TEACHER, content=SAMPLE):
        response = self.teacher.post(path, data={"package": (io.BytesIO(content), "题包.zip")})
        self.assertEqual(response.status_code, 201, response.text)
        return response.json["problem"]

    def test_public_visibility_and_version_lifetime(self):
        student = self.account("reader", "student")
        draft = self.upload()
        pid = draft["id"]
        edit, read = f"{TEACHER}/{pid}", f"{STUDENT}/{pid}"
        self.assertEqual(draft["state"], "draft")
        self.assertIsNone(draft["published"])
        self.assertEqual(student.get(read).status_code, 404)
        self.assertEqual(student.get(STUDENT).json["problems"], [])
        self.assertEqual(draft["versions"][0]["testCount"], 5)
        self.assertEqual(self.teacher.get(edit).json["problem"], draft)
        self.assertEqual(self.teacher.post(edit + "/publish", json={"version": 1}).status_code, 200)

        first = student.get(read).json["problem"]
        self.assertEqual(set(first), {"id", "title", "statement", "version", "timeLimitMs",
                                      "memoryLimitMib", "level", "tag"})
        self.assertIn("样例输入 1", first["statement"])
        self.assertIn("样例输出 2", first["statement"])
        self.assertEqual(first["version"], 1)
        self.assertNotIn("statement", student.get(STUDENT).json["problems"][0])
        for path in ("/teacher/example.zip", "/examples/A+B.zip", "/static/js/example.js",
                     f"/packages/{DIGEST}.zip", f"/internal/packages/{DIGEST}"):
            self.assertIn(student.get(path).status_code, (403, 404))

        v2 = self.upload(edit + "/versions", replacement())
        self.assertEqual(v2["published"], 1)
        self.assertEqual(student.get(read).json["problem"], first)
        markdown = "    保留缩进\n\n新题面\n"
        v3 = self.teacher.post(edit + "/versions", json={
            "baseVersion": 1, "title": "  编辑旧版  ", "statement": markdown,
        }).json["problem"]
        self.assertEqual(v3["published"], 1)
        self.assertEqual(v3["versions"][:2], v2["versions"])
        self.assertEqual(student.get(read).json["problem"], first)

        self.teacher.post(edit + "/publish", json={"version": 2})
        new = student.get(read).json["problem"]
        self.assertEqual((new["timeLimitMs"], new["memoryLimitMib"]), (3000, 512))
        self.assertEqual(new["statement"], "未发布的新版题面")
        self.teacher.post(edit + "/publish", json={"version": 3})
        edited = student.get(read).json["problem"]
        self.assertEqual(edited["title"], "编辑旧版")
        self.assertEqual(edited["statement"], markdown)
        self.assertEqual(edited["timeLimitMs"], first["timeLimitMs"])

        self.assertEqual(self.teacher.post(edit + "/unpublish", json={"version": 3}).status_code, 200)
        self.assertEqual(student.get(read).status_code, 404)
        withdrawn = self.upload(edit + "/versions")
        self.assertEqual(withdrawn["state"], "withdrawn")
        self.assertIsNone(withdrawn["published"])
        self.assertEqual(student.get(STUDENT).json["problems"], [])
        self.teacher.post(edit + "/publish", json={"version": 1})

        # 重启后历史版本和旧版本的原包仍存在，重复上传只保留一个物理副本。
        self.app = create_app(self.config)
        self.assertEqual(self.login("reader").get(read).json["problem"], first)
        history = self.login("teacher1").get(edit).json["problem"]
        self.assertEqual(len(history["versions"]), 4)
        self.assertNotIn("sha256", json.dumps(history))
        with self.app.app_context():
            db = get_db()
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            raw = db.execute("SELECT metadata_json FROM problem_packages WHERE sha256 = ?",
                             (DIGEST,)).fetchone()[0]
            self.assertEqual([t["score"] for t in json.loads(raw)["tests"]], [20] * 5)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM problem_packages").fetchone()[0], 2)
        folder = Path(self.app.config["PACKAGE_DIR"])
        self.assertEqual(len(list(folder.glob("*.zip"))), 2)
        self.assertEqual((folder / (DIGEST + ".zip")).read_bytes(), SAMPLE)

    def test_permissions_and_ownership(self):
        pid = self.upload()["id"]
        url = f"{TEACHER}/{pid}"
        other = self.account("teacher2", "teacher")
        student = self.account("reader", "student")
        admin = self.login("admin")
        self.assertEqual(self.app.test_client().get(TEACHER).status_code, 401)
        self.assertEqual(self.teacher.get(STUDENT).status_code, 403)
        self.assertEqual(other.get(TEACHER).json["problems"], [])
        self.assertEqual(other.get(url).status_code, 404)
        with patch.object(packages, "store_package") as parse:
            for client, status in ((other, 404), (student, 403), (admin, 403)):
                self.assertEqual(client.get(url).status_code, status)
                self.assertEqual(client.post(url + "/versions", data={
                    "package": (io.BytesIO(SAMPLE), "other.zip"),
                }).status_code, status)
                self.assertEqual(client.post(url + "/publish", json={"version": 1}).status_code, status)
                self.assertEqual(client.post(url + "/unpublish", json={"version": 1}).status_code, status)
            parse.assert_not_called()
        wrong_csrf = self.teacher.post(url + "/publish", json={"version": 1},
                                       headers={"X-CSRF-Token": "wrong"})
        self.assertEqual(wrong_csrf.status_code, 403)
        self.assertEqual(self.teacher.get(url).json["problem"]["state"], "draft")

    def test_stale_confirmation_cannot_withdraw_replacement(self):
        pid = self.upload()["id"]
        url = f"{TEACHER}/{pid}"
        self.teacher.post(url + "/publish", json={"version": 1})
        self.upload(url + "/versions", replacement())
        current = self.teacher.post(url + "/publish", json={"version": 2}).json
        self.assertEqual(self.teacher.post(url + "/unpublish", json={"version": 1}).status_code, 409)
        for invalid in ({}, {"version": True}, {"version": "2"}):
            self.assertEqual(self.teacher.post(url + "/unpublish", json=invalid).status_code, 400)
        self.assertEqual(self.teacher.get(url).json, current)

    def test_failed_edits_leave_state_intact(self):
        pid = self.upload()["id"]
        url = f"{TEACHER}/{pid}"
        self.assertEqual(self.teacher.post(url + "/unpublish", json={"version": 1}).status_code, 400)
        saved = self.teacher.post(url + "/publish", json={"version": 1}).json
        for value in (0, -1, 2, True, "1", 2**80, None):
            result = self.teacher.post(url + "/publish", json={"version": value})
            self.assertEqual(result.status_code, 400)
            self.assertIn("版本", result.json["error"])
        for body in ({"title": "test", "statement": "x", "baseVersion": 2},
                     {"title": " ", "statement": "x", "baseVersion": 1},
                     {"title": "x", "statement": "", "baseVersion": 1},
                     {"title": "x", "statement": "\x00", "baseVersion": 1},
                     {"title": "\ud800", "statement": "x", "baseVersion": 1},
                     {"title": "x", "statement": "x", "baseVersion": 1, "owner": 99}):
            self.assertEqual(self.teacher.post(url + "/versions", json=body).status_code, 400)
        for form in ({"package": (io.BytesIO(b"bad"), "bad.zip")},
                     {"package": (io.BytesIO(SAMPLE), "a.zip"), "title": "mixed"},
                     {"package": [(io.BytesIO(SAMPLE), "a.zip"), (io.BytesIO(SAMPLE), "b.zip")]}):
            self.assertEqual(self.teacher.post(url + "/versions", data=form).status_code, 400)
        self.assertEqual(self.teacher.get(url).json, saved)
        self.assertEqual(self.teacher.get(f"{TEACHER}/{2**80}").status_code, 404)

    def test_concurrent_edits_keep_both_versions(self):
        first = self.upload()["id"]
        second = self.upload()["id"]
        self.assertEqual([p["id"] for p in self.teacher.get(TEACHER).json["problems"]], [second, first])
        url = f"{TEACHER}/{first}/versions"
        other_tab = self.login("teacher1")
        gate = Barrier(2, timeout=10)

        def edit(client, title):
            gate.wait()
            return client.post(url, json={"title": title, "statement": "题面", "baseVersion": 1})

        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(edit, client, title)
                    for client, title in ((self.teacher, "甲"), (other_tab, "乙"))]
            self.assertEqual([job.result().status_code for job in jobs], [201, 201])
        mine = self.teacher.get(TEACHER).json["problems"]
        self.assertEqual([p["id"] for p in mine], [first, second])
        self.assertNotIn("statement", mine[0]["versions"][0])
        self.assertEqual(len(mine[0]["versions"]), 3)
        self.assertEqual({v["title"] for v in mine[0]["versions"][1:]}, {"甲", "乙"})

    def test_revoke_session_during_upload(self):
        # 第二个标签页共享浏览器登录；题包已校验但尚未写库时从另一个标签页退出。
        second_tab = self.app.test_client()
        second_tab.set_cookie(auth.SESSION, self.teacher.get_cookie(auth.SESSION).value)
        second_tab.environ_base.update(self.teacher.environ_base)
        save = packages.store_package

        def save_then_revoke(upload):
            result = save(upload)
            with ThreadPoolExecutor(max_workers=1) as pool:
                response = pool.submit(second_tab.post, "/logout", json={}).result()
                self.assertEqual(response.status_code, 200)
            return result

        with patch.object(packages, "store_package", side_effect=save_then_revoke):
            response = self.teacher.post(TEACHER, data={"package": (io.BytesIO(SAMPLE), "a.zip")})
        self.assertIn(response.status_code, (401, 403))
        with self.app.app_context():
            self.assertEqual(get_db().execute("SELECT COUNT(*) FROM problems").fetchone()[0], 0)
