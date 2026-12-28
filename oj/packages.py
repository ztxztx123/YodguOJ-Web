"""教师题包的服务端校验与私有存储，遵循 OJ 题包规范 v0.1。"""

import hashlib
import json
import os
import stat
import struct
import tempfile
import zlib
from pathlib import Path

from flask import current_app
from werkzeug.datastructures import FileStorage

from .errors import ApiError

# 普通、单卷 ZIP 的三种固定长度记录。不同打包器可在记录后追加变长的文件名、扩展和注释。
_END = struct.Struct("<4s4H2IH")
_CENTRAL = struct.Struct("<4s6H3I5H2I")
_LOCAL = struct.Struct("<4s5H3I2H")
_HEADER_ERROR = "ZIP 文件头或目录损坏，请重新打包。"


def _require(ok, message):
    if not ok:
        raise ApiError(message)


def _utf8(raw, name):
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ApiError(f"{name} 必须使用 UTF-8 编码。") from exc


def _check_extra(data, name):
    # 不接受用 ZIP64 扩展字段重新指定的长度或文件偏移。
    pos = 0
    while pos < len(data):
        _require(pos + 4 <= len(data), f"{name} 的 ZIP 扩展字段损坏。")
        kind, size = struct.unpack_from("<HH", data, pos)
        _require(kind != 1, f"{name} 使用 ZIP64，请改用普通 ZIP。")
        pos += 4 + size
        _require(pos <= len(data), f"{name} 的 ZIP 扩展字段损坏。")


def _directory(raw):
    """先核实目录边界和声明数量，避免为大量条目分配对象后才发现超限。"""
    cfg = current_app.config
    earliest = max(0, len(raw) - _END.size - 65535)
    end = raw.rfind(b"PK\x05\x06", earliest)
    while end >= 0:
        if end + _END.size <= len(raw):
            _, disk, start_disk, here, count, length, central, comment = _END.unpack_from(raw, end)
            if end + _END.size + comment == len(raw):
                break
        end = raw.rfind(b"PK\x05\x06", earliest, end)
    else:
        raise ApiError("ZIP 缺少有效的目录结束记录。")

    _require(not disk and not start_disk and here == count, "不支持分卷 ZIP。")
    _require(central + length == end, _HEADER_ERROR)
    _require(count <= cfg["MAX_ZIP_FILES"], f"ZIP 文件数不能超过 {cfg['MAX_ZIP_FILES']} 个。")

    entries = {}
    names = set()
    pos = central
    total = 0
    for _ in range(count):
        _require(pos + _CENTRAL.size <= end, _HEADER_ERROR)
        (sig, _, _, flags, method, _, _, crc, packed, size, n, x, c,
         volume, _, attrs, local) = _CENTRAL.unpack_from(raw, pos)
        pos += _CENTRAL.size
        _require(sig == b"PK\x01\x02" and volume == 0 and pos + n + x + c <= end, _HEADER_ERROR)
        try:
            name = raw[pos:pos + n].decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ApiError("ZIP 文件名必须使用 UTF-8 编码。") from exc
        _check_extra(raw[pos + n:pos + n + x], name)
        pos += n + x + c
        _require(name not in {"", ".", ".."} and not any(
            ch in "/\\:" or ord(ch) < 32 for ch in name
        ), f"只允许 ZIP 根目录文件，文件名不合法：{name!r}。")
        # 同时核验 DOS 目录、重解析点、设备等属性和 Unix 文件类型。只读字节，不按上传路径解包。
        _require(not (attrs & 0x458) and stat.S_IFMT(attrs >> 16) in (0, stat.S_IFREG),
                 f"{name} 不是普通文件，不接受目录、设备或符号链接。")
        _require(name not in names, f"ZIP 存在重名文件：{name}。")
        _require(local < central and local not in entries, f"{name} 的文件偏移无效或重复。")
        _require(not flags & 0x41, f"{name} 已加密，请上传无密码题包。")
        _require(not flags & ~0x080E and method in (0, 8), f"{name} 仅支持存储或 Deflate 压缩。")
        _require(size <= cfg["MAX_ENTRY_BYTES"], f"{name} 解压大小超过单文件上限。")
        total += size
        _require(total <= cfg["MAX_EXPANDED_BYTES"], "ZIP 解压总量超过上限。")
        names.add(name)
        entries[local] = (name, flags, method, crc, packed, size)

    _require(pos == end, _HEADER_ERROR)
    for name in ("problem.json", "statement.md"):
        _require(name in names, f"ZIP 根目录缺少 {name}。")
    _require(0 in entries, _HEADER_ERROR)
    return entries, central, names


