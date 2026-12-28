"""网站端题目管理。教师可以预览历史版本，学生只能读取当前公开版本。"""

import json
from datetime import datetime, timedelta, timezone

from flask import Blueprint, current_app, g, request

from . import auth, packages
from .db import get_db, write
from .errors import ApiError

bp = Blueprint("problems", __name__)
_MAX_ID = 2**63 - 1


def _json_fields(*fields):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ApiError("请求体必须为 JSON 对象。")
    extra = data.keys() - set(fields)
    if extra:
        raise ApiError("不支持的字段：" + "、".join(sorted(extra)))
    for field in fields:
        if field not in data:
            raise ApiError(f"缺少字段 {field}。")
    return data


def _upload():
    # 只从文件读取题包和元数据。表单不得夹带归属、发布状态、编辑内容或第二个题包。
    if request.mimetype != "multipart/form-data":
        raise ApiError("请以 multipart/form-data 上传 ZIP 题包。")
    if request.form.keys() - {"csrf_token"} or request.files.keys() - {"package"}:
        raise ApiError("上传仅接受 package 文件，不能同时提交题面或其他字段。")
    files = request.files.getlist("package")
    if len(files) != 1 or not files[0].filename:
        raise ApiError("package 必须为一个 ZIP 题包。")
    return packages.store_package(files[0])


def _edited_text():
    data = _json_fields("baseVersion", "title", "statement")
    for key in ("title", "statement"):
        value = data[key]
        if not isinstance(value, str) or not value.strip():
            raise ApiError(f"{key} 必须为非空文本。")
        if "\x00" in value:
            raise ApiError(f"{key} 不能包含空字符。")
        try:
            size = len(value.encode("utf-8"))
        except UnicodeEncodeError as exc:
            raise ApiError(f"{key} 必须为有效 UTF-8 文本。") from exc
        if size > current_app.config["MAX_ENTRY_BYTES"]:
            raise ApiError(f"{key} 超出单文件大小限制。")
    # 只裁标题，保持 Markdown 中的缩进、空行、代码块和样例原样。
    return data["baseVersion"], data["title"].strip(), data["statement"]


def _owned(db, problem_id):
    # 编号过长时不能传入 SQLite。无权限的教师与不存在的题目收到相同的 404。
    row = None
    if 0 < problem_id <= _MAX_ID:
        row = db.execute(
            "SELECT state, published_version FROM problems WHERE problem_id = ? AND teacher_id = ?",
            (problem_id, g.user["user_id"]),
        ).fetchone()
    if row is None:
        raise ApiError("题目不存在或无权管理。", 404)
    return row


def _version(db, problem_id, number):
    if type(number) is not int or not 0 < number <= _MAX_ID:
        raise ApiError("版本号必须为正整数。")
    row = db.execute(
        "SELECT package_sha256 FROM problem_versions WHERE problem_id = ? AND version = ?",
        (problem_id, number),
    ).fetchone()
    if row is None:
        raise ApiError("所选版本不存在。")
    return row


def _timestamp(db):
    # 时间统一保存为精确到微秒的 UTC 字符串，文本排序与时间排序一致。
    # 写事务已串行化，若系统时钟回拨或连续请求时间相同，仍保持教师列表顺序。
    now = datetime.now(timezone.utc)
    last = db.execute(
        "SELECT MAX(updated_at) FROM problems WHERE teacher_id = ?", (g.user["user_id"],)
    ).fetchone()[0]
    if last:
        now = max(now, datetime.fromisoformat(last) + timedelta(microseconds=1))
    return now.isoformat(timespec="microseconds")


def _save_package(db, data):
    db.execute(
        """INSERT INTO problem_packages
               (sha256, metadata_json, time_limit_ms, memory_limit_mib, test_count)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT(sha256) DO NOTHING""",
        (data["sha256"], json.dumps(data["metadata"], ensure_ascii=False),
         data["time_limit_ms"], data["memory_limit_mib"], len(data["metadata"]["tests"])),
    )


def _append(db, problem_id, title, statement, sha256, now):
    # 在同一个 BEGIN IMMEDIATE 事务中分配连续版本号和追加版本。公开指针保持不变。
    db.execute(
        """INSERT INTO problem_versions
               (problem_id, version, title, statement, package_sha256, created_at)
           SELECT ?, COALESCE(MAX(version), 0) + 1, ?, ?, ?, ?
           FROM problem_versions WHERE problem_id = ?""",
        (problem_id, title, statement, sha256, now, problem_id),
    )
    db.execute("UPDATE problems SET updated_at = ? WHERE problem_id = ?", (now, problem_id))


def _teacher_rows(db, problem_id=None):
    # 列表省略题面，打开详情才一次取回本题各版本。只查询模板会用到的字段。
    sql = """SELECT p.problem_id, p.state, p.published_version, p.updated_at,
                    v.title, v.created_at, z.time_limit_ms, z.memory_limit_mib, z.test_count"""
    args = [g.user["user_id"]]
    if problem_id is not None:
        sql += ", v.statement"
    sql += """ FROM problems p JOIN problem_versions v ON p.problem_id = v.problem_id
               JOIN problem_packages z ON v.package_sha256 = z.sha256 WHERE p.teacher_id = ?"""
    if problem_id is not None:
        sql += " AND p.problem_id = ?"
        args.append(problem_id)
    sql += " ORDER BY p.updated_at DESC, p.problem_id DESC, v.version ASC"
    problems = {}
    for row in db.execute(sql, args):
        key = row["problem_id"]
        item = problems.setdefault(key, {
            "id": key, "updatedAt": row["updated_at"], "state": row["state"],
            "published": row["published_version"], "versions": [],
        })
        version = {
            "title": row["title"], "createdAt": row["created_at"], "testCount": row["test_count"],
            "timeLimitMs": row["time_limit_ms"], "memoryLimitMib": row["memory_limit_mib"],
        }
        if problem_id is not None:
            version["statement"] = row["statement"]
        item["versions"].append(version)
    return list(problems.values())


