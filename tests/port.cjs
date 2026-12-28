/**
 * 界面移植追加回归。保留 browser.cjs 对上传、编辑、发布与撤下的完整检查。
 * 在已配置 Playwright 与 Edge 的环境中执行 node tests/port.cjs。
 */
"use strict";
const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const entry = pathToFileURL(resolve(__dirname, "../index.html")).href;
// 1024 是电脑窗口的布局下限，其余三组分别覆盖笔记本、设计基准和全高清显示器。
const viewports = [[1024,700], [1280,720], [1440,900], [1920,1080]];

async function verify(browser, width, height) {
  const page = await browser.newPage({
    offline: true,
    serviceWorkers: "block",
    viewport: { width, height }
  });
  page.setDefaultTimeout(4000);
  const failures = [];
  page.on("pageerror", error => failures.push(error.message));
  page.on("request", request => {
    if (/^(https?|wss?):/i.test(request.url())) failures.push("请求外部资源 " + request.url());
  });
  page.on("requestfailed", request => {
    if (request.url().startsWith("file:")) failures.push("本地资源未加载 " + request.url());
  });
  // CSP 拦截的 CDN 依赖可能不会触发网络事件，同时检查实际 DOM 声明和策略违规。
  await page.addInitScript(() => {
    window.__portBlocked = [];
    document.addEventListener("securitypolicyviolation", event => {
      if (/^(https?|wss?):/i.test(event.blockedURI)) window.__portBlocked.push(event.blockedURI);
    });
  });

  const el = selector => page.locator(selector);
  const rows = el(".records tbody tr");
  const item = id => el('tr[data-id="' + id + '"]');
  const ids = () => rows.evaluateAll(list => list.map(row => Number(row.dataset.id)));
  const filter = (field, value) => el('[data-filter="' + field + '"]').selectOption(value);
  // 同时验证表头与可见数据列，避免仅检查文本时漏掉错列、隐藏资源限制或版本互换。
  const columns = async expected => {
    assert.deepEqual(await el(".records thead th:visible").allInnerTexts(), expected);
    assert.equal(await rows.first().locator("td:visible").count(), expected.length);
  };
  const role = async name => {
    await el("#switch").click();
    await el('[data-role="' + name + '"]').click();
    await el("#roles").waitFor({ state: "hidden" });
  };

  async function checkView(label) {
    const where = width + "px " + label;
    const state = await page.evaluate(() => {
      const resources = document.querySelectorAll("script[src], link[href], img[src], iframe[src], source[src], video[src], audio[src]");
      const remote = Array.from(resources, node => node.src || node.href).filter(url => /^https?:/i.test(url));
      const controls = document.querySelectorAll("a,button,textarea,[role=button],input[type=submit]");
      const extra = Array.from(controls).filter(node => {
        const description = [node.textContent, node.getAttribute("aria-label"), node.getAttribute("title"), node.getAttribute("placeholder")].join(" ");
        return /提交代码|提交评测|提交答案|我的提交|评测记录|比赛|排名|排行榜|订阅赛程|写下你的解法/.test(description)
          || /#\/(submissions|contests|rank)\b/.test(node.getAttribute("href") || "")
          || ["submit", "code", "sub-contest"].includes(node.id);
      }).map(node => node.outerHTML.slice(0, 140));
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        remote: remote.concat(window.__portBlocked), extra
      };
    });
    assert.ok(state.overflow <= 0, where + " 整页横向溢出 " + state.overflow + "px");
    assert.deepEqual(state.remote, [], where + " 有外部依赖");
    assert.deepEqual(state.extra, [], where + " 有本轮范围外入口");
    assert.deepEqual(failures, [], where + " 资源或脚本错误");
  }

  try {
    await page.goto(entry);
    await checkView("学生题库");
    await columns(["题号","题目","难度","时间限制","内存限制"]);
    assert.match(await item(1005).locator("td").nth(3).innerText(), /^\d+ ms$/);
    assert.match(await item(1005).locator("td").nth(4).innerText(), /^\d+ MiB$/);
    assert.deepEqual(await ids(), [1001,1002,1003,1004,1005,1006,1007,1008,1009,1010]);
    await el('[aria-label="下一页"]').click();
    assert.deepEqual(await ids(), [1011,1012]);
    await checkView("学生第二页");
    await el('[aria-label="上一页"]').click();
    await filter("level", "基础");
    assert.deepEqual(await ids(), [1005,1006,1007,1008,1009]);
    await filter("tag", "数组");
    assert.deepEqual(await ids(), [1005,1008]);
    await filter("level", "进阶");
    assert.equal(await rows.count(), 0);
    assert.ok(await el(".empty").isVisible());
    await checkView("组合筛选空状态");
    await el('[data-act="reset"]').click();
    assert.equal(await rows.count(), 10);
    await item(1005).locator(".row-title").click();
    assert.equal((await el(".paper h1").innerText()).trim(), "最大值的位置");
    await checkView("学生公开版");

    await role("teacher");
    assert.equal(await rows.count(), 8);
    assert.equal(await item(1007).count(), 0, "不应出现其他教师的题目");
    await columns(["题号","标题","发布版本","最新版本","更新时间","状态"]);
    const cells = await item(1005).locator("td:visible").allInnerTexts();
    assert.equal(cells[2],"V1", "学生目前可见的版本");
    assert.equal(cells[3],"V2", "教师最近保存的版本");
    assert.match(cells[4],/\d{4}-\d{2}-\d{2}/);
    assert.equal(cells[5],"已发布");
    await checkView("教师版本列表");
    await item(1005).locator(".row-title").click();
    assert.equal((await el(".paper h1").innerText()).trim(), "最大值与首次出现的位置");
    assert.match(await el(".subhead").innerText(), /此版本未公开/);
    await checkView("教师预览 V2");
    assert.ok(await el(".management").evaluate(node => {
      const paper = node.querySelector(".paper").getBoundingClientRect();
      const actions = node.querySelector(".side-stack").getBoundingClientRect();
      return paper.width > 0 && actions.width > 0 && paper.right <= actions.left;
    }), "教师预览的题面与右侧操作列应并排显示");
    await el('[data-act="version"][data-v="1"]').click();
    assert.equal((await el(".paper h1").innerText()).trim(), "最大值的位置");
    await checkView("教师预览 V1");

    // 同一题在两个版本之间切换，不能把种子题标签错误地贴到新题包。
    const act = name=>el('[data-act="'+name+'"]').click();
    const confirm = async ()=>{
      await el("#confirm").click();
      await el("#dialog").waitFor({state:"hidden"});
    };
    await act("replace");
    assert.ok(await el("#confirm").isDisabled());
    await act("example");
    await el(".file-note.success").waitFor();
    await confirm();
    assert.equal(await el(".samples").count(),2);
    await act("publish");
    await confirm();
    await role("student");
    assert.match(await item(1005).innerText(),/A\+B Problem/);
    assert.doesNotMatch(await item(1005).innerText(),/数组|基础/);
    await el("#query").fill("#1005");
    assert.deepEqual(await ids(),[1005]);
    await role("teacher");
    await item(1005).locator(".row-title").click();
    await el('[data-act="version"][data-v="1"]').click();
    await act("publish");
    await confirm();
    await role("student");
    assert.match(await item(1005).innerText(),/数组/);
    assert.match(await item(1005).innerText(),/基础/);
    await role("teacher");
    await item(1005).locator(".row-title").click();
    await act("edit");
    await el("#edit-title").fill("示例题");
    await el("#edit-statement").fill("    # 示例题\n\n正文");
    await confirm();
    assert.equal((await el(".statement pre").innerText()).trim(),"# 示例题");
    await checkView("Markdown 预览");

    await role("admin");
    assert.equal(await rows.count(), 8);
    await columns(["姓名","账号","身份","状态"]);
    await checkView("管理员账号列表");
    await filter("role", "teacher");
    assert.equal(await rows.count(), 2);
    const teachers = await el(".records").innerText();
    assert.match(teachers, /陈老师/);
    assert.match(teachers, /徐老师/);
    await el("#query").fill("T1002");
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().innerText(), /徐老师/);
    await filter("role", "student");
    assert.ok(await el(".empty").isVisible());
    await checkView("管理员筛选空状态");
    await el("#query").fill("");
    assert.equal(await rows.count(), 5);
    assert.match(await el(".records").innerText(), /已停用/);
    await checkView("学生账号状态");
    console.log(width + "×" + height + " 电脑端布局与交互回归通过");
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    for (const [width,height] of viewports) await verify(browser, width, height);
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