def _read_files(raw):
    entries, central, names = _directory(raw)
    budget = current_app.config["MAX_EXPANDED_BYTES"]
    text = {}
    # 每个本地条目必须在下一个文件头（最后一个则在中央目录）之前恰好结束。
    offsets = sorted(entries) + [central]
    for pos, stop in zip(offsets, offsets[1:]):
        name, flags, method, crc, packed, size = entries[pos]
        error = f"{name} 的 ZIP 文件头或长度不一致。"
        _require(pos + _LOCAL.size <= stop, error)
        sig, _, bits, mode, _, _, checksum, length, original, n, x = _LOCAL.unpack_from(raw, pos)
        pos += _LOCAL.size
        start = pos + n + x
        finish = start + packed
        _require(sig == b"PK\x03\x04" and bits == flags and mode == method and finish <= stop, error)
        _require(raw[pos:pos + n] == name.encode("utf-8"), error)
        _check_extra(raw[pos + n:start], name)
        if flags & 8:
            # 流式 ZIP 把 CRC 和两个长度放在文件尾，可能附带 4 字节签名。
            trailer = raw[finish:stop]
            if len(trailer) == 16 and trailer.startswith(b"PK\x07\x08"):
                trailer = trailer[4:]
            _require(trailer == struct.pack("<III", crc, packed, size), error)
            _require(checksum in (0, crc) and length in (0, packed) and original in (0, size), error)
        else:
            _require(finish == stop and (checksum, length, original) == (crc, packed, size), error)

        # ZipExtFile 会按声明长度截断读取。这里直接限制 Deflate 的实际输出，额外读一个字节
        # 识别伪造的小尺寸，且不允许压缩流尾随其它内容。隐藏文件核对完即可释放。
        limit = min(size, budget, current_app.config["MAX_ENTRY_BYTES"])
        source = memoryview(raw)[start:finish]
        if method == 8:
            stream = zlib.decompressobj(-zlib.MAX_WBITS)
            try:
                data = stream.decompress(source, limit + 1)
            except zlib.error as exc:
                raise ApiError(f"{name} 压缩数据损坏。") from exc
            _require(len(data) <= limit, f"{name} 实际解压量超过声明值或配置上限。")
            _require(stream.eof and not stream.unused_data and not stream.unconsumed_tail,
                     f"{name} 压缩流损坏或存在多余数据。")
        else:
            _require(len(source) <= limit, f"{name} 实际大小超过声明值或配置上限。")
            data = source
        _require(len(data) == size and zlib.crc32(data) == crc, f"{name} 长度或 CRC 校验失败。")
        budget -= len(data)
        if name in ("problem.json", "statement.md"):
            text[name] = _utf8(bytes(data), name)
    return names, text


def _unique_object(pairs):
    value = {}
    for key, item in pairs:
        _require(key not in value, f"problem.json 含重复字段 {key!r}。")
        value[key] = item
    return value


def _reject_constant(value):
    raise ValueError(value)


def _fields(obj, allowed, label):
    _require(isinstance(obj, dict), f"{label} 必须是对象。")
    for key in obj:
        _require(key in allowed, f"{label} 含未知字段 {key!r}。")


def _positive(value, maximum, field):
    # Python 的 bool 是 int 的子类，必须严格拒绝 true、false 和 1.0 一类的浮点数。
    _require(type(value) is int and 0 < value <= maximum, f"{field} 必须是 1 至 {maximum} 的整数。")


