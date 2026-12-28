// 双击 index.html 即可加载的内存模型。刷新即重置，不依赖模块加载器或本地服务。
// 角色检查用于演示页面行为。接入后端时，每次请求都必须在服务器重新鉴权。
(() => {
  "use strict";

  const demoIds = { student: "s1", teacher: "t1", admin: "a1" };
  const positive = n => Number.isSafeInteger(n) && n > 0;

  function readText(input) {
    const { title, statement } = input ?? {};
    if (typeof title !== "string" || !title.trim()) throw new Error("题目标题不能为空。");
    if (typeof statement !== "string" || !statement.trim()) throw new Error("题面不能为空。");
    // 题面可能使用缩进表示代码块，校验空白后保留原始 Markdown。
    return { title: title.trim(), statement };
  }

  // ZIP 解析器负责文件与测试点校验。本层只接收版本元数据，不保留原包或隐藏用例。
  function readPackage(input) {
    const text = readText(input);
    const { timeLimitMs, memoryLimitMib, sha256, testCount } = input;
    if (!positive(timeLimitMs) || !positive(memoryLimitMib)) {
      throw new Error("时间和内存限制必须是正整数。");
    }
    if (!positive(testCount)) throw new Error("题包中至少需要一个测试点。");
    if (typeof sha256 !== "string" || !/^[a-fA-F0-9]{64}$/.test(sha256)) {
      throw new Error("题包缺少有效的 SHA-256 摘要。");
    }
    return { ...text, timeLimitMs, memoryLimitMib, sha256: sha256.toLowerCase(), testCount };
  }

  function create(seed) {
    // 输入和读操作都按快照隔离，界面编辑表单时不会意外改动已发布的内容。
    const { accounts, problems } = structuredClone(seed);
    let nextId = 1001;
    let lastTime = 0;
    // versions 的末项决定教师默认预览的版本，published 保存学生能读到的版本号。
    // 例如教师已经保存 V2 但只发布过 V1 时，题目仍是 published，学生继续读 V1。
    // published 为空时还要区分从未发布的草稿与主动撤下的题目，方便教师筛选。
    for (const p of problems) {
      p.updatedAt = p.versions.at(-1).createdAt;
      p.state = p.published !== null ? "published" : p.state === "withdrawn" ? "withdrawn" : "draft";
      nextId = Math.max(nextId, p.id + 1);
      lastTime = Math.max(lastTime, Date.parse(p.updatedAt));
    }
    // 同一毫秒内也按操作先后排序，发布、撤下同样更新「我的题目」列表。
    function timestamp() {
      lastTime = Math.max(lastTime + 1, Date.now());
      return new Date(lastTime).toISOString();
    }

    let current;
    function switchRole(role) {
      // 只在启用的演示账号之间切换。先确认对应账号存在，失败时保留原身份。
      // 切换只更新当前操作者，师生共用同一份题库，才能在同一标签页核对发布结果。
      const account = accounts.find(a => a.id === demoIds[role] && a.role === role && a.active);
      if (!account) throw new Error("该演示账号不存在或已停用。");
      current = account;
      return structuredClone(current);
    }
    switchRole("student");

    function requireRole(role) {
      if (current.role !== role) throw new Error("当前身份无权进行此操作。");
    }

    // 管理已有题目时先检查教师身份，再用题号和教师账号一起查找。
    // 即使跳过列表直接传入其他教师的题号，也不能读取草稿或修改该题。
    // 内部写操作需要这个对象本身，对外的 manage() 只返回它的深拷贝。
    function owned(id) {
      requireRole("teacher");
      const p = problems.find(item => item.id === id && item.owner === current.id);
      if (!p) throw new Error("题目不存在或无权管理。");
      return p;
    }

    function versionOf(p, number) {
      // 界面从 V1 开始编号，数组下标从 0 开始。只在当前题目内解释版本号。
      if (!positive(number) || number > p.versions.length) throw new Error("所选版本不存在。");
      return p.versions[number - 1];
    }

    // 始终按发布指针取版本，并逐项选择公开字段。不要把教师对象整个传给学生页面。
    function publicProblem(p) {
      const { title, statement, timeLimitMs, memoryLimitMib, sha256 } = versionOf(p, p.published);
      // 只有内置演示版自带分类。上传版没有标签字段，切回旧版时再显示原分类。
      // 摘要仅在这里区分版本来源，绝不加入学生页的返回值。
      return {
        id: p.id, title, statement, timeLimitMs, memoryLimitMib,
        tag: sha256 ? "" : p.tag, level: sha256 ? "" : p.level, version: p.published
      };
    }

    function append(p, data) {
      const createdAt = timestamp();
      p.versions.push({ ...data, createdAt });
      p.updatedAt = createdAt;
      // 仅追加版本，不切换已发布版本，也不让草稿或已撤下的题目自动上线。
      return p.versions.length;
    }

    // freeze 只固定这组方法。账号、版本数组等可变数据留在闭包内，
    // 读取时深拷贝或逐项构造公开字段，避免表单取消后仍然改动题库。
    return Object.freeze({
      user: () => structuredClone(current),
      switchRole,
      accounts() {
        requireRole("admin");
        return structuredClone(accounts);
      },
      library() {
        requireRole("student");
        return problems.filter(p => p.state === "published")
          .sort((a, b) => a.id - b.id).map(publicProblem);
      },
      problem(id) {
        requireRole("student");
        const p = problems.find(item => item.id === id && item.state === "published");
        if (!p) throw new Error("该题目不存在或尚未发布。");
        return publicProblem(p);
      },
      mine() {
        requireRole("teacher");
        return structuredClone(problems.filter(p => p.owner === current.id)
          .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)));
      },
      manage(id) {
        return structuredClone(owned(id));
      },
      add(pkg) {
        requireRole("teacher");
        // 先验证再分配题号。归属取自当前教师，忽略输入中夹带的作者和发布状态。
        const data = readPackage(pkg);
        const p = {
          id: nextId++, owner: current.id, published: null, state: "draft",
          tag: "", level: "", versions: []
        };
        append(p, data);
        problems.push(p);
        return p.id;
      },
      replace(id, pkg) {
        const p = owned(id);
        return append(p, readPackage(pkg));
      },
      edit(id, baseVersion, input) {
        const p = owned(id);
        const base = versionOf(p, baseVersion);
        // 编辑历史版本时沿用该版题包。仅允许替换文字，忽略表单夹带的其他字段。
        return append(p, { ...base, ...readText(input) });
      },
      publish(id, version) {
        const p = owned(id);
        // 先验证再切换公开版本。重发旧版只移动指针，较新的草稿仍留在历史中。
        versionOf(p, version);
        p.published = version;
        p.state = "published";
        p.updatedAt = timestamp();
      },
      unpublish(id) {
        const p = owned(id);
        if (p.state !== "published") throw new Error("仅可撤下已发布的题目。");
        p.published = null;
        p.state = "withdrawn";
        p.updatedAt = timestamp();
      }
    });
  }

  globalThis.OJModel = Object.freeze({ create });
})();
