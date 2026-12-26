"""为每个请求或 CLI 上下文提供独立的 SQLite 连接。"""
from contextlib import contextmanager
from pathlib import Path
import sqlite3

import click
from flask import current_app, g


def get_db():
    if "db" not in g:
        # 关闭驱动隐式事务，显式划定权限检查、写入与审计的事务边界。
        db = sqlite3.connect(current_app.config["DATABASE"], isolation_level=None, timeout=5)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA busy_timeout=5000")
        g.db = db
    return g.db


@contextmanager
def write():
    """取得写锁后再读当前状态，防止两个并发请求都基于旧版本或旧权限作决定。"""
    db = get_db()
    db.execute("BEGIN IMMEDIATE")
    try:
        yield db
        db.commit()
    except BaseException:
        db.rollback()
        raise


def close_db(_error=None):
    db = g.pop("db", None)
    if db is not None:
        db.close()


def migrate():
    db = get_db()
    db.execute("PRAGMA journal_mode=WAL")
    directory = Path(current_app.root_path) / "migrations"
    scripts = sorted(directory.glob("[0-9][0-9][0-9]_*.sql"))
    if not scripts:
        raise RuntimeError("找不到网站的 SQL 迁移文件。")
    # sqlite3.executescript 会提前提交已有事务。逐条执行完整语句，使建表和登记
    # 版本同成同败，也避免按分号硬切触发器的 BEGIN ... END 语句。
    with write():
        db.execute("""CREATE TABLE IF NOT EXISTS schema_migrations (
            name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )""")
        for script in scripts:
            if db.execute("SELECT 1 FROM schema_migrations WHERE name=?", (script.name,)).fetchone():
                continue
            sql = ""
            for line in script.read_text("utf-8").splitlines(keepends=True):
                sql += line
                if sqlite3.complete_statement(sql):
                    db.execute(sql)
                    sql = ""
            if sql.strip():
                db.execute(sql)
            db.execute("INSERT INTO schema_migrations(name) VALUES (?)", (script.name,))


def init_app(app):
    app.teardown_appcontext(close_db)

    @app.cli.command("init-db")
    def init_db():
        """检查并应用尚未执行的迁移，保留已有数据。"""
        migrate()
        click.echo("数据库迁移已完成。")

    with app.app_context():
        migrate()
