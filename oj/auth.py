"""登录、身份检查与管理员账号操作。浏览器提供的角色和用户编号不作为授权依据。"""

import hashlib
import hmac
import re
import secrets
import unicodedata
from datetime import datetime, timedelta, timezone
from functools import wraps

import click
from flask import Blueprint, current_app, g, jsonify, request
from flask.cli import with_appcontext
from werkzeug.security import check_password_hash, generate_password_hash

from .db import get_db, write
from .errors import ApiError

bp = Blueprint("auth", __name__)
SESSION = "oj_session"
PRELOGIN = "oj_login_nonce"
# 登录失败时对不存在的账号也走一次密码校验，避免直接暴露账号是否存在。
DUMMY_HASH = generate_password_hash(secrets.token_hex(32))


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _username(value):
    # 建号和登录使用同一规范化规则，避免大小写和全角字符产生多个近似账号。
    if not isinstance(value, str):
        raise ApiError("请填写账号。")
    name = unicodedata.normalize("NFKC", value).strip().casefold()
    if not re.fullmatch(r"[\w.-]{1,64}", name):
        raise ApiError("账号限 1–64 个字母、数字、汉字、下划线、点或短横线。")
    return name


def _text(value, label, minimum, maximum):
    if (not isinstance(value, str) or not minimum <= len(value) <= maximum or not value.strip()
            or any(unicodedata.category(c) in ("Cc", "Cs") for c in value)):
        raise ApiError(f"{label}须为 {minimum}–{maximum} 个有效字符。")
    return value


def _new_password(value):
    # 密码不能像账号一样去空格或折叠大小写。
    return generate_password_hash(_text(value, "密码", 8, 128))


def _cookie(name):
    value = request.cookies.get(name, "")
    return value if re.fullmatch("[0-9a-f]{64}", value) else ""


def _digest(raw):
    return hashlib.sha256(raw.encode("ascii")).hexdigest()


def _cookie_flags():
    return {"httponly": True, "samesite": "Lax",
            "secure": request.is_secure or current_app.config.get("SESSION_COOKIE_SECURE", False)}


def _current_user():
    raw = _cookie(SESSION)
    if not raw:
        return None
    row = get_db().execute(
        """SELECT u.user_id, u.username, u.display_name, u.role, u.status
           FROM user_sessions s JOIN users u ON u.user_id = s.user_id
           WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
             AND u.status = 'active'""", (_digest(raw), _now())).fetchone()
    return dict(row) if row else None


def csrf_token():
    # 登录前没有账号会话，使用短期随机 Cookie。登录后令牌绑定到新会话；
    # 返回给页面的是带用途标识的 HMAC，与数据库中的会话查找摘要不同。
    raw = _cookie(SESSION) if g.user else _cookie(PRELOGIN)
    if not raw:
        if not hasattr(g, "new_nonce"):
            g.new_nonce = secrets.token_hex(32)
        raw = g.new_nonce
    purpose = b"csrf:session" if g.user else b"csrf:login"
    return hmac.digest(raw.encode("ascii"), purpose, "sha256").hex()


def _before_request():
    # 公开资源走 app.py 白名单，浏览器并发加载样式与图标时不需要逐个查询会话。
    if request.endpoint == "static" and request.method in {"GET", "HEAD"}:
        g.user = None
        return
    g.user = _current_user()
    if request.method not in {"POST", "PUT", "PATCH", "DELETE"} or request.endpoint is None:
        return
    if not g.user and request.endpoint != "auth.login":
        raise ApiError("请先登录。", 401)
    token = request.headers.get("X-CSRF-Token", "")
    if not token and request.endpoint == "auth.login":
        token = request.form.get("csrf_token", "")
    if (not re.fullmatch("[0-9a-f]{64}", token) or not hmac.compare_digest(token, csrf_token())
            or (request.origin and request.origin != request.host_url.rstrip("/"))):
        raise ApiError("请求验证失败，请刷新页面后重试。", 403)


def _after_request(response):
    if hasattr(g, "new_nonce"):
        response.set_cookie(PRELOGIN, g.new_nonce, max_age=1200, **_cookie_flags())
    return response


def require(role=None):
    """接口检查身份。网页入口的未登录跳转由页面路由单独处理。"""
    def decorate(view):
        @wraps(view)
        def wrapped(*args, **kwargs):
            if not g.user:
                raise ApiError("请先登录。", 401)
            if role is not None and g.user["role"] != role:
                raise ApiError("当前身份无权进行该操作。", 403)
            return view(*args, **kwargs)
        return wrapped
    return decorate


def recheck():
    """进入写事务后复核，防止等待上传或等待写锁期间账号已被停用、改身份或重置密码。"""
    current = _current_user()
    if not current or not g.user or current["user_id"] != g.user["user_id"] or current["role"] != g.user["role"]:
        raise ApiError("会话已经失效，请重新登录。", 401)
    g.user = current
    return current


def _credentials(username, password):
    username = _username(username)
    password = _text(password, "密码", 1, 128)
    row = get_db().execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
    ok = check_password_hash(row["password_hash"] if row else DUMMY_HASH, password)
    if not ok or not row or row["status"] != "active":
        raise ApiError("账号或密码错误，或账号已停用。", 401)
    return row


