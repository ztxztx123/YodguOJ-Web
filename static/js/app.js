// 控制器只管理当前视图和交互。真实接入时，将 store 调用替换为服务端授权后的结果。
(($, V) => {
  "use strict";
  const store = OJModel.create(OJSeed);
  const $main = $("#main");
  const $modal = $("#dialog");
  const dialog = bootstrap.Modal.getOrCreateInstance($modal[0]);
  const pageSize = 10;
  const defaults = () => ({q:"", level:"", tag:"", state:"", role:"", order:"asc", page:1});
  let filters = defaults();
  let currentId = null, version = null, noticeTimer;
  let lastPublished = null;
  let confirmAction = null, uploadSequence = 0;
  const role = () => store.user().role;
  // 先由模型选择当前身份能读取的数据，再在下方搜索、排序和分页。
  // 若直接用教师数组计算学生页的总数，未发布的版本即使没渲染也会影响统计。
  const rows = () => role()==="student" ? store.library() : role()==="teacher" ? store.mine() : store.accounts();

  function decorate(container) {
    $(container).find("[data-icon]").each(function() {
      $(this).html(V.icon(this.dataset.icon));
    });
  }
  function notify(text,error=false) {
    clearTimeout(noticeTimer);
    $("#notice").toggleClass("fail",error).html(V.icon(error?"circle-x":"circle-check")+V.esc(text)).show();
    noticeTimer = setTimeout(()=>$("#notice").hide(),3500);
  }
  function header() {
    const data = V.header(store.user());
    $("#roles").html(data.chooser);
    $("#nav-page").html(data.nav);
    $("#identity").html(data.identity);
  }
  function renderRows(data = rows()) {
    const f = filters;
    const q = f.q.trim().toLowerCase().replace(/^#(?=\d)/, "p");
    const filtered = data.filter(p => {
      if (role()==="admin") {
        return (!f.role || f.role===p.role) && (p.name+" "+p.username).toLowerCase().includes(q);
      }
      const title = role()==="teacher" ? p.versions.at(-1).title : p.title;
      return ("p"+p.id+" "+title).toLowerCase().includes(q)
        && (!f.tag || f.tag===p.tag) && (!f.level || f.level===p.level) && (!f.state || f.state===p.state);
    });
    if (role()==="student") {
      if (f.order==="desc") filtered.reverse();
      if (f.order==="level") {
        const weight = p=>p.level ? V.levels.indexOf(p.level) : V.levels.length;
        filtered.sort((a,b)=>weight(a)-weight(b));
      }
    }
    // 筛选条件和发布状态都可能让最后一页消失。先约束页码，再截取数据，
    // 使列表、分页器和题目数始终来自同一份筛选结果。
    const pages = Math.max(1, Math.ceil(filtered.length/pageSize));
    f.page = Math.min(pages,Math.max(f.page,1));
    const start = (f.page-1)*pageSize;
    const unit = role()==="admin" ? " 个账号" : " 道题目";
    $("#total-count").text("共 "+filtered.length+unit);
    $("#results").html(V.results(role(),filtered.slice(start,start+pageSize),f.page,pages,filtered.length,pageSize));
  }

  function focusMain() {
    $main[0].focus({preventScroll:true});
    window.scrollTo(0,0);
  }
  function home() {
    currentId = version = null;
    const data = rows();
    document.title = V.roles[role()][3]+" · YodguOJ";
    $main.html(V.list(role(),data,filters));
    renderRows(data);
    focusMain();
  }
  function openProblem(id,v) {
    let html, title;
    if (role()==="teacher") {
      const p = store.manage(id);
      v = v ?? p.versions.length;
      html = V.manage(p,v);
      title = p.versions[v-1].title;
    } else {
      const p = store.problem(id);
      html = V.detail(p);
      title = p.title;
    }
    currentId = id;
    version = v;
    document.title = title+" · YodguOJ";
    $main.html(html);
    focusMain();
  }

  // file:// 下不在 URL 记录题面或用户信息。返回键可退出详情，刷新后始终恢复学生题库。
  function navigate(id=null) {
    const state = {id, role:role()};
    if (id !== null && currentId === null) history.pushState(state,"");
    else history.replaceState(state,"");
    if (id === null) home();
    else openProblem(id);
  }
  window.addEventListener("popstate",event=>{
    dialog.hide();
    const page = event.state;
    if (page?.role===role() && page.id) {
      try { openProblem(page.id); return; } catch { /* 可能已经撤下 */ }
    }
    home();
  });

  function modal(title,body,button,action,options={}) {
    confirmAction = action;
    $("#dialog-title").text(title);
    $modal.find(".modal-dialog").toggleClass("modal-lg",!!options.large);
    $modal.find(".modal-body").html(body);
    $modal.find(".modal-footer").html(
      '<button class="btn-lite" data-bs-dismiss="modal">'+(button?"取消":"知道了")+'</button>'+
      (button?'<button class="primary '+(options.danger?"red":"")+'" id="confirm" '+
      (options.disabled?"disabled":"")+'>'+button+'</button>':""));
    decorate($modal);
    dialog.show();
  }
  $modal.on("hidden.bs.modal",()=>{
    // 关闭后立即废弃旧异步操作和文件引用，防止上次读取结果写入下一个弹窗。
    uploadSequence++;
    confirmAction = null;
    $modal.find(".modal-body,.modal-footer").empty();
  });
  $modal.on("click","#confirm",()=>{
    try {
      confirmAction?.();
      dialog.hide();
    } catch (error) {
      const $error=$modal.find(".form-error");
      if ($error.length) $error.text(error.message);
      else notify(error.message,true);
    }
  });

  function upload() {
    const replacing = currentId !== null;
    modal(replacing?"更换题包":"新建题目",$("#upload-template").html(),
      replacing?"保存新版本":"保存草稿",null,{disabled:true});
    $("#upload-tip").text(replacing
      ? "校验后另存为一个版本，当前发布状态不会改变。"
      : "在本机校验题包。保存后先预览题面，再手动发布。");
  }
  async function validate(file) {
    // 读取与解压是异步操作。用户连续换包时，较早的文件可能最后完成。
    // 新选择立即撤销旧保存动作，只有当前序号匹配的结果才能更新按钮或错误提示。
    const ticket = ++uploadSequence;
    confirmAction = null;
    $("#confirm").prop("disabled",true);
    const $note = $(".file-note").removeClass("success error").text("正在本地校验…");
    try {
      if (!file || !/\.zip$/i.test(file.name)) throw new Error("请选择一个 .zip 格式的题包。");
      const data = await OJPackage.read(file);
      if (ticket !== uploadSequence) return;
      $note.addClass("success").text("校验通过 · "+data.title+" · "+data.testCount+" 个测试点");
      // 仅此时允许保存。发布由管理页的独立操作完成，不在读取或保存时自动执行。
      confirmAction = () => {
        if (currentId === null) {
          const id = store.add(data);
          filters = defaults();
          navigate(id);
          notify("草稿已保存，学生暂时不可见");
        } else {
          openProblem(currentId,store.replace(currentId,data));
          notify("新版本已保存，发布状态未改变");
        }
      };
      $("#confirm").prop("disabled",false);
    } catch (e) {
      if (ticket === uploadSequence) {
        // 保留校验器的 JSON 字段路径，并向教师说明从 1 开始的测试点编号。
        const message = e.message.replace(/^tests\[(\d+)\]/, (field,i)=>"第 "+(Number(i)+1)+" 个测试点 "+field);
        $note.addClass("error").text(message);
      }
    }
  }
  $modal.on("change","#zip-input",function() {
    if (this.files[0]) validate(this.files[0]);
    this.value = "";
  });
  $modal.on("dragover dragleave drop",".dropzone",function(event) {
    event.preventDefault();
    $(this).toggleClass("dragging",event.type==="dragover");
    if (event.type==="drop") {
      const files = event.originalEvent.dataTransfer.files;
      validate(files.length===1 ? files[0] : null);
    }
  });

  function edit() {
    const base = store.manage(currentId).versions[version-1];
    modal("编辑题面",V.edit(base,version),"保存新版本",()=>{
      const v = store.edit(currentId,version,{
        title:$("#edit-title").val(), statement:$("#edit-statement").val()
      });
      openProblem(currentId,v);
      notify("已保存 V"+v+"，发布状态未改变");
    },{large:true});
  }
  function changeVisibility(publish) {
    const p = store.manage(currentId);
    // 发布针对当前预览版，撤下针对学生正在阅读的公开版。两者标题可能不同，
    // 确认弹窗必须显示实际受影响的版本，且在确认之前不改变任何发布状态。
    const title = V.esc(p.versions[(publish ? version : p.published)-1].title);
    const body = publish
      ? "发布《"+title+"》的 V"+version+" 后，学生题库将显示此版本。"
      : "撤下《"+title+"》后，学生将看不到这道题。全部版本都会保留，可再次发布。";
    modal(publish?"发布题目":"撤下题目","<p class='mb-0'>"+body+"</p>",publish?"确认发布":"确认撤下",()=>{
      if (publish) {
        store.publish(currentId,version);
        lastPublished = currentId;
      } else {
        store.unpublish(currentId);
        if (lastPublished === currentId) lastPublished = null;
      }
      openProblem(currentId,version);
      notify(publish?"V"+version+" 已发布，切换到学生可查看":"已从学生题库撤下");
    },{danger:!publish});
  }

  // 事件委托使分页和切换版本后的新内容继续生效，不重复绑定按钮事件。
  const actions = {
    home:()=>navigate(),
    guide:()=>modal("使用指南",$("#guide-template").html()),
    role:el=>{
      if (role()===el.dataset.role) return;
      store.switchRole(el.dataset.role);
      filters = defaults();
      // 刚发布的可能是旧题新版或撤下后重发的题，不能用题号猜发布时间。
      if (role()==="student" && lastPublished !== null) {
        const data = store.library();
        const index = data.findIndex(p=>p.id===lastPublished);
        if (index >= pageSize) {
          filters.order="desc";
          filters.page = 1+Math.floor((data.length-1-index)/pageSize);
        }
      }
      $("#notice").hide();
      header();
      navigate();
      if (role()==="student" && lastPublished !== null) {
        $main.find('tr[data-id="'+lastPublished+'"]').addClass("just-published");
      }
    },
    reset:()=>{ filters=defaults(); home(); },
    open:el=>navigate(Number(el.closest("tr").dataset.id)),
    page:el=>{
      filters.page=Number(el.dataset.page);
      renderRows();
      $(".listing")[0].scrollIntoView({block:"start"});
    },
    new:upload, replace:upload, edit,
    example:()=>validate(OJExample()),
    version:el=>openProblem(currentId,Number(el.dataset.v)),
    publish:()=>changeVisibility(true),
    withdraw:()=>changeVisibility(false)
  };
  $('a[href="#main"]').on("click",event=>{
    event.preventDefault();
    focusMain();
  });
  $(document).on("click","[data-act]",function() {
    try { actions[this.dataset.act](this); }
    catch (e) { notify(e.message,true); }
  });
  $main.on("click","tr[data-id]",function(event) {
    if (!event.target.closest("button")) navigate(Number(this.dataset.id));
  });
  $main.on("input","#query",function() {
    filters.q=this.value;
    filters.page=1;
    renderRows();
  }).on("change","select[data-filter]",function() {
    filters[this.dataset.filter]=this.value;
    filters.page=1;
    renderRows();
  });
  decorate(document.body);
  header();
  navigate();
})(jQuery, OJViews);
