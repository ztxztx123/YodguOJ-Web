"""运行 python tests/web_smoke.py。使用本地 Edge 和 Node Playwright，所有数据只在临时目录里。"""
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
from threading import Thread

from werkzeug.serving import make_server, WSGIRequestHandler

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from app import create_app


class QuietHandler(WSGIRequestHandler):
    def log_request(self, *args, **kwargs):
        pass


def run():
    with tempfile.TemporaryDirectory() as folder:
        app = create_app({"INSTANCE_PATH": folder, "TESTING": True})
        password = secrets.token_urlsafe(18)

        def create(args, count):
            result = app.test_cli_runner().invoke(args=args, input=(password + "\n") * count)
            if result.exit_code:
                raise RuntimeError(result.output) from result.exception

        # 走真实的本机建号命令。只把临时口令传给子进程，不写进代码、命令行或截图。
        create(["init-admin", "--username", "admin", "--display-name", "管理员"], 2)
        for role, name in [("teacher", "陈老师"), ("student", "林晓")]:
            create(["create-user", "--admin", "admin", "--username", role,
                    "--display-name", name, "--role", role], 3)

        with make_server("127.0.0.1", 0, app, threaded=True, request_handler=QuietHandler) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                subprocess.run(["node", "tests/web.cjs", f"http://127.0.0.1:{server.server_port}"],
                               cwd=ROOT, env=dict(os.environ, YODGU_TEST_PASSWORD=password),
                               check=True, timeout=120)
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    run()
