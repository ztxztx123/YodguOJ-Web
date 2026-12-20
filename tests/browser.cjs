/**
 * 可选的端到端回归。仅测试需要 Playwright 和本机 Edge，运行网站不需要。
 * 用 file:// 打开，整个场景在同一个标签页执行，防止误把刷新复原当成持久保存。
 */
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

async function scenario(browser, width, height) {
  const page = await browser.newPage({viewport:{width,height},offline:true});
  const errors = [];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("request",r=>{if (/^https?:/.test(r.url())) errors.push(r.url());});
  page.setDefaultTimeout(3500);
  const el = s=>page.locator(s);
  const click = s=>el(s).click();
  const action = name=>click('[data-act="'+name+'"]');
  const text = s=>el(s).innerText();
  const rows = ()=>el("tbody tr").count();
  const has = async (s,match)=>assert.match(await text(s),match);
  const fit = async ()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"页面溢出 "+width);
  const role = async name=>{
    await click("#switch");
    await click('[data-role="'+name+'"]');
    await el("#roles").waitFor({state:"hidden"});
    await fit();
  };
  const confirm = async ()=>{
    await click("#confirm");
    await el("#dialog").waitFor({state:"hidden"});
  };
  try {
    await page.goto(pathToFileURL(path.resolve(__dirname,"../index.html")).href);
    await fit();
    assert.equal(await rows(),10);
    await has(".statistics",/12 道题目/);
    await action("guide");
    await has(".modal-body",/刷新/);
    await page.keyboard.press("Escape");
    await el('[data-filter=level]').selectOption("进阶");
    assert.equal(await rows(),3);
    await el("#query").fill("没有的题");
    await has(".empty",/没有找到/);
    await action("reset");
    await click('[aria-label="下一页"]');
    assert.equal(await rows(),2);
    await click("tbody tr:first-child .row-title");
    await has(".statement",/输入样例/);
    await el('a[href="#main"]').evaluate(link=>link.click());
    await has(".statement",/输入样例/);
    await page.goBack();
    assert.equal(await rows(),2);
    await role("admin");
    assert.equal(await rows(),8);
    await el('[data-filter=role]').selectOption("teacher");
    assert.equal(await rows(),2);
    await el("#query").fill("陈");
    assert.equal(await rows(),1);
    await role("teacher");
    assert.equal(await rows(),8);
    await click('tr[data-id="1005"]');
    await has(".subhead",/此版本未公开/);
    await has(".side:first-child",/学生正在查看 V1/);
    await click(".brand");
    await action("new");
    await el("#zip-input").setInputFiles({
      name:"broken.zip",mimeType:"application/zip",buffer:Buffer.from("bad")
    });
    await el(".file-note.error").waitFor();
    assert.ok(await el("#confirm").isDisabled());
    await el("#zip-input").setInputFiles(path.join(__dirname,"../examples/A+B.zip"));
    await el(".file-note.success").waitFor();
    await has(".file-note",/5 个测试点/);
    await confirm();
    await has(".subhead",/草稿/);
    await has(".statement",/样例输入 2/);
    await fit();
    await role("student");
    await el("#query").fill("A+B");
    assert.equal(await rows(),0);
    await role("teacher");
    await click("tr[data-id='1015']");
    await action("publish");
    await confirm();
    await role("student");
    await click("tr[data-id='1015']");
    await has(".paper h1",/A\+B Problem/);
    assert.doesNotMatch(await text("#main"),/17 25|1\.out|tests\[|sha256|提交答案/);
    await role("teacher");
    await click('tr[data-id="1015"]');
    await action("edit");
    await el("#edit-title").fill("   ");
    await click("#confirm");
    await has(".form-error",/标题/);
    await el("#edit-title").fill("新题面 <u>测试</u>");
    await el("#edit-statement").fill("## 公开样例\n\n<script>alert(1)</script>\n\n![图](https://example.invalid/img.png)");
    await confirm();
    await has(".subhead",/V2/);
    await has(".side:first-child",/学生正在查看 V1/);
    assert.equal(await el(".paper script,.paper img,.paper u").count(),0);
    await role("student");
    await click('tr[data-id="1015"]');
    await has(".paper h1",/A\+B Problem/);
    await role("teacher");
    await click('tr[data-id="1015"]');
    await action("publish");
    await confirm();
    await action("replace");
    await el("#zip-input").setInputFiles({
      name:"invalid.zip",mimeType:"application/zip",buffer:Buffer.from("truncated")
    });
    await el(".file-note.error").waitFor();
    assert.ok(await el("#confirm").isDisabled());
    await page.keyboard.press("Escape");
    await el("#dialog").waitFor({state:"hidden"});
    await has(".side:first-child",/学生正在查看 V2/);
    assert.equal(await el(".version").count(),2);
    await action("replace");
    assert.equal(await text(".file-note"),"");
    await action("example");
    await el(".file-note.success").waitFor();
    await confirm();
    await has(".subhead",/V3/);
    await has(".side:first-child",/学生正在查看 V2/);
    await role("student");
    await click('tr[data-id="1015"]');
    await has(".paper h1",/新题面 <u>测试<\/u>/);
    await has(".statement",/<script>/);
    await role("teacher");
    await click('tr[data-id="1015"]');
    await click('[data-v="1"]');
    await action("publish");
    await confirm();
    await has(".side:first-child",/学生正在查看 V1/);
    await action("withdraw");
    await confirm();
    await has(".subhead",/已撤下/);
    await role("student");
    await el("#query").fill("1015");
    assert.equal(await rows(),0);
    await role("teacher");
    await click('tr[data-id="1015"]');
    await action("publish");
    await confirm();
    await role("student");
    assert.equal(await el('tr[data-id="1015"]').count(),1);
    await page.reload();
    await has(".statistics",/12 道题目/);
    assert.equal(await el('tr[data-id="1015"]').count(),0);
    await role("teacher");
    await click('tr[data-id="1013"]');
    await action("publish");
    await confirm();
    await role("student");
    assert.equal(await el('tr.just-published[data-id="1013"]').count(),1);
    assert.deepEqual(errors,[]);
    console.log(width+"×"+height+" 电脑端离线流程通过");
  } catch (e) {
    console.error(width, errors, (await text("body")).slice(0,330));
    throw e;
  } finally { await page.close(); }
}
(async()=>{
  const browser=await chromium.launch({channel:"msedge",headless:true});
  try {
    // 使用不同的窗口高度，短窗口同样要能操作弹窗底部的保存和发布按钮。
    for (const [w,h] of [[1280,720],[1440,900],[1920,1080]]) await scenario(browser,w,h);
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
