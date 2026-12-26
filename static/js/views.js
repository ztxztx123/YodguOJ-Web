// 视图层仅生成 HTML。题包中的内容来自用户，所有普通插值必须先经过 esc。
(() => {
  "use strict";
  const roles = {
    student: ["学生", "题库", "book-open", "算法题库"],
    teacher: ["教师", "我的题目", "book-marked", "我的题目"],
    admin: ["管理员", "账号列表", "users", "账号列表"]
  };
  const labels = {draft: "草稿", published: "已发布", withdrawn: "已撤下"};
  const levels = ["入门", "基础", "进阶"];
  const esc = value => String(value).replace(/[&<>"']/g, ch =>
    ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[ch]);
  const icon = (name, size=18) => '<svg class="i" aria-hidden="true" width="'+size+'" height="'+size+
    '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">'+OJIcons[name]+'</svg>';
  const date = value => new Intl.DateTimeFormat("sv-SE", {
    year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false
  }).format(new Date(value));
  const badgeStyle = {published:"st-ok",draft:"st-tle",withdrawn:"st-off"};
  const stateBadge = state => `<span class="st ${badgeStyle[state]}">${labels[state]}</span>`;
  const graphic = (name,cls="") => `<svg class="${cls}" aria-hidden="true"><use href="#${name}"/></svg>`;
  const levelBadge = level => level
    ? `<span class="diff ${["d-intro","d-easy","d-mid"][levels.indexOf(level)]}">${esc(level)}</span>` : "—";
  const tag = t => t ? `<span class="tags"><em>${esc(t)}</em></span>` : "";

  // 题包只提供 Markdown。禁止直接注入 HTML，图片、链接也不会请求外部资源。
  const md = markdownit({html:false,linkify:false,typographer:false}).disable(["image","link","autolink"]);
  function statement(text,title) {
    const env = {};
    const tokens = md.parse(text,env);
    // 只消除解析器确认的同名一级标题，保留开头缩进代码块中的 # 字符。
    if (tokens[0]?.type==="heading_open" && tokens[0].tag==="h1" && tokens[1]?.content.trim()===title) {
      tokens.splice(0,3);
    }
    // 只有相邻的“二级标题、代码块、二级标题、代码块”且标题分别指向输入、输出时才并排。
    // 直接移动原节点以保留空格和换行。普通示例、说明和未配对的代码块保持原顺序，
    // 排版不改变存储的 Markdown，也不会从隐藏评测数据中补充样例。
    const fragment = document.createElement("article");
    fragment.className = "statement";
    fragment.innerHTML = md.renderer.render(tokens,md.options,env);
    for (const heading of Array.from(fragment.children)) {
      if (heading.tagName!=="H2") continue;
      const input = heading.nextElementSibling;
      const outputTitle = input?.nextElementSibling;
      const output = outputTitle?.nextElementSibling;
      if (input?.tagName!=="PRE" || outputTitle?.tagName!=="H2" || output?.tagName!=="PRE") continue;
      if (!/^(输入样例|样例输入)/.test(heading.textContent) || !/^(输出样例|样例输出)/.test(outputTitle.textContent)) continue;
      const samples=document.createElement("div");
      samples.className="samples";
      heading.before(samples);
      for (const [label,content] of [[heading,input],[outputTitle,output]]) {
        const cell=document.createElement("section");
        cell.className="sample";
        cell.append(label,content);
        samples.append(cell);
      }
    }
    return fragment.outerHTML;
  }

  function header(user) {
    const [name,page] = roles[user.role];
    const cat=user.role==="teacher" ? "cat-golden" : "cat-ragdoll";
    const chooser=Object.entries(roles).map(([key,[label,area]])=>
      `<button data-act="role" data-role="${key}" class="dropdown-item ${key===user.role?"active":""}">
        ${label}<small>${area}</small>
      </button>`).join("");
    const identity=`<span class="avatar">${graphic(cat)}</span>
      <span class="who"><b>${esc(user.name)}</b><small>${name}</small></span>`;
    return {nav:page,identity,chooser};
  }

  function heading(role,rows) {
    if (role==="teacher") return `<div class="page-head">
      <div><h1>我的题目</h1><p>草稿只有自己可见，手动发布后才会进入学生题库。</p></div>
      <button class="btn-line new" data-act="new">${graphic("i-plus")}新建题目</button>
    </div>`;
    if (role==="admin") return `<div class="page-head"><div>
      <h1>账号列表</h1><p>按姓名、账号或身份查看账号及启停状态。</p>
    </div></div>`;
    // 从学生可见记录计算统计值，避免显示设计稿中的虚拟提交量或通过率。
    const count = key=>new Set(rows.map(p=>p[key]).filter(Boolean)).size;
    return `<section class="hero">
      <div>
        <span class="eyebrow">YodguOJ · 算法题库</span>
        <h1>今天，也来 AC 一道题吧</h1>
        <p class="lead">干净的题面、安静的列表，还有小 O 和小 J 在角落里陪你写代码。</p>
        <div class="stats">
          <div><b>${rows.length}</b><span>道题目</span></div>
          <div><b>${count("tag")}</b><span>个知识点</span></div>
          <div><b>${count("level")}</b><span>个难度等级</span></div>
        </div>
      </div>
    <div class="hero-art" aria-hidden="true">
      <span class="blob"></span>
      <svg class="m r" viewBox="0 0 200 200"><use href="#cat-ragdoll"/></svg>
      <svg class="m g" viewBox="0 0 200 200"><use href="#cat-golden"/></svg>
      <span class="nm nr">小 O</span>
      <span class="nm ng">小 J</span>
      <span class="ac">AC</span>
    </div>
    </section>`;
  }

  function select(key,label,options,value) {
    const items=options.map(([v,t])=>
      `<option value="${esc(v)}"${value===v?" selected":""}>${esc(t)}</option>`).join("");
    return `<span class="sel ${key}"><select data-filter="${key}" aria-label="${label}">${items}</select></span>`;
  }
  function list(role,rows,filters) {
    let controls;
    if (role==="student") {
      const tags=[...new Set(rows.map(p=>p.tag).filter(Boolean))];
      controls=select("tag","知识点",[["","全部标签"],...tags.map(t=>[t,t])],filters.tag)
        +select("level","难度",[["","全部难度"],...levels.map(l=>[l,l])],filters.level)
        +select("order","排序方式",[["asc","题号升序"],["desc","题号降序"],["level","难度升序"]],filters.order);
    } else if (role==="teacher") {
      controls=select("state","发布状态",[["","全部状态"],...Object.entries(labels)],filters.state);
    } else {
      controls=select("role","账号身份",[["","全部身份"],...Object.entries(roles).map(([key,[name]])=>[key,name])],filters.role);
    }
    const search=role==="admin" ? "搜索姓名或账号" : "搜索题号或标题";
    return heading(role,rows)+`<section class="panel listing">
      <div class="panel-head">
        <div class="filters">
          <label class="search">${graphic("i-search")}
            <input type="search" id="query" placeholder="${search}" aria-label="${search}" value="${esc(filters.q)}">
          </label>
          ${controls}
        </div>
        <span id="total-count" class="count statistics" role="status"></span>
      </div>
      <div id="results"></div>
    </section>`;
  }

  const headings={
    student:["题号","题目","难度","时间限制","内存限制"],
    teacher:["题号","标题","发布版本","最新版本","更新时间","状态"],
    admin:["姓名","账号","身份","状态"]
  };
  function row(role,p) {
    if (role==="admin") return `<tr>
      <td><span class="tlink">${esc(p.name)}</span></td><td class="mono">${esc(p.username)}</td>
      <td><span class="role-chip">${roles[p.role][0]}</span></td>
      <td><span class="st ${p.active?"st-ok":"st-off"}">${p.active?"已启用":"已停用"}</span></td>
    </tr>`;
    // 教师列表显示最近一次编辑的标题，单独两列标明“发布版本”和“最新版本”。
    // 学生拿到的是模型生成的公开快照，标题、资源限制和标签均随已发布版本变化。
    const title=role==="teacher"?p.versions.at(-1).title:p.title;
    let fields;
    if (role==="teacher") {
      const current=p.published ? "V"+p.published : "—";
      const latest="V"+p.versions.length;
      fields=`<td>${current}</td><td>${latest}</td><td class="mono">${date(p.updatedAt)}</td>
        <td>${stateBadge(p.state)}</td>`;
    } else {
      fields=`<td>${levelBadge(p.level)}</td><td class="num">${p.timeLimitMs} ms</td>
        <td class="num">${p.memoryLimitMib} MiB</td>`;
    }
    return `<tr class="clickable" data-id="${p.id}">
      <td><span class="pno">${p.id}</span></td>
      <td><button class="row-title tlink" data-act="open">${esc(title)}</button>${role==="student"?tag(p.tag):""}</td>
      ${fields}
    </tr>`;
  }
  function results(role,rows,page,totalPages,count,pageSize,emptyLibrary=false) {
    if (emptyLibrary && role!=="admin") return `<div class="empty">${graphic("cat-sleep")}
      <div>${role==="teacher"?"还没有题目。点击「新建题目」上传第一份题包。":"暂时没有已发布的题目。"}</div>
    </div>`;
    if (!rows.length) return `<div class="empty">${graphic("cat-sleep")}
      <div>没有找到匹配的${role==="admin"?"账号":"题目"}，换个关键词试试？</div>
      <button class="btn-line" data-act="reset">清空筛选</button>
    </div>`;
    const step=(n,label)=>`<button data-act="page" data-page="${n}" aria-label="${label}"${n<1||n>totalPages?" disabled":""}>${label}</button>`;
    const unit=role==="admin"?"个账号":"题";
    return `<table class="records list ${role}">
      <thead><tr>${headings[role].map(h=>`<th scope="col">${h}</th>`).join("")}</tr></thead>
      <tbody>${rows.map(item=>row(role,item)).join("")}</tbody>
    </table>
    <div class="pager">
      <span>第 ${page} / ${totalPages} 页 · ${totalPages>1?"每页 "+pageSize:"共 "+count} ${unit}</span>
      <span class="btns">${step(page-1,"上一页")}${step(page+1,"下一页")}</span>
    </div>`;
  }

  const back = (label,id) => `<div class="crumb"><button class="back" data-act="home" aria-label="返回${label}">${label}</button>
    <span>/</span><span>#${id}</span></div>`;
  function paper(data,id) {
    return `<article class="panel stmt paper">
      <header class="stmt-head">
        <div class="problem-title"><span class="no">#${id}</span><h1>${esc(data.title)}</h1></div>
        <div class="meta-row">
          ${data.level?levelBadge(data.level):""}
          <span>时间限制 ${data.timeLimitMs} ms</span><span class="sep">·</span>
          <span>内存限制 ${data.memoryLimitMib} MiB</span>
        </div>
      </header>
      ${statement(data.statement,data.title)}
    </article>`;
  }
  function detail(p) {
    // 详情只接收 publicProblem 的白名单数据，侧栏不引入提交、题包或判题接口。
    return back("题库",p.id)+`<div class="detail">
      ${paper(p,p.id)}
      <aside class="side-stack">
        <section class="panel side-card"><h3>题目信息</h3>
          <dl class="kv">
            <div><dt>题号</dt><dd>#${p.id}</dd></div>
            <div><dt>知识点</dt><dd>${tag(p.tag)||"—"}</dd></div>
            <div><dt>难度</dt><dd>${levelBadge(p.level)}</dd></div>
            <div><dt>当前版本</dt><dd>V${p.version}</dd></div>
          </dl>
        </section>
        <section class="panel side-card cat-card">
          ${graphic("cat-golden")}
          <p><b>小 J 说</b>先读清输入和输出，再试着用样例检验自己的思路吧。</p>
        </section>
      </aside>
    </div>`;
  }
  function manage(p,v) {
    const data=p.versions[v-1];
    const versions=p.versions.map((entry,i)=>{
      const selected = v===i+1, live = p.published===i+1;
      return `<button class="version ${selected?"selected":""}" data-act="version" data-v="${i+1}" aria-pressed="${selected}">
        <strong>V${i+1}</strong>${live?stateBadge("published"):""}${p.versions.length===i+1?"<small>最新</small>":""}
        <time>${date(entry.createdAt)}</time>
      </button>`;
    }).reverse().join("");
    const current=p.published && v!==p.published
      ? '<span class="st st-tle">此版本未公开</span>' : stateBadge(p.state);
    return back("我的题目",p.id)+`<div class="detail management">
      <div class="preview">
        <div class="subhead"><h2>题面预览 · V${v}</h2>${current}</div>
        ${paper(data,p.id)}
      </div>
      <aside class="side-stack">
        <section class="panel side side-card publish">
          <h3>发布管理</h3><p class="muted">${p.published?"学生正在查看 V"+p.published:"学生暂时不可见"}</p>
          ${v!==p.published?`<button data-act="publish" class="btn-cy">${icon("send",16)}发布此版本</button>`:""}
          <button data-act="edit" class="btn-line">${icon("pencil-line",16)}编辑题面</button>
          <button data-act="replace" class="btn-line">${icon("file-up",16)}更换题包</button>
          ${p.published?'<button class="danger" data-act="withdraw">撤下题目</button>':""}
        </section>
        <section class="panel side side-card history">
          <h3>${icon("history",16)}版本记录</h3><div class="versions">${versions}</div>
        </section>
      </aside>
    </div>`;
  }
  function edit(data,v) {
    const titleHint=data.statement.startsWith("# "+data.title+"\n") || data.statement.startsWith("# "+data.title+"\r\n")
      ? '<small class="muted">题面首行也写了题名，改名时请一并检查。</small>' : "";
    return `<p class="muted">基于 V${v} 另存为新版本，保留原有测试数据和资源限制。</p>
      <label class="field">题目名称<input id="edit-title" class="form-control" value="${esc(data.title)}" required></label>
      ${titleHint}
      <label class="field">题面（Markdown）<textarea id="edit-statement" rows="11" class="form-control" required>${esc(data.statement)}</textarea></label>
      <p class="form-error" role="alert"></p>`;
  }
  globalThis.OJViews = {icon,esc,header,list,results,manage,edit,roles,levels,detail};
})();