def _check_unchanged(db, row):
    # 密码计算在写锁外完成，拿到锁后必须确认凭据和身份没有失效。
    valid = db.execute("""SELECT 1 FROM users WHERE user_id=? AND password_hash=?
                           AND role=? AND status='active'""",
                       (row["user_id"], row["password_hash"], row["role"])).fetchone()
    if not valid:
        raise ApiError("账号状态已变化，请重新登录。", 401)


@bp.post("/login")
def login():
    data = request.get_json(silent=True) if request.is_json else request.form
    if not isinstance(data, dict) or not set(data) <= {"username", "password", "csrf_token"}:
        raise ApiError("请检查登录字段。")
    row = _credentials(data.get("username"), data.get("password"))
    ttl = current_app.config["SESSION_TTL_SECONDS"]
    raw = secrets.token_hex(32)
    with write() as db:
        _check_unchanged(db, row)
        now = datetime.now(timezone.utc)
        if g.user:
            db.execute("UPDATE user_sessions SET revoked_at=? WHERE token_hash=?",
                       (now.isoformat(), _digest(_cookie(SESSION))))
        db.execute("""INSERT INTO user_sessions(token_hash,user_id,created_at,expires_at)
                      VALUES (?,?,?,?)""",
                   (_digest(raw), row["user_id"], now.isoformat(),
                    (now + timedelta(seconds=ttl)).isoformat(timespec="microseconds")))
    response = jsonify(ok=True)
    response.set_cookie(SESSION, raw, max_age=ttl, **_cookie_flags())
    response.delete_cookie(PRELOGIN, **_cookie_flags())
    return response


@bp.post("/logout")
@require()
def logout():
    with write() as db:
        recheck()
        db.execute("UPDATE user_sessions SET revoked_at=? WHERE token_hash=?", (_now(), _digest(_cookie(SESSION))))
    response = jsonify(ok=True)
    response.delete_cookie(SESSION, **_cookie_flags())
    return response


def _create(username, display_name, role, admin=None):
    """首个管理员由部署人员初始化。后续仅允许通过管理员验证的本机命令发放师生账号。"""
    username = _username(username)
    name = _text(display_name, "姓名", 1, 80).strip()
    password = click.prompt("新账号密码", hide_input=True, confirmation_prompt="再次输入新账号密码")
    password_hash = _new_password(password)
    with write() as db:
        if admin is None:
            if role != "admin" or db.execute("SELECT 1 FROM users LIMIT 1").fetchone():
                raise ApiError("首个管理员已创建。", 409)
        else:
            # 管理员输入密码与新密码确认之间可能经过较长时间，必须在事务内再次复核。
            _check_unchanged(db, admin)
        if db.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone():
            raise ApiError("账号已存在。", 409)
        now = _now()
        uid = db.execute("""INSERT INTO users(username,display_name,password_hash,role,status,created_at,updated_at)
                            VALUES (?,?,?,?,'active',?,?)""",
                         (username, name, password_hash, role, now, now)).lastrowid
        # 初始化时首个管理员同时是操作者和目标。审计与账号一并提交，不记录密码或摘要。
        actor = admin["user_id"] if admin is not None else uid
        db.execute("""INSERT INTO user_admin_events(actor_id,target_id,action,after_role,after_status,created_at)
                      VALUES (?,?,'create',?,'active',?)""", (actor, uid, role, now))


@click.command("init-admin")
@click.option("--username", required=True)
@click.option("--display-name", required=True)
@with_appcontext
def init_admin(username, display_name):
    """首次初始化管理员。密码通过终端隐藏输入，不写入命令行历史。"""
    if get_db().execute("SELECT 1 FROM users LIMIT 1").fetchone():
        raise click.ClickException("首个管理员已创建。")
    try:
        _create(username, display_name, "admin")
    except ApiError as exc:
        raise click.ClickException(exc.message) from exc
    click.echo("首个管理员已创建。")


@click.command("create-user")
@click.option("--admin", required=True)
@click.option("--username", required=True)
@click.option("--display-name", required=True)
@click.option("--role", type=click.Choice(["student", "teacher"]), required=True)
@with_appcontext
def create_user(admin, username, display_name, role):
    """管理员在本机发放学生或教师账号。网站端账号列表始终只读。"""
    try:
        actor = _credentials(admin, click.prompt("管理员密码", hide_input=True))
        if actor["role"] != "admin":
            raise ApiError("需要启用的管理员账号。", 403)
        _create(username, display_name, role, actor)
    except ApiError as exc:
        raise click.ClickException(exc.message) from exc
    click.echo("账号已创建。")


@bp.get("/admin/users")
@require("admin")
def users():
    rows = get_db().execute("SELECT user_id,username,display_name,role,status FROM users ORDER BY user_id")
    return jsonify(users=[{"id": r["user_id"], "username": r["username"], "name": r["display_name"],
                           "role": r["role"], "active": r["status"] == "active"} for r in rows])


def init_app(app):
    app.config.setdefault("SESSION_TTL_SECONDS", 12 * 60 * 60)
    app.before_request(_before_request)
    app.after_request(_after_request)
    app.register_blueprint(bp)
    app.cli.add_command(init_admin)
    app.cli.add_command(create_user)
