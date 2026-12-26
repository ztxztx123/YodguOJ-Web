// 由 web_smoke.py 创建独立网站和三个临时账号，不能对现有实例写入数据。
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const path = require("node:path");
const host = process.argv[2];
const password = process.env.YODGU_TEST_PASSWORD;
const output = process.env.YODGU_TEST_SCREENSHOTS;
assert.match(host, /^http:\/\/127\.0\.0\.1:\d+$/);
assert(password);
const errors = [];
const act = (page, name) => page.click('[data-act="'+name+'"]');

async function capture(page, name) {
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name);
  if (output) await page.screenshot({path:path.join(output,name+".png"),fullPage:true});
}
async function login(browser, role) {
  const page = await browser.newPage({viewport:{width:1366,height:860},locale:"zh-CN"});
  page.setDefaultTimeout(6500);
  page.on("pageerror", err => errors.push(err.message));
  page.on("console", message => { if (message.type()==="error") errors.push(message.text()); });
  page.on("request", req => { if (new URL(req.url()).origin!==host) errors.push(req.url()); });
  await page.goto(host+"/");
  assert.equal(page.url(),host+"/login");
  if (role==="teacher") await capture(page,"login");
  await page.fill("#username",role);
  await page.fill("#password",password);
  await page.click("#login-form button");
  await page.waitForSelector('body[data-account-role="'+role+'"] #results > *');
  assert.equal(await page.locator('[data-act=role]').count(),0);
  return page;
}
async function refresh(page) {
  await page.reload();
  await page.waitForSelector("#results > *");
}
async function save(page, destination) {
  await page.click("#confirm");
  await page.waitForSelector("#dialog",{state:"hidden"});
  await page.waitForSelector(destination);
}

async function run(browser) {
  const [teacher, student, admin] = await Promise.all(
    ["teacher","student","admin"].map(role=>login(browser,role))
  );
  const users = admin.locator("tbody tr");
  assert.equal(await users.count(),3);
  assert.equal(await admin.locator("tbody button").count(),0);
  await capture(admin,"admin");
  await admin.selectOption("[data-filter=role]","student");
  assert.equal(await users.count(),1);
  assert.match(await users.innerText(),/林晓/);
  await admin.fill("#query","teacher");
  await admin.waitForSelector("#results .empty");
  assert.equal((await admin.request.get(host+"/teacher/problems")).status(),403);
  for (const url of ["/teacher/example.zip","/admin/users"]) {
    assert.equal((await student.request.get(host+url)).status(),403);
  }
  for (const url of ["/index.html","/examples/A+B.zip","/static/js/example.js","/static/js/seed.js",
    "/static/js/model.js","/static/js/app.js","/instance/website.sqlite3"]) {
    assert.equal((await student.request.get(host+url)).status(),404,url);
  }
  console.log("PASS login, role isolation, read-only filters, private files");

  await act(teacher,"new");
  await teacher.setInputFiles("#zip-input",{name:"bad.zip",mimeType:"application/zip",buffer:Buffer.from("bad")});
  await teacher.waitForSelector(".file-note.error");
  assert(await teacher.isDisabled("#confirm"));
  await teacher.setInputFiles("#zip-input","examples/A+B.zip");
  await teacher.waitForSelector(".file-note.success");
  await save(teacher,'.selected[data-v="1"]');
  const original = await teacher.innerText(".paper h1");
  assert.match(original,/A\s*\+\s*B/);
  await refresh(student);
  await student.waitForSelector("#results .empty");
  assert.match(await student.innerText("#results .empty"),/暂时没有已发布的题目/);
  await act(teacher,"publish");
  await save(teacher,"[data-act=withdraw]");
  await refresh(student);
  assert.equal(await student.innerText(".row-title"),original);
  const id = await student.getAttribute("tr[data-id]","data-id");
  await capture(student,"student-list");
  await act(student,"open");
  await student.waitForSelector(".paper .samples");
  assert.equal(await student.innerText(".paper h1"),original);
  assert.equal(await student.locator("#zip-input,textarea,[data-act=edit]").count(),0);
  await capture(student,"student");
  console.log("PASS ZIP rejection, upload, draft, publish, student statement and samples");

  await act(teacher,"edit");
  await teacher.fill("#edit-title","两数之和");
  await teacher.fill("#edit-statement","## 题目描述\n\n新版题面 **相加**\n\n<em>保留原文</em>");
  await save(teacher,'.selected[data-v="2"]');
  assert.equal(await teacher.innerText(".statement strong"),"相加");
  assert.equal(await teacher.locator(".statement em").count(),0);
  await refresh(student);
  assert.equal(await student.innerText(".row-title"),original);
  await act(teacher,"publish");
  await save(teacher,'.publish p:has-text("V2")');
  await refresh(student);
  assert.equal(await student.innerText(".row-title"),"两数之和");
  await act(teacher,"replace");
  await act(teacher,"example");
  await teacher.waitForSelector(".file-note.success");
  await save(teacher,'.selected[data-v="3"]');
  assert.match(await teacher.innerText(".publish p"),/V2/);
  await refresh(teacher);
  await act(teacher,"open");
  await teacher.waitForSelector('.selected[data-v="3"]');
  await capture(teacher,"teacher");
  await act(teacher,"withdraw");
  assert.match(await teacher.innerText("#dialog .modal-body"),/两数之和.*V2/);
  await save(teacher,'.publish p:has-text("不可见")');
  await refresh(student);
  await student.waitForSelector("#results .empty");
  assert.equal((await student.request.get(host+"/student/problems/"+id)).status(),404);
  await teacher.click('.version[data-v="1"]');
  await act(teacher,"publish");
  await save(teacher,'.publish p:has-text("V1")');
  await refresh(student);
  assert.equal(await student.innerText(".row-title"),original);
  console.log("PASS edit, escaping, replace via example, withdraw and republish V1");

  for (const page of [teacher,student,admin]) {
    await act(page,"logout");
    await page.waitForURL(host+"/login");
    assert.equal((await page.request.get(host+"/student/problems")).status(),401);
  }
  assert.deepEqual(errors,[]);
  console.log("PASS logout, no external requests or page errors");
}

(async () => {
  const browser = await chromium.launch({channel:"msedge",headless:true});
  try { await run(browser); }
  finally { await browser.close(); }
})().catch(error => { console.error(error,errors); process.exitCode=1; });
