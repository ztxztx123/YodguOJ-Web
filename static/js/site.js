// 正式站只持有本次请求得到的显示数据。身份、归属、可见版本和保存结果都由 Flask 决定。
(($, V) => {
  "use strict";
  const role = document.body.dataset.accountRole;
  const endpoint = {teacher:"/teacher/problems", student:"/student/problems", admin:"/admin/users"}[role];
  const token = document.querySelector('meta[name="csrf-token"]').content;
  const main = $("#main"), modal = $("#dialog");
  const dialog = bootstrap.Modal.getOrCreateInstance(modal[0]);
  const defaults = () => ({q:"", level:"", tag:"", state:"", role:"", order:"asc", page:1});
  const pageSize = 10;
  let rows = [], filters = defaults(), problem = null, version = null;
  let requestId = 0, fileId = 0, save = null, saving = false, timer;

  function notice(text, failed=false) {
    clearTimeout(timer);
    $("#notice").toggleClass("fail", failed)
      .html(V.icon(failed ? "circle-x" : "circle-check") + V.esc(text)).show();
    timer = setTimeout(() => $("#notice").hide(), 3500);
  }

  async function request(url, body) {
    const form = body instanceof FormData;
    const options = {url, method:"GET", dataType:"json"};
    if (body !== undefined) {
      // 只向固定的同源路径发送会话绑定的 CSRF 令牌。浏览器为原始文件生成 multipart 边界。
      Object.assign(options, {method:"POST", headers:{"X-CSRF-Token":token},
        data:form ? body : JSON.stringify(body), processData:false,
        contentType:form ? false : "application/json"});
    }
    try {
      return await $.ajax(options);
    } catch (xhr) {
      if (xhr.status === 401) location.replace("/login");
      throw new Error(xhr.responseJSON?.error || "请求未完成，请检查网络并重试。");
    }
  }

  function decorate(element) {
    element.find("[data-icon]").each(function () { $(this).html(V.icon(this.dataset.icon)); });
  }

  function renderRows() {
    const f = filters;
    const q = f.q.trim().toLowerCase().replace(/^#(?=\d)/, "p");
    // 这里只对用户已获准查看的列表做检索。学生列表从不包含教师草稿或隐藏版本。
    const filtered = rows.filter(p => {
      if (role === "admin") {
        return (!f.role || f.role === p.role) && (p.name+" "+p.username).toLowerCase().includes(q);
      }
      const title = role === "teacher" ? p.versions.at(-1).title : p.title;
      return ("p"+p.id+" "+title).toLowerCase().includes(q)
        && (!f.state || f.state === p.state) && (!f.tag || f.tag === p.tag)
        && (!f.level || f.level === p.level);
    });
    if (role === "student" && f.order === "desc") filtered.reverse();
    if (role === "student" && f.order === "level") {
      const rank = p => p.level ? V.levels.indexOf(p.level) : V.levels.length;
      filtered.sort((a,b) => rank(a)-rank(b));
    }
    const pages = Math.max(1, Math.ceil(filtered.length/pageSize));
    f.page = Math.min(pages, Math.max(f.page, 1));
    const start = (f.page-1)*pageSize;
    $("#total-count").text("共 "+filtered.length+(role === "admin" ? " 个账号" : " 道题目"));
    $("#results").html(V.results(role, filtered.slice(start,start+pageSize), f.page, pages,
      filtered.length, pageSize, rows.length === 0));
  }

  function show(html, title) {
    main.html(html);
    document.title = title+" · YodguOJ";
    main[0].focus({preventScroll:true});
    window.scrollTo(0,0);
  }

  function detail(p, v) {
    problem = p;
    version = role === "teacher" ? (v ?? p.versions.length) : p.version;
    if (role === "teacher") show(V.manage(p, version), p.versions[version-1].title);
    else show(V.detail(p), p.title);
  }

  async function navigate(id=null, fromHistory=false) {
    // 连续点两题或浏览器返回时，延迟到达的响应不能覆盖用户刚打开的页面。
    const ticket = ++requestId;
    try {
      const data = await request(id === null ? endpoint : endpoint+"/"+id);
      if (ticket !== requestId) return;
      if (!fromHistory) {
        const method = id !== null && !problem ? "pushState" : "replaceState";
        history[method]({id, role}, "");
      }
      if (id !== null) return detail(data.problem);
      problem = version = null;
      rows = data.problems ?? data.users;
      show(V.list(role, rows, filters), V.roles[role][3]);
      // 标准题包没有知识点和难度字段。保持原有布局，但不提供没有数据的筛选项。
      if (role === "student") {
        for (const key of ["level","tag"]) {
          main.find('[data-filter="'+key+'"]').prop("disabled", !rows.some(p => p[key]));
        }
        main.find('option[value="level"]').prop("disabled", !rows.some(p => p.level));
      }
      renderRows();
    } catch (error) {
      if (ticket !== requestId) return;
      notice(error.message, true);
      if (id !== null) return navigate();
      show('<section class="panel empty">暂时无法读取数据，请刷新重试。</section>', "加载失败");
    }
  }

  function openModal(title, body, label, onSave, options={}) {
    save = onSave;
    $("#dialog-title").text(title);
    modal.find(".modal-dialog").toggleClass("modal-lg", Boolean(options.large));
    modal.find(".modal-body").html(body);
    if (!modal.find(".form-error").length) modal.find(".modal-body").append('<div class="form-error" role="alert"></div>');
    modal.find(".modal-footer").html(
      '<button class="btn-lite" data-bs-dismiss="modal">'+(label ? "取消" : "知道了")+'</button>'+
      (label ? '<button id="confirm" class="primary '+(options.danger ? "red" : "")+'">'+V.esc(label)+'</button>' : ""));
    $("#confirm").prop("disabled", !save);
    decorate(modal);
    dialog.show();
  }

  modal.on("hide.bs.modal", event => { if (saving) event.preventDefault(); });
  modal.on("hidden.bs.modal", () => {
    fileId++;
    save = null;
    modal.find(".modal-body,.modal-footer").empty();
  });
  modal.on("click","#confirm", async () => {
    if (!save || saving) return;
    saving = true;
    modal.find(".form-error").empty();
    modal.find("button,input,textarea").prop("disabled", true);
    try {
      await save();
      saving = false;
      dialog.hide();
    } catch (error) {
      modal.find(".form-error").text(error.message);
    } finally {
      saving = false;
      modal.find("button,input,textarea").prop("disabled", false);
    }
  });

  async function update(url, body, message, selectedVersion) {
    const {problem:p} = await request(url, body);
    ++requestId;
    if (!problem) {
      filters = defaults();
      history.pushState({id:p.id, role}, "");
    }
    detail(p, selectedVersion);
    notice(message);
  }

  function upload() {
    openModal(problem ? "更换题包" : "新建题目", $("#upload-template").html(),
      problem ? "保存新版本" : "保存草稿", null);
    $("#upload-tip").text(problem ? "保存为新版本，当前发布状态不会改变。" :
      "检查通过后可保存为草稿，预览确认后再发布。");
  }

  async function selectFile(file, example=false) {
    if (saving) return;
    const ticket = ++fileId;
    save = null;
    $("#confirm").prop("disabled", true);
    modal.find(".form-error").empty();
    const note = modal.find(".file-note").removeClass("success error").text("正在检查题包…");
    try {
      if (example) {
        const res = await fetch("/teacher/example.zip");
        if (res.status === 401) location.replace("/login");
        if (!res.ok) throw new Error("暂时无法读取示例题包。");
        file = new File([await res.blob()], "A+B.zip", {type:"application/zip"});
      }
      if (!file || !/\.zip$/i.test(file.name)) throw new Error("请选择一个 .zip 格式的题包。");
      // 浏览器预检只帮助教师提前发现错误。保存时始终上传原始文件给服务器独立复核，
      // 不信任客户端提供的标题、摘要、测试点或分值；非安全上下文缺少 WebCrypto 时也能上传。
      let hint = file.name+" · 保存时由服务器校验";
      if (globalThis.crypto?.subtle && typeof DecompressionStream === "function") {
        const pkg = await OJPackage.read(file);
        hint = "预检通过 · "+pkg.title+" · "+pkg.testCount+" 个测试点";
      }
      if (ticket !== fileId) return;
      note.addClass("success").text(hint);
      const id = problem?.id;
      save = () => {
        const data = new FormData();
        data.append("package", file);
        return update(id ? endpoint+"/"+id+"/versions" : endpoint, data,
          id ? "已保存新版本，发布状态未改变" : "草稿已保存，学生暂时不可见");
      };
      $("#confirm").prop("disabled", false);
    } catch (error) {
      if (ticket === fileId) note.addClass("error").text(error.message.replace(/^tests\[(\d+)\]/,
        (field, i) => "第 "+(Number(i)+1)+" 个测试点 "+field));
    }
  }

  modal.on("change","#zip-input",function () {
    if (this.files.length) selectFile(this.files[0]);
    this.value = "";
  });
  modal.on("dragover dragleave drop",".dropzone",function (event) {
    event.preventDefault();
    $(this).toggleClass("dragging", event.type === "dragover");
    if (event.type === "drop") {
      const files = event.originalEvent.dataTransfer.files;
      selectFile(files.length === 1 ? files[0] : null);
    }
  });

  function edit() {
    const v = version, url = endpoint+"/"+problem.id+"/versions";
    openModal("编辑题面", V.edit(problem.versions[v-1], v), "保存新版本", () => update(url, {
      title:$("#edit-title").val(), statement:$("#edit-statement").val(), baseVersion:v
    }, "已保存新版本，发布状态未改变"), {large:true});
  }

  function visibility(publish) {
    const v = version;
    // 可以在预览历史版本时撤下当前公开版本。将确认框里的版本号交给服务器核对。
    const target = publish ? v : problem.published;
    const title = V.esc(problem.versions[target-1].title);
    const text = (publish ? "确认发布" : "确认撤下")+"《"+title+"》的 V"+target+"？"+
      (publish ? "" : "全部版本都会保留。");
    const url = endpoint+"/"+problem.id+(publish ? "/publish" : "/unpublish");
    openModal(publish ? "发布题目" : "撤下题目", text, publish ? "确认发布" : "确认撤下",
      () => update(url, {version:target}, publish ? "V"+v+" 已发布" : "已从学生题库撤下", v),
      {danger:!publish});
  }

  const actions = {
    home:() => navigate(),
    guide:() => openModal("使用指南", $("#guide-template").html()),
    reset:() => { filters = defaults(); return navigate(); },
    open:el => navigate(Number(el.closest("tr").dataset.id)),
    page:el => {
      filters.page = Number(el.dataset.page);
      renderRows();
      main.find(".listing")[0].scrollIntoView({block:"start"});
    },
    logout:async () => { await request("/logout", {}); location.replace("/login"); }
  };
  if (role === "teacher") Object.assign(actions, {
    new:upload, replace:upload, edit, example:() => selectFile(null, true),
    version:el => detail(problem, Number(el.dataset.v)),
    publish:() => visibility(true), withdraw:() => visibility(false)
  });
  $(document).on("click","[data-act]",async function () {
    if (saving) return;
    try { await actions[this.dataset.act]?.(this); }
    catch (error) { notice(error.message, true); }
  });
  main.on("click","tr[data-id]",function (event) {
    if (!event.target.closest("button")) navigate(Number(this.dataset.id));
  }).on("input","#query",function () {
    filters.q = this.value;
    filters.page = 1;
    renderRows();
  }).on("change","select[data-filter]",function () {
    filters[this.dataset.filter] = this.value;
    filters.page = 1;
    renderRows();
  });
  window.addEventListener("popstate", event => {
    if (saving) return;
    dialog.hide();
    navigate(event.state?.role === role ? event.state.id ?? null : null, true);
  });
  // 后退缓存有可能跨过退出登录操作，恢复时让服务器重新确认当前会话。
  window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
  decorate($(document.body));
  navigate();
})(jQuery, OJViews);
