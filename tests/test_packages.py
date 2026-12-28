"""在独立临时目录验证服务端读包规则，不使用真实数据库或历史题包。"""

import hashlib
import io
import json
import os
import stat
import struct
import tempfile
import unittest
import warnings
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from flask import Flask
from werkzeug.datastructures import FileStorage

from oj.errors import ApiError
from oj.packages import store_package

EXAMPLE = (Path(__file__).resolve().parents[1] / "examples/A+B.zip").read_bytes()
POINT = {"input": "输入", "output": "out.txt"}
BASE = {
    "title": " 示例题 ", "statement": "statement.md", "type": "default",
    "time_limit_ms": 1000, "memory_limit_mib": 256, "tests": [POINT],
}


class _Stream(io.BytesIO):
    """模拟没有 seek 的 ZIP 流，长度和 CRC 会写入文件后的数据描述符。"""

    def seek(self, *args):
        raise io.UnsupportedOperation("seek")


def bundle(metadata=None, *, statement="# 题面\n", answer=b"", extra=(), stream=False,
           method=zipfile.ZIP_DEFLATED):
    if metadata is None or isinstance(metadata, dict):
        metadata = json.dumps({**BASE, **(metadata or {})})
    output = _Stream() if stream else io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=method) as z:
        z.writestr("输入", b"")
        z.writestr("out.txt", answer)
        z.writestr("statement.md", statement)
        z.writestr("problem.json", metadata)
        for key in extra:
            z.writestr(key, b"")
    return output.getvalue()


def upload(data, filename="题目.zip"):
    return store_package(FileStorage(io.BytesIO(data), filename=filename))


class PackageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name) / "packages"
        self.app = Flask(__name__)
        self.app.config.update(
            PACKAGE_DIR=self.directory, MAX_ZIP_BYTES=8 * 1024**2, MAX_ZIP_FILES=128,
            MAX_ENTRY_BYTES=2 * 1024**2, MAX_EXPANDED_BYTES=16 * 1024**2,
            MAX_TIME_MS=60000, MAX_MEMORY_MIB=2048,
        )
        context = self.app.app_context()
        context.push()
        self.addCleanup(context.pop)

    def rejected(self, raw, message, name="test.zip"):
        with self.assertRaisesRegex(ApiError, message):
            upload(raw, name)
        self.assertFalse(list(self.directory.glob("*")), "校验失败后不能留下临时文件或正式题包")

    def test_official_sample_and_atomic_reuse(self):
        result = upload(EXAMPLE, "../../A+B.zip")
        self.assertEqual(result["title"], "A+B Problem")
        self.assertEqual(result["sha256"], "0f52dac5dd2f4282b12282622818f956ba4b3478415606396a7810eab0f5373a")
        self.assertEqual([point["score"] for point in result["metadata"]["tests"]], [20] * 5)
        self.assertIn("样例", result["statement"])
        path = self.directory / (result["sha256"] + ".zip")
        self.assertEqual(path.read_bytes(), EXAMPLE)
        self.assertEqual(upload(EXAMPLE), result)
        self.assertEqual(list(self.directory.iterdir()), [path])
        path.write_bytes(b"historical")
        with self.assertRaisesRegex(ApiError, "历史题包") as error:
            upload(EXAMPLE)
        self.assertEqual(error.exception.status, 500)
        self.assertEqual(path.read_bytes(), b"historical")
        self.assertEqual(list(self.directory.iterdir()), [path])

    def test_parallel_duplicate_upload(self):
        def submit(_):
            with self.app.app_context():
                return upload(EXAMPLE)["sha256"]

        with ThreadPoolExecutor(max_workers=4) as pool:
            digests = list(pool.map(submit, range(8)))
        self.assertEqual(set(digests), {hashlib.sha256(EXAMPLE).hexdigest()})
        self.assertEqual([p.name for p in self.directory.iterdir()], [digests[0] + ".zip"])

    def test_accept_utf8_stream_shared_files_empty_data_and_scores(self):
        result = upload(bundle({"tests": [POINT, POINT]}, stream=True))
        self.assertEqual(result["title"], "示例题")
        self.assertEqual(result["metadata"]["tests"], [POINT, POINT])
        self.assertNotIn("checker", result["metadata"])
        points = [dict(POINT, score=60), dict(POINT, score=40)]
        result = upload(bundle({"tests": points, "checker": {"type": "tokens"}}, method=zipfile.ZIP_STORED))
        self.assertEqual(result["metadata"]["tests"], points)

    def test_reject_untrusted_metadata(self):
        for metadata, message in [
            (b"\xff", "UTF-8"), ("{", "JSON"), ("[]", "problem.json"), ('{"a":NaN}', "JSON"),
            (r'{"title":"x","\u0074itle":"y"}', "重复字段.*title"),
            ('{"tests":[{"input":"1","input":"2"}]}', "重复字段.*input"),
            ({"title": " "}, "title"), ({"title": "\ud800"}, "JSON"), ({"unknown": 1}, "未知字段"),
            ({"title": "\x00题目"}, "title"),
            ({"statement": "x.md"}, "statement"), ({"type": "special"}, "default"),
            ({"time_limit_ms": True}, "time_limit_ms"), ({"time_limit_ms": 1.0}, "time_limit_ms"),
            ({"memory_limit_mib": 0}, "memory_limit_mib"), ({"checker": None}, "checker"),
            ({"checker": {"type": "float"}}, "checker.type"),
            ({"checker": {"type": "tokens", "flag": 1}}, "未知字段"),
            ({"tests": []}, "至少"), ({"tests": [None]}, r"第 1 个测试点 tests\[0\]"),
            ({"tests": [dict(POINT, flag=True)]}, "未知字段"),
            ({"tests": [dict(POINT, score=True)]}, "score"),
            ({"tests": [dict(POINT, score=None)]}, "score"),
            ({"tests": [dict(POINT, score=90)]}, "合计"),
            ({"tests": [POINT, dict(POINT, score=100)]}, "第 2 个测试点.*全部"),
            ({"tests": [POINT, dict(POINT, output="OUT.txt")]}, r"第 2 个测试点 tests\[1\].output.*OUT.txt"),
            ({"tests": [dict(POINT, input="statement.md")]}, "跨用途"),
            ({"tests": [dict(POINT, output="输入")]}, "跨用途"),
        ]:
            with self.subTest(metadata=repr(metadata)):
                self.rejected(bundle(metadata), message)
        self.rejected(bundle(statement=b"\xff"), "statement.md.*UTF-8")
        self.rejected(bundle(statement="\x00正文"), "statement.md.*空字符")
        self.rejected(bundle(statement=" \r\n"), "题面不能为空")

    def test_reject_structure_errors(self):
        self.rejected(EXAMPLE, "zip", "A+B.txt")
        self.rejected(b"bad", "ZIP")
        self.rejected(EXAMPLE[:-1], "ZIP")
        self.rejected(bundle(method=zipfile.ZIP_BZIP2), "Deflate")
        self.rejected(bundle(extra=["extra"]), "未引用")
        for name in ("folder/", "../1.in", "..\\1.out", "C:1.out"):
            with self.subTest(name=name):
                self.rejected(bundle(extra=[name]), "根目录")
        link = zipfile.ZipInfo("link")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        self.rejected(bundle(extra=[link]), "符号链接")
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            self.rejected(bundle(extra=["problem.json"]), "重名")
        encrypted = bytearray(EXAMPLE)
        encrypted[encrypted.index(b"PK\x01\x02") + 8] |= 1
        self.rejected(encrypted, "加密")
        inconsistent = bytearray(EXAMPLE)
        inconsistent[30] ^= 1
        self.rejected(inconsistent, "文件头")

    def test_corrupt_crc_and_forged_length(self):
        raw = bytearray(bundle(answer=b"X" * 4096))
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            offset = z.getinfo("out.txt").header_offset
        central = raw.index(b"PK\x01\x02", raw.index(b"PK\x01\x02") + 1)
        invalid = raw.copy()
        for pos in (offset + 14, central + 16):
            struct.pack_into("<I", invalid, pos, 0)
        self.rejected(invalid, "out.txt.*CRC")
        # 中央目录和本地头都谎报只有 1 字节。解码器本身必须有输出上限。
        for pos in (offset + 22, central + 24):
            struct.pack_into("<I", raw, pos, 1)
        self.rejected(raw, "out.txt.*实际解压量")

    def test_deployment_limits(self):
        for config, value, label in [
            ("MAX_ZIP_BYTES", len(EXAMPLE) - 1, "压缩包"), ("MAX_ZIP_FILES", 10, "文件数"),
            ("MAX_ENTRY_BYTES", 512, "单文件"), ("MAX_EXPANDED_BYTES", 620, "总量"),
            ("MAX_TIME_MS", 999, "time_limit_ms"), ("MAX_MEMORY_MIB", 255, "memory_limit_mib"),
        ]:
            with self.subTest(config=config), patch.dict(self.app.config, {config: value}):
                self.rejected(EXAMPLE, label)

    def test_publish_failure_cleans_private_temporary_file(self):
        with patch.object(os, "link", side_effect=OSError("disk")):
            self.rejected(EXAMPLE, "存储失败")