def _teacher_detail(db, problem_id):
    rows = _teacher_rows(db, problem_id) if 0 < problem_id <= _MAX_ID else []
    if not rows:
        raise ApiError("题目不存在或无权管理。", 404)
    return {"problem": rows[0]}


@bp.get("/teacher/problems")
@auth.require("teacher")
def mine():
    return {"problems": _teacher_rows(get_db())}


@bp.get("/teacher/problems/<int:problem_id>")
@auth.require("teacher")
def manage(problem_id):
    return _teacher_detail(get_db(), problem_id)


@bp.post("/teacher/problems")
@auth.require("teacher")
def create():
    # 落盘完成后才写数据库，耗时的校验不占用 SQLite 写锁。失败重试时可复用相同原包。
    data = _upload()
    with write() as db:
        auth.recheck()
        now = _timestamp(db)
        _save_package(db, data)
        problem_id = db.execute(
            "INSERT INTO problems (teacher_id, updated_at) VALUES (?, ?)",
            (g.user["user_id"], now),
        ).lastrowid
        _append(db, problem_id, data["title"], data["statement"], data["sha256"], now)
        return _teacher_detail(db, problem_id), 201


@bp.post("/teacher/problems/<int:problem_id>/versions")
@auth.require("teacher")
def save_version(problem_id):
    _owned(get_db(), problem_id)
    if request.is_json:
        base_number, title, statement = _edited_text()
        data = None
    else:
        data = _upload()

    with write() as db:
        # 上传期间账号可能被停用或撤销，拿到写锁后再检查会话与题目归属。
        auth.recheck()
        _owned(db, problem_id)
        if data is None:
            sha256 = _version(db, problem_id, base_number)["package_sha256"]
        else:
            _save_package(db, data)
            title, statement, sha256 = data["title"], data["statement"], data["sha256"]
        _append(db, problem_id, title, statement, sha256, _timestamp(db))
        return _teacher_detail(db, problem_id), 201


@bp.post("/teacher/problems/<int:problem_id>/publish")
@auth.require("teacher")
def publish(problem_id):
    number = _json_fields("version")["version"]
    with write() as db:
        auth.recheck()
        _owned(db, problem_id)
        _version(db, problem_id, number)
        db.execute(
            """UPDATE problems SET state = 'published', published_version = ?, updated_at = ?
               WHERE problem_id = ?""",
            (number, _timestamp(db), problem_id),
        )
        return _teacher_detail(db, problem_id)


@bp.post("/teacher/problems/<int:problem_id>/unpublish")
@auth.require("teacher")
def unpublish(problem_id):
    number = _json_fields("version")["version"]
    with write() as db:
        auth.recheck()
        current = _owned(db, problem_id)
        if current["state"] != "published":
            raise ApiError("只能撤下已发布的题目。")
        # 确认框可能已经打开很久。另一标签页发布了新版时，不能把新版一起撤下。
        if type(number) is not int or number < 1:
            raise ApiError("版本号必须为正整数。")
        if current["published_version"] != number:
            raise ApiError("公开版本已变化，请刷新后重新确认撤下。", 409)
        db.execute(
            """UPDATE problems SET state = 'withdrawn', published_version = NULL, updated_at = ?
               WHERE problem_id = ?""",
            (_timestamp(db), problem_id),
        )
        return _teacher_detail(db, problem_id)


def _public_rows(problem_id=None):
    # 在 SQL 内就限定“已发布 + 该题公开版本”，避免在 Python 中拿到草稿或隐藏测试数据。
    # Markdown 仅以 JSON 文本交给前端，按现有禁用原始 HTML 的渲染规则展示。
    sql = """SELECT p.problem_id AS id, v.version, v.title,
                    z.time_limit_ms AS timeLimitMs, z.memory_limit_mib AS memoryLimitMib"""
    args = []
    if problem_id is not None:
        sql += ", v.statement"
    sql += """ FROM problems p JOIN problem_versions v
               ON p.problem_id = v.problem_id AND p.published_version = v.version
               JOIN problem_packages z ON v.package_sha256 = z.sha256
               WHERE p.state = 'published'"""
    if problem_id is not None:
        sql += " AND p.problem_id = ?"
        args.append(problem_id)
    sql += " ORDER BY p.problem_id"
    return [dict(row, level="", tag="") for row in get_db().execute(sql, args)]


@bp.get("/student/problems")
@auth.require("student")
def library():
    return {"problems": _public_rows()}


@bp.get("/student/problems/<int:problem_id>")
@auth.require("student")
def detail(problem_id):
    rows = _public_rows(problem_id) if 0 < problem_id <= _MAX_ID else []
    if not rows:
        raise ApiError("该题目不存在或尚未发布。", 404)
    return {"problem": rows[0]}
