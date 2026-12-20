'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { crc32, deflateRawSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
require('../static/js/package.js');
require('../static/js/example.js');
const { read, limits } = globalThis.OJPackage;

// 在内存里造小型 ZIP，允许单独改坏一个字段，验证拒绝原因。测试不依赖网络或第三方库。
function zip(entries) {
  const chunks = [];
  const directory = [];
  let offset = 0;
  for (const [name, content, options = {}] of entries) {
    const filename = Buffer.from(name);
    const bytes = Buffer.from(content);
    const body = options.store ? bytes : deflateRawSync(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800 | (options.flags ?? 0), 6);
    local.writeUInt16LE(options.store ? 0 : 8, 8);
    local.writeUInt32LE(options.crc ?? crc32(bytes), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(options.size ?? bytes.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x0314, 4);
    local.copy(central, 6, 4);
    central.writeUInt32LE(options.attrs ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    directory.push(central, filename);

    const descriptor = (options.flags & 8) ? Buffer.alloc(16) : Buffer.alloc(0);
    if (descriptor.length) {
      descriptor.writeUInt32LE(0x08074b50);
      local.copy(descriptor, 4, 14, 26);
      local.fill(0, 14, 26);
    }
    chunks.push(local, filename, body, descriptor);
    offset += local.length + filename.length + body.length + descriptor.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return new Blob([...chunks, ...directory, end]);
}

const point = { input: '输入', output: 'out.txt' };
const base = {
  title: ' 示例题 ', type: 'default', statement: 'statement.md',
  time_limit_ms: 1000, memory_limit_mib: 256, tests: [point]
};
const raw = JSON.stringify(base);
const statement = '# 题面\n\n样例\n';
function files(changes = {}) {
  const json = typeof changes === 'string' ? changes : JSON.stringify({ ...base, ...changes });
  return [['problem.json', json], ['statement.md', statement], ['输入', ''], ['out.txt', '秘密答案']];
}

test('一键载入的示例与技术仓库原包逐字节一致', async () => {
  const file = globalThis.OJExample();
  const bytes = readFileSync(join(__dirname, '..', 'examples', 'A+B.zip'));
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    '0f52dac5dd2f4282b12282622818f956ba4b3478415606396a7810eab0f5373a');
});

test('项目 A+B 示例包通过，摘要按 ZIP 原始字节计算', async () => {
  const bytes = readFileSync(join(__dirname, '..', 'examples', 'A+B.zip'));
  const result = await read(new Blob([bytes]));
  assert.equal(result.title, 'A+B Problem');
  assert.equal(result.testCount, 5);
  assert.equal(result.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.match(result.statement, /样例/);
});

test('支持存储、Deflate、流式写入、UTF-8 文件名、空输入和全省分数，仅返回六个公共字段', async () => {
  const entries = files();
  entries[1].push({ store: true });
  entries[3].push({ flags: 8 });
  const result = await read(zip(entries.reverse()));
  assert.match(result.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(result, {
    title: '示例题', statement, timeLimitMs: 1000, memoryLimitMib: 256,
    sha256: result.sha256, testCount: 1
  });
});

test('允许指定 tokens、同用途共享文件、空标准答案及显式总分 100', async () => {
  const entries = files({
    checker: { type: 'tokens' },
    tests: [{ ...point, score: 40 }, { ...point, score: 60 }]
  });
  entries[3][1] = '';
  assert.equal((await read(zip(entries))).testCount, 2);
});

test('拒绝错误元数据、重复键、未知字段和错误的测试点引用', async () => {
  for (const [change, message] of [
    ['{', /合法/],
    [raw.replace('"title"', '"\\u0074itle":"另一个","title"'), /重复字段.*title/],
    [raw.replace('"input"', '"input":"另一个","input"'), /重复字段.*input/],
    [{ title: '  ' }, /title/],
    [{ other: 1 }, /未知字段/],
    [{ statement: 'task.md' }, /statement/],
    [{ type: 'special' }, /default/],
    [{ time_limit_ms: true }, /time_limit_ms/],
    [raw.replace('1000', '1000.0'), /time_limit_ms/],
    [{ time_limit_ms: 60001 }, /time_limit_ms/],
    [{ memory_limit_mib: 2049 }, /memory_limit_mib/],
    [{ checker: null }, /checker/],
    [{ checker: { type: 'custom' } }, /checker.type/],
    [{ checker: { type: 'tokens', flag: 1 } }, /未知字段/],
    [{ tests: [] }, /至少/],
    [{ tests: [null] }, /tests\[0\]/],
    [{ tests: [{ ...point, wrong: true }] }, /未知字段/],
    [{ tests: [{ ...point, score: 90 }] }, /合计/],
    [{ tests: [{ ...point, score: null }] }, /score/],
    [{ tests: [point, { ...point, score: 100 }] }, /全部/],
    [{ tests: [{ ...point, output: 'OUT.txt' }] }, /tests\[0\].output.*OUT.txt/],
    [{ tests: [{ ...point, output: '输入' }] }, /跨用途/],
    [{ tests: [{ ...point, input: 'statement.md' }] }, /跨用途/]
  ]) {
    await assert.rejects(read(zip(files(change))), message, JSON.stringify(change));
  }
});

test('拒绝目录、路径、重复、额外、加密、符号链接和损坏条目', async () => {
  await assert.rejects(read(new Blob(['bad'])), /ZIP/);
  await assert.rejects(read(zip(files().slice(1))), /problem.json/);
  await assert.rejects(read(zip(files()).slice(0, -1)), /ZIP/);
  for (const [name, options, message] of [
    ['folder/', {}, /根目录/],
    ['..\\out', {}, /根目录/],
    ['../out', {}, /根目录/],
    ['out.txt', {}, /重名/],
    ['extra', {}, /未引用/],
    ['locked', { flags: 1 }, /加密/],
    ['link', { attrs: 0xa1ff0000 }, /符号链接/],
    ['directory', { attrs: 0x10 }, /普通文件/]
  ]) {
    await assert.rejects(read(zip([...files(), [name, '', options]])), message);
  }
  const damaged = files();
  damaged[3].push({ crc: 1 });
  await assert.rejects(read(zip(damaged)), /out.txt.*CRC/);
  const mismatch = new Uint8Array(await zip(files()).arrayBuffer());
  mismatch[30] ^= 1;
  await assert.rejects(read(new Blob([mismatch])), /文件头/);
});

test('拒绝非法 UTF-8 和空题面', async () => {
  for (const [index, value, message] of [
    [0, Buffer.from([255]), /problem.json.*UTF-8/],
    [1, Buffer.from([255]), /statement.md.*UTF-8/],
    [1, ' \n', /题面不能为空/]
  ]) {
    const entries = files();
    entries[index][1] = value;
    await assert.rejects(read(zip(entries)), message);
  }
});

test('压缩量、个数、单文件和总量受限，伪造小尺寸也不能绕过解压限制', async () => {
  await assert.rejects(read(new Blob([Buffer.alloc(limits.zipBytes + 1)])), /8 MiB/);
  const many = Array.from({ length: 129 }, (_, i) => [String(i), '']);
  await assert.rejects(read(zip(many)), /128/);
  await assert.rejects(read(zip([['big', '', { size: limits.fileBytes + 1 }]])), /2 MiB/);
  const large = many.slice(0, 9).map(([name]) => [name, '', { size: limits.fileBytes }]);
  await assert.rejects(read(zip(large)), /16 MiB/);
  const forged = files();
  forged[3] = ['out.txt', Buffer.alloc(256 * 1024), { size: 1 }];
  await assert.rejects(read(zip(forged)), /实际解压量/);
});