def _metadata(source, names):
    try:
        data = json.loads(source, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
        # 拒绝 JSON 字符串里未配对的 Unicode 代理项，避免入库后无法再编码。
        json.dumps(data, ensure_ascii=False, allow_nan=False).encode("utf-8")
    except (ValueError, RecursionError, OverflowError) as exc:
        raise ApiError("problem.json 必须是合法的 UTF-8 JSON。") from exc

    _fields(data, {"title", "statement", "type", "time_limit_ms", "memory_limit_mib", "checker", "tests"},
            "problem.json")
    _require(isinstance(data.get("title"), str) and data["title"].strip(), "title 题目标题不能为空。")
    # SQLite 的文本长度函数遇到 NUL 会提前终止；在写入前报告具体出错字段。
    _require("\x00" not in data["title"], "title 不能包含空字符。")
    _require(data.get("statement") == "statement.md", "statement 必须为 statement.md。")
    _require(data.get("type") == "default", "type 仅支持 default。")
    _positive(data.get("time_limit_ms"), current_app.config["MAX_TIME_MS"], "time_limit_ms")
    _positive(data.get("memory_limit_mib"), current_app.config["MAX_MEMORY_MIB"], "memory_limit_mib")
    if "checker" in data:
        _fields(data["checker"], {"type"}, "checker")
        _require(data["checker"].get("type") == "tokens", "checker.type 仅支持 tokens。")
    tests = data.get("tests")
    _require(isinstance(tests, list) and tests, "tests 至少要包含一个测试点。")

    # 测试顺序以清单为准，允许同用途共享文件。省略全部分值时保留原意，不能逐点取整。
    used = {"problem.json": "metadata", "statement.md": "statement"}
    total = 0
    for index, test in enumerate(tests):
        label = f"第 {index + 1} 个测试点 tests[{index}]"
        _fields(test, {"input", "output", "score"}, label)
        for role in ("input", "output"):
            name = test.get(role)
            _require(isinstance(name, str) and name, f"{label}.{role} 必须是文件名。")
            _require(name in names, f"{label}.{role} 引用的文件不存在：{name!r}。")
            _require(used.setdefault(name, role) == role, f"{label}.{role} 不能跨用途复用文件：{name}。")
        _require(("score" in test) == ("score" in tests[0]), f"{label}.score 应全部填写或全部省略。")
        if "score" in test:
            _positive(test["score"], 100, f"{label}.score")
            total += test["score"]
    _require(total in (0, 100), "tests 测试点分值合计必须为 100。")
    for name in sorted(names - used.keys()):
        raise ApiError(f"ZIP 包含未引用文件：{name}。")
    return data


def store_package(upload: FileStorage) -> dict:
    """只向网站业务层返回版本信息。metadata 和 sha256 不得直接发给学生。"""
    _require(upload and upload.filename.lower().endswith(".zip"), "请选择一个 .zip 题包。")
    directory = Path(current_app.config["PACKAGE_DIR"])
    limit = current_app.config["MAX_ZIP_BYTES"]
    digest = hashlib.sha256()
    temporary = None
    try:
        directory.mkdir(parents=True, exist_ok=True)
        # 临时文件与最终文件置于同卷。只根据服务器计算的摘要命名，完全不使用客户端路径。
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as target:
            temporary = Path(target.name)
            while chunk := upload.stream.read(65536):
                _require(target.tell() + len(chunk) <= limit, f"ZIP 压缩包超过 {limit} 字节上限。")
                target.write(chunk)
                digest.update(chunk)
            target.flush()
            os.fsync(target.fileno())

        names, text = _read_files(temporary.read_bytes())
        metadata = _metadata(text["problem.json"], names)
        statement = text["statement.md"]
        _require(statement.strip(), "statement.md 题面不能为空。")
        _require("\x00" not in statement, "statement.md 不能包含空字符。")
        sha256 = digest.hexdigest()
        destination = directory / f"{sha256}.zip"
        # 原子创建正式文件名，不覆盖其它并发请求已保存的同一题包。
        # 先保证文件可用，再允许调用方写版本记录。事务回滚时也不能删除其它版本正在引用的包。
        try:
            os.link(temporary, destination)
        except FileExistsError:
            if not stat.S_ISREG(destination.lstat().st_mode):
                raise ApiError("同名题包存储异常，请联系管理员。", status=500)
            with destination.open("rb") as existing:
                if hashlib.file_digest(existing, "sha256").hexdigest() != sha256:
                    raise ApiError("历史题包校验失败，请联系管理员。", status=500)
        return {
            "title": metadata["title"].strip(), "statement": statement, "sha256": sha256,
            "time_limit_ms": metadata["time_limit_ms"], "memory_limit_mib": metadata["memory_limit_mib"],
            "metadata": metadata,
        }
    except OSError as exc:
        raise ApiError("题包存储失败，请联系管理员。", status=500) from exc
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
