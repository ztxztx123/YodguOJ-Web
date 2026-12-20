// 在项目根目录执行 node --test tests/model.test.cjs。测试只在内存中构造演示数据。
const { test } = require("node:test");
const assert = require("node:assert/strict");
require("../static/js/model.js");

const pkg = {
  title: "A+B", statement: "求和", timeLimitMs: 1000, memoryLimitMib: 256,
  sha256: "a".repeat(64), testCount: 3
};
const text = { title: "新标题", statement: "    保留缩进\n" };

function fixture() {
  const version = {
    ...pkg, sha256: null, testCount: 0, createdAt: "2026-06-01T00:00:00.000Z"
  };
  return {
    accounts: [
      { id: "s1", role: "student", active: true },
      { id: "t1", role: "teacher", active: true },
      { id: "t2", role: "teacher", active: true },
      { id: "a1", role: "admin", active: true }
    ],
    problems: [
      { id: 1002, owner: "t2", published: 1, tag: "数学", level: "入门", versions: [version] },
      { id: 1001, owner: "t1", published: 1, tag: "基础", level: "入门", versions: [version] },
      { id: 1003, owner: "t1", published: null, state: "withdrawn", versions: [version] }
    ]
  };
}

test("三种身份互斥，管理员不能越权出题，停用账号不能切换", () => {
  const store = OJModel.create(fixture());
  assert.equal(store.user().id, "s1");
  assert.throws(() => store.accounts(), /无权/);
  assert.throws(() => store.publish(1001, 1), /无权/);
  assert.throws(() => store.add(pkg), /无权/);
  store.switchRole("teacher");
  assert.throws(() => store.accounts(), /无权/);
  assert.throws(() => store.library(), /无权/);
  assert.throws(() => store.problem(1001), /无权/);
  store.switchRole("admin");
  assert.equal(store.accounts().length, 4);
  assert.throws(() => store.mine(), /无权/);
  assert.throws(() => store.add(pkg), /无权/);
  assert.throws(() => store.library(), /无权/);
  const seed = fixture();
  seed.accounts[1].active = false;
  const limited = OJModel.create(seed);
  assert.throws(() => limited.switchRole("teacher"), /停用/);
  assert.throws(() => limited.switchRole("unknown"), /不存在/);
  assert.equal(limited.user().id, "s1");
});

test("教师只能操作自己的题目，直接传入他人的题号也会被拒绝", () => {
  const store = OJModel.create(fixture());
  store.switchRole("teacher");
  assert.deepEqual(store.mine().map(p => p.id), [1001, 1003]);
  assert.equal(store.manage(1003).state, "withdrawn");
  for (const id of [1002, 9999]) {
    assert.throws(() => store.manage(id), /无权/);
    assert.throws(() => store.replace(id, pkg), /无权/);
    assert.throws(() => store.edit(id, 1, text), /无权/);
    assert.throws(() => store.publish(id, 1), /无权/);
    assert.throws(() => store.unpublish(id), /无权/);
  }
});

test("学生只能看已发布版本的公开字段，编辑模拟题不会使新版本外泄", () => {
  const store = OJModel.create(fixture());
  assert.deepEqual(store.library().map(p => p.id), [1001, 1002]);
  const visible = {
    id: 1001, title: "A+B", statement: "求和", timeLimitMs: 1000,
    memoryLimitMib: 256, tag: "基础", level: "入门", version: 1
  };
  assert.deepEqual(store.problem(1001), visible);
  assert.throws(() => store.problem(1003), /尚未发布/);
  store.switchRole("teacher");
  assert.equal(store.edit(1001, 1, text), 2);
  assert.equal(store.manage(1001).versions[1].sha256, null);
  store.switchRole("student");
  assert.deepEqual(store.library()[0], visible);
  assert.deepEqual(store.problem(1001), visible);
});

test("新题先隐藏，替换题包后可基于历史版改文字、发布、撤下、再次发布", () => {
  const store = OJModel.create(fixture());
  store.switchRole("teacher");
  const id = store.add({ ...pkg, owner: "t2", published: 1, tests: ["隐藏数据"] });
  assert.equal(id, 1004);
  assert.equal(store.mine()[0].state, "draft");
  assert.equal(store.manage(id).versions[0].tests, undefined);
  assert.throws(() => store.unpublish(id), /仅可/);
  store.switchRole("student");
  assert.throws(() => store.problem(id), /尚未发布/);
  store.switchRole("teacher");
  store.publish(id, 1);
  assert.equal(store.replace(id, { ...pkg, sha256: "b".repeat(64), timeLimitMs: 2000 }), 2);
  assert.equal(store.edit(id, 1, { ...text, timeLimitMs: 99 }), 3);
  const edited = store.manage(id).versions[2];
  assert.equal(edited.sha256, pkg.sha256);
  assert.equal(edited.timeLimitMs, 1000);
  assert.equal(edited.statement, text.statement);
  assert.equal(store.manage(id).published, 1);
  store.publish(id, 3);
  store.switchRole("student");
  assert.equal(store.problem(id).title, text.title);
  assert.equal(store.problem(id).version, 3);
  store.switchRole("teacher");
  store.unpublish(id);
  assert.equal(store.manage(id).state, "withdrawn");
  assert.equal(store.manage(id).published, null);
  assert.equal(store.manage(id).versions.length, 3);
  store.switchRole("student");
  assert.throws(() => store.problem(id), /尚未发布/);
  store.switchRole("teacher");
  store.publish(id, 2);
  store.switchRole("student");
  assert.equal(store.problem(id).timeLimitMs, 2000);
});

test("无效版本和无效题包不改动当前发布状态及任何历史记录", () => {
  const store = OJModel.create(fixture());
  store.switchRole("teacher");
  const old = store.manage(1001);
  for (const number of [0, 2, 0.5, "1", null, NaN]) {
    assert.throws(() => store.publish(1001, number), /版本/);
    assert.throws(() => store.edit(1001, number, text), /版本/);
  }
  for (const bad of [{ title: " " }, { statement: "" }, { sha256: "123" },
    { timeLimitMs: -1 }, { memoryLimitMib: 0 }, { testCount: 0 }]) {
    assert.throws(() => store.replace(1001, { ...pkg, ...bad }));
    assert.throws(() => store.add({ ...pkg, ...bad }));
  }
  assert.throws(() => store.edit(1001, 1, { ...text, title: "" }), /标题/);
  assert.deepEqual(store.manage(1001), old);
  assert.equal(store.add(pkg), 1004);
});

test("外部修改快照不改变模型，列表按最近修改时间倒序", () => {
  const seed = fixture();
  const store = OJModel.create(seed);
  seed.accounts[0].role = "admin";
  seed.problems[1].versions[0].title = "被修改";
  store.user().role = "admin";
  store.problem(1001).title = "被修改";
  assert.equal(store.user().role, "student");
  assert.equal(store.problem(1001).title, pkg.title);
  store.switchRole("admin");
  store.accounts()[1].active = false;
  store.switchRole("teacher");
  store.manage(1001).versions[0].title = "被修改";
  store.mine()[0].versions.pop();
  assert.equal(store.manage(1001).versions[0].title, pkg.title);
  const id = store.add(pkg);
  store.publish(1003, 1);
  store.unpublish(1001);
  assert.deepEqual(store.mine().map(p => p.id), [1001, 1003, id]);
});
