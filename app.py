"""YodguOJ 电脑端网站入口。使用 Python 3.11+，在本文件所在目录运行。

首次安装与建号，示例中的姓名和账号可以自行替换，按终端提示输入密码。
    python -m pip install -r requirements.txt
    python -m flask --app app init-admin --username admin --display-name 管理员
    python -m flask --app app create-user --admin admin --role teacher --username teacher01 --display-name 陈老师
    python -m flask --app app create-user --admin admin --role student --username student01 --display-name 同学

本机启动只需执行 python -m flask --app app run，访问 http://127.0.0.1:5000/ 。
数据库迁移自动执行。默认在 instance 目录保存 SQLite 和私有题包。若设置了
YODGU_INSTANCE，所有建号与启动命令都应使用同一目录。根目录 index.html 仅用于离线原型。
"""
import os
from pathlib import Path
import sqlite3

from flask import Flask, g, jsonify, redirect, render_template, request, send_file, url_for
from werkzeug.exceptions import HTTPException

from oj import auth, db, problems
from oj.errors import ApiError

# Flask 的静态文件路由显式列出真实网站依赖。离线演示的种子、伪身份、题包字节和
# 演示控制器即便留在工作树里，也不应该成为网站的公共资源。
PUBLIC_ASSETS = {
    "css/site.css", "css/account.css", "img/mark.svg",
    "vendor/bootstrap.min.css", "vendor/bootstrap.bundle.min.js", "vendor/jquery.min.js",
    "vendor/markdown-it.umd.min.js", "vendor/icons.js", "js/views.js",
    "js/site.js", "js/login.js", "js/package.js",
}
ROLES = {"teacher": ("教师", "我的题目"), "student": ("学生", "题库"), "admin": ("管理员", "账号列表")}


def create_app(config=None):
    config = dict(config or {})
    location = config.pop("INSTANCE_PATH", None) or os.environ.get("YODGU_INSTANCE")
    root = Path(location).resolve() if location else Path(__file__).resolve().parent / "instance"
    app = Flask(__name__, instance_path=str(root), static_folder=None)
    app.config.from_mapping(
        DATABASE=str(root / "website.sqlite3"),
        PACKAGE_DIR=root / "packages",
        SESSION_TTL_SECONDS=12 * 60 * 60,
        MAX_ZIP_BYTES=8 * 1024**2, MAX_ZIP_FILES=128, MAX_ENTRY_BYTES=2 * 1024**2,
        MAX_EXPANDED_BYTES=16 * 1024**2, MAX_TIME_MS=60_000, MAX_MEMORY_MIB=2048,
        MAX_FORM_PARTS=10,
    )
    app.config.update(config)
    if "MAX_CONTENT_LENGTH" not in config:
        # 单独限制 multipart 边界与字段的开销，题包本身仍按 MAX_ZIP_BYTES 校验。
        app.config["MAX_CONTENT_LENGTH"] = app.config["MAX_ZIP_BYTES"] + 256 * 1024
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    Path(app.config["PACKAGE_DIR"]).mkdir(mode=0o700, parents=True, exist_ok=True)
    db.init_app(app)
    auth.init_app(app)
    app.register_blueprint(problems.bp)

    @app.get("/static/<path:filename>", endpoint="static")
    def asset(filename):
        if filename not in PUBLIC_ASSETS:
            raise ApiError("资源不存在。", 404)
        return send_file(Path(app.root_path, "static", filename))

    @app.get("/login")
    def login_page():
        if g.user is not None:
            return redirect(url_for("home"))
        return render_template("login.html", csrf_token=auth.csrf_token())

    @app.get("/")
    def home():
        if g.user is None:
            return redirect(url_for("login_page"))
        role_label, page = ROLES[g.user["role"]]
        return render_template("index.html", user=g.user, role_label=role_label, page=page,
                               csrf_token=auth.csrf_token())

    @app.get("/teacher/example.zip")
    @auth.require("teacher")
    def example():
        # 只提供仓库里的教学示例。这里不能接受任意文件名，也不能映射私有包目录。
        return send_file(Path(app.root_path, "examples", "A+B.zip"),
                         as_attachment=True, download_name="A+B.zip")

    @app.errorhandler(ApiError)
    def invalid_request(error):
        return jsonify(error=error.message), error.status

    @app.errorhandler(HTTPException)
    def http_error(error):
        messages = {
            400: "请求格式错误。", 404: "资源不存在。", 405: "请求方法不支持。",
            413: "请求过大，请检查文件大小。", 415: "请求的数据格式不支持。",
        }
        response = error.get_response()
        response.data = app.json.dumps({"error": messages.get(error.code, "请求未完成。")})
        response.content_type = "application/json"
        return response

    @app.errorhandler(sqlite3.OperationalError)
    def database_error(error):
        app.logger.exception("数据库操作失败")
        return jsonify(error="数据库暂时不可用，请稍后重试。"), 503

    @app.after_request
    def response_headers(response):
        if request.endpoint != "static":
            response.headers["Cache-Control"] = "no-store"
        response.headers["Content-Security-Policy"] = (
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data:; connect-src 'self'; form-action 'self'; "
            "base-uri 'none'; object-src 'none'; frame-ancestors 'none'"
        )
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "same-origin"
        return response

    return app
