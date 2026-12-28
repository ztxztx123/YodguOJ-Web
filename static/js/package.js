/* 题包规范 v0.1。只在浏览器内预检，接入 Flask 后仍须在服务端独立校验。 */
(() => {
  'use strict';

  const MiB = 1024 * 1024;
  // 前三个上限分别约束读取原包、解压单个文件和解压整包的字节数。
  // 它们用于控制本地演示的资源开销，题目中的运行时间和内存限制另行校验。
  const limits = Object.freeze({
    zipBytes: 8 * MiB, fileBytes: 2 * MiB, totalBytes: 16 * MiB,
    files: 128, timeLimitMs: 60000, memoryLimitMib: 2048
  });

  function check(ok, message) {
    if (!ok) throw new Error(message);
  }

  function utf8(bytes, label, isName = false) {
    try {
      // 文件名逐字匹配，即使前面有 BOM 也不自动删掉。
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: isName }).decode(bytes);
    } catch {
      throw new Error(label + ' 必须使用 UTF-8 编码。');
    }
  }

  // ZIP 尾部的中央目录提供文件清单。先核对结构和声明的大小，再逐项解压。
  function directory(raw) {
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const u16 = offset => view.getUint16(offset, true);
    const u32 = offset => view.getUint32(offset, true);
    const invalid = 'ZIP 结构损坏，请重新打包。';
    // 普通 ZIP 的目录结束记录（EOCD）固定部分占 22 字节，注释长度占 2 字节。
    // 从尾部回查时同时验证注释末端正好落在文件末尾，减少把注释内容误当记录的可能。
    let end = raw.length - 22;
    const earliest = Math.max(0, end - 65535); // EOCD 记录后可能跟 ZIP 注释。
    while (end >= earliest &&
           (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== raw.length)) end--;
    check(end >= earliest, '找不到有效的 ZIP 目录，请选择完整的 .zip 题包。');
    const count = u16(end + 10);
    const central = u32(end + 16);
    check(!u16(end + 4) && !u16(end + 6) && count === u16(end + 8), '不支持分卷 ZIP。');
    check(count <= limits.files, 'ZIP 文件数量不能超过 128 个。');
    check(central + u32(end + 12) === end, invalid);

    function checkExtra(pos, stop) {
      // 扩展字段由 2 字节编号、2 字节长度和对应数据组成。编号 1 表示 ZIP64，
      // 它可能改用 64 位长度与偏移，不能继续按本解析器的普通 ZIP 布局计算。
      while (pos < stop) {
        check(pos + 4 <= stop, invalid);
        check(u16(pos) !== 1, '请使用普通 ZIP，暂不支持 ZIP64。');
        pos += 4 + u16(pos + 2);
        check(pos <= stop, invalid);
      }
    }

    const names = new Set();
    const entries = [];
    let pos = central;
    let declared = 0;
    for (let i = 0; i < count; i++) {
      check(pos + 46 <= end && u32(pos) === 0x02014b50, invalid);
      const flags = u16(pos + 8);
      const method = u16(pos + 10);
      const crc = u32(pos + 16);
      const compressed = u32(pos + 20);
      const size = u32(pos + 24);
      const attrs = u32(pos + 38);
      const local = u32(pos + 42);
      const nameEnd = pos + 46 + u16(pos + 28);
      const extraEnd = nameEnd + u16(pos + 30);
      check(extraEnd + u16(pos + 32) <= end && u16(pos + 34) === 0, invalid);
      checkExtra(nameEnd, extraEnd);
      const name = utf8(raw.subarray(pos + 46, nameEnd), '文件名', true);
      check(name && name !== '.' && name !== '..' && !/[/\\:\x00-\x1f]/.test(name),
        '只允许根目录文件，请移除外层文件夹或路径：' + name);
      const unixType = (attrs >>> 16) & 0xf000;
      // 外部属性的低位记录 DOS/Windows 标志，高位可能包含 Unix 文件类型。
      // 有些打包工具不写 Unix 类型，此时仍按低位标志排除目录等非普通文件。
      check(!(attrs & 0x418) && (unixType === 0 || unixType === 0x8000),
        name + ' 不是普通文件，不能使用目录、符号链接或设备文件。');
      check(!names.has(name), 'ZIP 中存在重名文件：' + name);
      names.add(name);
      check(!(flags & 0x41), name + ' 已加密，请用无密码 ZIP。');
      check(!(flags & ~0x080e) && (method === 0 || method === 8),
        name + ' 请使用 ZIP 的存储或 Deflate 压缩方式。');
      check(size <= limits.fileBytes, name + ' 解压后超过单文件 2 MiB 限制。');
      declared += size;
      check(declared <= limits.totalBytes, 'ZIP 解压后总量不能超过 16 MiB。');
      entries.push({ local, name, flags, method, crc, compressed, size });
      pos = extraEnd + u16(pos + 32);
    }
    check(pos === end, invalid);

    // 以实际偏移顺序逐个核对本地头和数据区，避免重叠、遗漏或两套文件名。
    entries.sort((a, b) => a.local - b.local);
    let next = 0;
    for (const entry of entries) {
      const { local, name, flags, method, crc, compressed, size } = entry;
      const error = name + ' 的 ZIP 文件头或长度不一致。';
      check(local === next && local + 30 <= central && u32(local) === 0x04034b50, error);
      const nameEnd = local + 30 + u16(local + 26);
      entry.start = nameEnd + u16(local + 28);
      next = entry.start + compressed;
      check(next <= central && u16(local + 6) === flags && u16(local + 8) === method, error);
      check(utf8(raw.subarray(local + 30, nameEnd), '文件名', true) === name, error);
      checkExtra(nameEnd, entry.start);
      // 流式写入的 ZIP 用标志位 3 表示校验和及大小写在数据之后。
      let fields = local + 14;
      if (flags & 8) {
        if (next + 16 <= central && u32(next) === 0x08074b50) next += 4;
        fields = next;
        next += 12;
      }
      check(next <= central && u32(fields) === crc && u32(fields + 4) === compressed &&
        u32(fields + 8) === size, error);
    }
    check(next === central, invalid);
    return entries;
  }

  const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    return value;
  });

  async function extract(raw, entry, budget) {
    const { name, start, compressed, size, method } = entry;
    const bytes = raw.subarray(start, start + compressed);
    // 仅保留元数据和题面。隐藏测试数据逐块核对长度、CRC 后即丢弃。
    const output = (name === 'problem.json' || name === 'statement.md') ? new Uint8Array(size) : null;
    let length = 0;
    let crc = 0xffffffff;
    function consume(chunk) {
      // 中央目录里的大小来自上传文件。每收到一块都按实际长度扣减整包共享的额度，
      // 同时核对本文件的声明大小。超限就中断，避免等所有文件解压完才发现。
      budget.remaining -= chunk.length;
      check(length + chunk.length <= size && budget.remaining >= 0,
        name + ' 实际解压量超过声明大小或题包上限。');
      output?.set(chunk, length);
      length += chunk.length;
      for (const byte of chunk) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    }
    if (method === 0) {
      consume(bytes);
    } else {
      let decoder;
      try {
        decoder = new DecompressionStream('deflate-raw');
      } catch {
        throw new Error('浏览器不支持 ZIP 解压，请使用新版 Edge 或 Chrome。');
      }
      const reader = new Blob([bytes]).stream().pipeThrough(decoder).getReader();
      try {
        while (true) {
          const { done, value } = await reader.read().catch(() => {
            throw new Error(name + ' 解压失败，压缩数据可能已损坏。');
          });
          if (done) break;
          consume(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    check(length === size && ((crc ^ 0xffffffff) >>> 0) === entry.crc,
      name + ' 长度或 CRC 校验失败，请重新打包。');
    return output;
  }

  function parseMetadata(source) {
    let data;
    try {
      data = JSON.parse(source, (key, value, context) => {
        // 现代浏览器可取原始数值字面量，避免 1.0、1e0 被当作正整数。
        if (typeof value === 'number' && context?.source && !/^\d+$/.test(context.source)) {
          return NaN;
        }
        return value;
      });
    } catch {
      throw new Error('problem.json 必须是合法的 UTF-8 JSON。');
    }
    // JSON.parse 会静默覆盖重名键。语法通过后按对象检查键，比较转义还原后的名称。
    const stack = [];
    const tokens = /"(?:\\.|[^"\\])*"\s*:?|[{}]/g;
    for (const [token] of source.matchAll(tokens)) {
      if (token === '{') stack.push(new Set());
      else if (token === '}') stack.pop();
      else if (token.endsWith(':')) {
        const key = JSON.parse(token.slice(0, -1));
        const keys = stack.at(-1);
        check(!keys.has(key), 'problem.json 含重复字段：' + key);
        keys.add(key);
      }
    }
    return data;
  }

  function fields(obj, allowed, path) {
    check(obj && typeof obj === 'object' && !Array.isArray(obj), path + ' 必须是对象。');
    for (const key of Object.keys(obj)) {
      check(allowed.includes(key), path + ' 含未知字段：' + key);
    }
  }

  function positive(value, field, max) {
    check(Number.isSafeInteger(value) && value > 0 && value <= max,
      field + ' 必须是 1 至 ' + max + ' 之间的整数。');
  }

  function validate(data, files) {
    fields(data, ['title', 'statement', 'type', 'time_limit_ms', 'memory_limit_mib', 'checker', 'tests'],
      'problem.json');
    check(typeof data.title === 'string' && data.title.trim(), 'title 题目标题不能为空。');
    check(data.statement === 'statement.md', 'statement 必须为 statement.md。');
    check(data.type === 'default', 'type 仅支持 default。');
    positive(data.time_limit_ms, 'time_limit_ms', limits.timeLimitMs);
    positive(data.memory_limit_mib, 'memory_limit_mib', limits.memoryLimitMib);
    if (Object.hasOwn(data, 'checker')) {
      fields(data.checker, ['type'], 'checker');
      check(data.checker.type === 'tokens', 'checker.type 仅支持 tokens。');
    }
    check(Array.isArray(data.tests) && data.tests.length, 'tests 至少要包含一个测试点。');
    // 每个文件名只对应一种用途。多个测试点可共享同一个输入文件，
    // 但不能把它再当作标准答案，也不能把题面或元数据用作测试数据。
    // 最后反查目录，拒绝没有任何测试点引用的多余文件。
    const used = new Map([['problem.json', 'metadata'], ['statement.md', 'statement']]);
    let totalScore = 0;
    // 第一个测试点决定整包的计分方式。全省略时留给后续评测按点数计算，
    // 显式给分时每点都要有正整数分值，整包合计 100 分。
    const scored = Object.hasOwn(data.tests[0] ?? {}, 'score');
    for (const [index, test] of data.tests.entries()) {
      const path = 'tests[' + index + ']';
      fields(test, ['input', 'output', 'score'], path);
      for (const role of ['input', 'output']) {
        const name = test[role];
        const label = '第 ' + (index + 1) + ' 个测试点 ' + path + '.' + role;
        check(typeof name === 'string' && name, label + ' 必须是文件名。');
        check(files.has(name), label + ' 引用的文件不存在：' + name);
        check(!used.has(name) || used.get(name) === role, label + ' 不能跨用途复用文件：' + name);
        used.set(name, role);
      }
      check(Object.hasOwn(test, 'score') === scored, path + '.score 应全部填写或全部省略。');
      if (scored) {
        positive(test.score, path + '.score', 100);
        totalScore += test.score;
      }
    }
    check(!scored || totalScore === 100, '测试点分值合计必须为 100。');
    for (const name of files.keys()) check(used.has(name), 'ZIP 包含未引用文件：' + name);
  }

  async function read(file) {
    check(file && typeof file.arrayBuffer === 'function', '请选择 ZIP 题包。');
    check(file.size <= limits.zipBytes, 'ZIP 题包不能超过 8 MiB。');
    const raw = new Uint8Array(await file.arrayBuffer());
    const entries = directory(raw);
    const files = new Map(entries.map(entry => [entry.name, entry]));
    check(files.has('problem.json'), 'ZIP 根目录缺少 problem.json。');
    check(files.has('statement.md'), 'ZIP 根目录缺少 statement.md。');
    const budget = { remaining: limits.totalBytes };
    // 优先验证 problem.json 及其文件引用，配置错误时直接向调用方报告具体字段。
    // 所有文件都通过检查后才返回结果。此函数本身不创建草稿或改变已有的发布状态。
    const metadata = await extract(raw, files.get('problem.json'), budget);
    const data = parseMetadata(utf8(metadata, 'problem.json'));
    validate(data, files);
    const statement = utf8(await extract(raw, files.get('statement.md'), budget), 'statement.md');
    check(statement.trim(), 'statement.md 题面不能为空。');
    for (const entry of entries) {
      if (entry.name !== 'problem.json' && entry.name !== 'statement.md') {
        await extract(raw, entry, budget);
      }
    }
    check(globalThis.crypto?.subtle, '计算 SHA-256 需要在本机 localhost 或 HTTPS 下打开网站。');
    // 题包标识按上传的 ZIP 原始字节计算。重新压缩同一批文件也可能得到不同的摘要，
    // 因而不能用解压后的文本拼接结果代替它。
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', raw));
    const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    // UI 只得到公开预览和摘要。不要将原包、输入或标准答案写入浏览器存储。
    return {
      title: data.title.trim(), statement, timeLimitMs: data.time_limit_ms,
      memoryLimitMib: data.memory_limit_mib, sha256, testCount: data.tests.length
    };
  }

  globalThis.OJPackage = Object.freeze({ read, limits });
})();
