"""使用临时实例、真实 SQL 迁移和独立浏览器 Cookie 验证账号与授权流程。"""
import hashlib
import re
import tempfile
import unittest

from werkzeug.security import check_password_hash

from app import create_app
from oj.db import get_db, write

# 仅供隔离测试使用，应用启动不会创建这些账号。
TEST_PASSWORD = "Test-only-482"
NEW_PASSWORD = "Replaced-713"
INIT = ["init-admin", "--username", "Ａdmin", "--display-name", "初始管理员"]


class AuthTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.config = {"TESTING": True, "INSTANCE_PATH": temp.name}
        self.app = create_app(self.config)
        self.runner = self.app.test_cli_runner()
        result = self.runner.invoke(args=INIT, input=(TEST_PASSWORD + "\n") * 2)
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertNotIn(TEST_PASSWORD, result.output)

    def token(self, client, path="/", **kwargs):
        response = client.get(path, **kwargs)
        self.assertEqual(response.status_code, 200)
        return re.search(r'name="csrf-token" content="([0-9a-f]{64})"', response.text)[1]

    def post(self, browser, path, data=None):
        client, token = browser
        return client.post(path, json=data or {}, headers={"X-CSRF-Token": token})

    def login(self, username="admin", password=TEST_PASSWORD, status=200):
        client = self.app.test_client()
        token = self.token(client, "/login")
        response = self.post((client, token), "/login", {"username": username, "password": password})
        self.assertEqual(response.status_code, status, response.text)
        if status == 200:
            return client, self.token(client)
        self.assertIsNone(client.get_cookie("oj_session"))

    def issue(self, name="s1", role="student", admin="admin", password=TEST_PASSWORD, success=True):
        args = ["create-user", "--admin", admin, "--username", name,
                "--display-name", "测试账号", "--role", role]
        result = self.runner.invoke(args=args, input=password + "\n" + (NEW_PASSWORD + "\n") * 2)
        self.assertNotIn(NEW_PASSWORD, result.output)
        self.assertEqual(result.exit_code == 0, success, result.output)
        return result

    def test_cli_account_creation_and_private_audit(self):
        self.assertNotEqual(self.runner.invoke(args=INIT).exit_code, 0)
        for name in ("init-admin", "create-user"):
            self.assertNotIn("--password", self.runner.invoke(args=[name, "--help"]).output)
        self.issue()
        self.issue("teacher1", "teacher")
        self.issue("ＴEACHER1", success=False)
        self.issue("invalid / name", success=False)
        self.issue("extra", "admin", success=False)
        self.issue("extra", password="wrong", success=False)
        self.issue("extra", admin="s1", password=NEW_PASSWORD, success=False)
        self.issue("extra", admin="teacher1", password=NEW_PASSWORD, success=False)
        with self.app.app_context():
            stored = get_db().execute("SELECT password_hash FROM users WHERE username='admin'").fetchone()[0]
            events = get_db().execute("""SELECT actor_id,target_id,action,after_role,after_status
                                         FROM user_admin_events ORDER BY event_id""").fetchall()
        self.assertEqual([tuple(e) for e in events], [
            (1, 1, "create", "admin", "active"), (1, 2, "create", "student", "active"),
            (1, 3, "create", "teacher", "active")])
        self.assertNotEqual(stored, TEST_PASSWORD)
        self.assertTrue(check_password_hash(stored, TEST_PASSWORD))

    def test_roles_and_read_only_admin(self):
        self.issue()
        self.issue("teacher1", "teacher")
        admin = self.login("  ADMIN  ")
        users = admin[0].get("/admin/users").json["users"]
        self.assertEqual([x["username"] for x in users], ["admin", "s1", "teacher1"])
        self.assertEqual(set(users[0]), {"id", "username", "name", "role", "active"})
        self.assertEqual(admin[0].get("/teacher/problems").status_code, 403)
        self.assertEqual(admin[0].get("/admin/events").status_code, 404)
        self.assertEqual(self.post(admin, "/admin/users", {"role": "student"}).status_code, 405)
        self.assertEqual(self.post(admin, "/admin/users/1", {"active": False}).status_code, 404)
        self.assertEqual(self.post(admin, "/account/password").status_code, 404)
        for user in ("s1", "teacher1"):
            client, _ = self.login(user, NEW_PASSWORD)
            self.assertEqual(client.get("/admin/users").status_code, 403)
        self.assertEqual(admin[0].get("/admin/users").json["users"], users)

    def test_csrf_login_cookie_and_logout(self):
        client = self.app.test_client()
        self.assertEqual(client.get("/").status_code, 302)
        self.assertEqual(client.get("/admin/users").status_code, 401)
        self.assertEqual(client.post("/teacher/problems").status_code, 401)
        token = self.token(client, "/login")
        credentials = {"username": "admin", "password": TEST_PASSWORD}
        self.assertEqual(client.post("/login", json=credentials).status_code, 403)
        other = self.app.test_client()
        self.assertEqual(self.post((other, token), "/login", credentials).status_code, 403)
        self.assertEqual(client.post("/login", headers={"Origin": "https://other.invalid",
                                                          "X-CSRF-Token": token}, json=credentials).status_code, 403)
        response = client.post("/login", data={**credentials, "csrf_token": token},
                               base_url="https://localhost")
        self.assertEqual(response.status_code, 200)
        cookie = client.get_cookie("oj_session")
        self.assertTrue(cookie.secure and cookie.http_only)
        self.assertEqual(cookie.same_site, "Lax")
        self.assertIsNone(client.get_cookie("oj_login_nonce"))
        current = self.token(client, base_url="https://localhost")
        self.assertNotEqual(current, token)
        with self.app.app_context():
            digest = get_db().execute("SELECT token_hash FROM user_sessions").fetchone()[0]
        self.assertEqual(digest, hashlib.sha256(cookie.value.encode()).hexdigest())
        self.assertNotIn(current, (cookie.value, digest))
        for bad in (token, digest, "bad"):
            self.assertEqual(self.post((client, bad), "/logout").status_code, 403)
        self.assertEqual(self.post((client, current), "/logout").status_code, 200)
        client.set_cookie("oj_session", cookie.value)
        self.assertEqual(client.get("/admin/users").status_code, 401)

    def test_disabled_admin_and_expired_sessions(self):
        self.login("admin", "incorrect", 401)
        client, _ = self.login()
        with self.app.app_context(), write() as db:
            db.execute("UPDATE user_sessions SET expires_at='2000-01-01T00:00:00+00:00'")
        self.assertEqual(client.get("/admin/users").status_code, 401)
        client, _ = self.login()
        with self.app.app_context(), write() as db:
            db.execute("UPDATE users SET status='disabled' WHERE username='admin'")
        self.assertEqual(client.get("/admin/users").status_code, 401)
        self.login("admin", status=401)
        self.issue("extra", success=False)

    def test_sessions_are_independent_and_persist_across_restart(self):
        first, second = self.login(), self.login()
        self.assertEqual(self.post((first[0], second[1]), "/logout").status_code, 403)
        self.assertEqual(self.post(first, "/logout").status_code, 200)
        self.assertEqual(first[0].get("/admin/users").status_code, 401)
        self.assertEqual(second[0].get("/admin/users").status_code, 200)
        self.app = create_app(self.config)
        resumed = self.app.test_client()
        resumed.set_cookie("oj_session", second[0].get_cookie("oj_session").value)
        self.assertEqual(resumed.get("/admin/users").status_code, 200)
        self.assertEqual(self.post((resumed, second[1]), "/logout").status_code, 200)
        self.assertEqual(second[0].get("/admin/users").status_code, 401)

    def test_cli_creation_rolls_back_if_audit_fails(self):
        with self.app.app_context(), write() as db:
            db.execute("""CREATE TRIGGER fail_audit BEFORE INSERT ON user_admin_events
                          BEGIN SELECT RAISE(ABORT, 'test'); END""")
        self.issue("unused", success=False)
        with self.app.app_context():
            self.assertEqual(get_db().execute("SELECT COUNT(*) FROM users").fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
