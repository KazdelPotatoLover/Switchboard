import {
  boardModels,
  modelColor,
  buildCollaborationGraph,
  computeCollisions,
  extractModulePrefix,
  fitGraph,
  isNegativeFinding,
  layoutCollaborationGraph,
  modelLabel,
  orchestrationNotice,
  replyChoices,
} from "/graph.js";
import { hitTestNode, initAppearance, renderCanvasFrame } from "/canvas-renderer.js";
import { createFolderPicker } from "/folders.js";

const $ = (id) => document.getElementById(id);

function newRequestId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const escape = (value) => {
  const el = document.createElement("span");
  el.textContent = String(value ?? "");
  return el.innerHTML.replaceAll('"', "&quot;").replaceAll("'", "&#39;");
};

const statusLabels = {
  backlog: "待办",
  ready: "就绪",
  paused: "已暂停",
  cancelled: "已取消",
  archived: "已归档",
  probable: "准备中",
  planning: "规划中",
  plan_review: "方案审查",
  testing: "本地测试",
  code_review: "代码审计",
  waiting_input: "等待输入",
  recovery_required: "待恢复",
  reconnecting: "重连中",
  queued: "排队中",
  finalizing: "交付核对",
  cancelling: "取消中",
  implementing: "进行中",
  verifying: "验证中",
  completed: "已报告完成",
  abandoned: "已放弃",
  blocked: "等待中",
  waiting: "协商中",
  coordinating: "协商中",
  negotiating: "协商中",
  agent_resolved: "Agent 已达成一致",
  deferred: "待隔离处理",
  needs_input: "需澄清边界",
  human_resolved: "历史人工结果",
  reported_completed: "已报告完成",
  planned: "待开始",
  active: "进行中",
  rejected: "已否定",
  failed: "已失败",
  retracted: "已撤回",
  superseded: "已被替代",
  uncoordinated: "尚未协调",
  waiting_reply: "等待回应",
  coordinated: "已分工",
  reused: "已复用",
  hub: "热点文件",
};

const eventLabels = {
  "project.created": "创建了项目",
  "project.updated": "更新了项目设置",
  "goal.created": "登记了需求目标",
  "goal.updated": "更新了需求意图",
  "task.updated": "更新了任务范围",
  "claim.created": "认领了执行责任",
  "claim.renewed": "续期了执行责任",
  "claim.released": "释放了执行责任",
  "claim.expired": "执行租约已过期",
  "change.model_updated": "更新了工作模型",
  "change.created": "开始了工作",
  "change.joined": "加入了工作",
  "change.updated": "更新了进展",
  "findings.published": "记录了共享知识/反馈",
  "feedback.used": "记录了反馈采用结果",
  "relation.recorded": "记录了工作关系",
  "decision.created": "提出了工程协商",
  "decision.attached": "关联了共同协商",
  "decision.resolved": "记录了协商结果",
  "decision.reviewed": "提交了协商答复",
  "decision.deferred": "记录了隔离建议",
  "runtime.opened": "接入了执行会话",
  "runtime.recovered": "恢复了执行会话",
  "runtime.closed": "关闭了执行会话",
  "runtime.unresponsive": "心跳中断",
  "workflow.run_registered": "启动了多模型协同运行",
  "workflow.run_updated": "推进了协同运行阶段",
  "workflow.run_completed": "完成了多模型协同运行",
};

const orchStateLabels = {
  queued: "排队中",
  planning: "需求规划",
  plan_review: "方案审查",
  implementing: "代码实现",
  integrating: "分支集成",
  testing: "本地测试",
  code_review: "独立审计",
  repairing: "问题返修",
  finalizing: "校验收尾",
  completed: "已完成交付",
  waiting_input: "等待人工处理",
  paused: "已暂停",
  cancelling: "正在取消",
  cancelled: "已取消",
  failed: "执行失败",
  recovery_required: "需恢复核对",
};

const orchTemplateLabels = {
  standard: "标准串行协同",
  quick_fix: "快速修复",
  audit_only: "仅只读审计",
  parallel_split: "多模型并行",
};

const findingLabels = {
  observation: "观察",
  hypothesis: "假设",
  root_cause: "根因",
  constraint: "约束",
  test_result: "验证结果",
  failed_attempt: "失败尝试",
  patch_summary: "修改摘要",
  user_feedback: "用户反馈",
};

const basisLabels = {
  user_feedback: "据称来源：用户反馈（Agent 上报）",
  test_failure: "据称来源：测试失败（Agent 上报）",
  agent_hypothesis: "据称来源：Agent 假设（待核实）",
};

const relationLabels = {
  same_work: "重复/同一工作",
  related_but_distinct: "相关但不同",
  not_related: "无关",
  intentional_parallel: "有意并行",
  depends_on: "依赖前置",
  collaborates: "协作分工",
  reuses: "复用结果",
};

const relationStatusLabels = {
  confirmed: "双方已确认",
  proposed: "待对方确认",
  declared: "单方声明",
};

const outcomeLabels = {
  adopted: "已采用",
  not_applicable: "条件不适用",
  retest: "待复验",
  refuted: "已反驳",
};

// App state
let authMode = "local";
let foldersEnabled = false;
let adminEnabled = false;
let decisionCards=false;
let folderSession = null;
let folderProject = "";
const folderPicker = createFolderPicker({ api, el, newRequestId, onOpen: id => selectProject(id, true) });
let currentUser = null;
let csrfToken = "";
let myProjects = { owned: [], joined: [], projects: [] };
let myInvitations = [];
let projectMembersData = null;
let projectCredentialsData = null;
let mySessionsData = null;
let issuedTokenBanner = null;
let activeAbortController = null;
let orchestrationRunsData = null;
let orchestrationDetailData = null;
let orchestrationStatsData = null;
let selectedOrchRunId = "";
let orchSubtab = "runs";
let orchRequest = 0;

let project = null;
let selectedProject = "";
let findingChange = "all";
let findingFilter = "all";
let findingData = null;
let changeFindings = null;
let findingRequest = 0;
let sessionGeneration = 0;
let refreshRequest = 0;
let loading = false;
let managing = null;
let messageTimer;
let lastAtlasEtag = "";

// Drawer state: null | { mode: 'node', nodeId } | { mode: 'findings' | 'activity' | 'onboarding' }
let drawerState = null;

// Canvas viewport state (mirrors feysh-bb DagGraph pan/zoom behavior)
let minZoom = 0.25;
const MAX_Z = 2.4;
let zoom = 1;
let tx = 0;
let ty = 0;
let movedByUser = false;
let fittedOnce = false;
let isFull = false;
let drag = null;
let currentGraph = { placed: [], edges: [], width: 400, height: 260, nodeW: 280 };
let nodeById = new Map();
let lastGraphSignature = "";
let paintRaf = 0;
let lastZoomPct = "";
let hoveredNodeId = null;
let tipRaf = 0;
let tipX = 0;
let tipY = 0;
let cachedWrapW = 0;
let cachedWrapH = 0;
let canvasSearchQuery = "";
let filterIdentity = "";
let filterModule = "";
let searchHighlightIds = new Set();
let lastBuiltFileStats = [];

function clampZ(z) {
  return Math.max(minZoom, Math.min(MAX_Z, z));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function workLabel(id) {
  const change = project?.changes?.find((c) => c.id === id);
  return change ? `${change.title} · ${id.slice(0, 8)}` : id.slice(0, 8);
}

function reasonLabel(reason) {
  if (reason.startsWith("same_work:")) return `相同工作已被认领：${workLabel(reason.slice(10))}`;
  if (reason.startsWith("dependency:")) return `等待依赖：${workLabel(reason.slice(11))}`;
  return (
    {
      goal_backlog: "目标尚在待办",
      goal_paused: "需求已暂停",
      goal_cancelled: "需求已取消",
      goal_archived: "目标已归档",
      project_archived: "项目已归档",
      replan_required: "验收条件已更新，需同步任务定义",
    }[reason] ?? reason
  );
}

function message(text, error = false) {
  const dialog = document.querySelector("dialog[open]");
  if (error && dialog) {
    let notice = dialog.querySelector(".dialog-error");
    if (!notice) {
      notice = el("p", "dialog-error", text);
      notice.setAttribute("role", "alert");
      dialog.prepend(notice);
    } else {
      notice.textContent = text;
    }
    return;
  }
  $("message").textContent = text;
  $("message").className = error ? "error" : "";
  $("message").hidden = false;
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => {
    $("message").hidden = true;
  }, 4200);
}

function abortInflight() {
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
}

function activeProjectMeta() {
  return myProjects.projects.find((p) => p.id === selectedProject) ?? null;
}

function readProjectHash() {
  const match = location.hash.match(/^#project=([0-9a-f-]{36})$/i);
  return match ? match[1] : "";
}

function setProjectHash(id) {
  if (authMode !== "accounts") return;
  const target = id ? `#project=${id}` : "";
  if (location.hash !== target) {
    history.replaceState(null, "", target || location.pathname + location.search);
  }
}

function applyAuthModeUi() {
  $('admin-link').hidden = !adminEnabled || (authMode !== 'accounts' && !folderSession);
  const isAccounts = authMode === "accounts";
  $("login-form").hidden = isAccounts;
  $("accounts-auth").hidden = !isAccounts;
  document.querySelectorAll(".accounts-only").forEach((node) => {
    node.hidden = !isAccounts;
  });
}

function clearSession() {
  document.querySelector('dialog.run-decision')?.close();
  document.querySelector('.run-reply')?.remove();
  abortInflight();
  folderPicker.close();
  folderSession = null;
  folderProject = "";
  sessionGeneration++;
  refreshRequest++;
  findingRequest++;
  loading = false;
  currentUser = null;
  csrfToken = "";
  myProjects = { owned: [], joined: [], projects: [] };
  myInvitations = [];
  projectMembersData = null;
  projectCredentialsData = null;
  mySessionsData = null;
  issuedTokenBanner = null;
  orchestrationRunsData = null;
  orchestrationDetailData = null;
  orchestrationStatsData = null;
  selectedOrchRunId = "";
  orchSubtab = "runs";
  orchRequest++;
  if ($("orch-badge")) $("orch-badge").textContent = "0";
  project = null;
  selectedProject = "";
  $('connection').textContent = '';
  lastAtlasEtag = "";
  drawerState = null;
  currentGraph = { placed: [], edges: [], width: 400, height: 260, nodeW: 280 };
  nodeById = new Map();
  lastGraphSignature = "";
  hoveredNodeId = null;
  canvasSearchQuery = "";
  filterIdentity = "";
  filterModule = "";
  searchHighlightIds = new Set();
  lastBuiltFileStats = [];
  if ($("canvas-search")) $("canvas-search").value = "";
  if ($("filter-member")) $("filter-member").value = "";
  if ($("filter-module")) $("filter-module").value = "";
  findingChange = "all";
  findingFilter = "all";
  findingData = null;
  changeFindings = null;
  const canvasEl = $("flow-canvas");
  if (canvasEl) {
    const ctx2d = canvasEl.getContext("2d");
    if (ctx2d) ctx2d.clearRect(0, 0, canvasEl.width, canvasEl.height);
  }
  if ($("empty-canvas")) $("empty-canvas").replaceChildren();
  if ($("status-bar")) $("status-bar").replaceChildren();
  if (isFull) toggleFull();
  $("manage-dialog").close();
  $("drawer-body").replaceChildren();
  $("drawer").hidden = true;
  document.querySelector(".stage-layout")?.classList.remove("drawer-open");
  $("workspace").hidden = true;
  applyAuthModeUi();
  if ($("account-login-form")) {
    $("account-login-form").hidden = false;
    $("account-register-form").hidden = true;
    $("account-reset-form").hidden = true;
    document.querySelectorAll("[data-auth-tab]").forEach((btn) => {
      const active = btn.dataset.authTab === "login";
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
  }
  $("login-screen").hidden = false;
}

async function loadFolderSession() {
  if (!foldersEnabled || authMode !== "local") return;
  const generation = sessionGeneration;
  try {
    const session = await api('/api/v1/local/session');
    if (generation === sessionGeneration) {
      folderSession = session;
      $('admin-link').hidden = !adminEnabled;
    }
  } catch (error) {
    if (generation !== sessionGeneration) return;
    folderSession = null;
    if (![401, 403, 404].includes(error.status)) message('本机目录暂不可用', true);
  }
}

async function api(path, body, methodOverride, cache, match) {
  const generation = sessionGeneration;
  const method = methodOverride ?? (body !== undefined ? "POST" : "GET");
  const headers = {};
  if (folderProject && method === 'GET' && path.startsWith('/api/v1/projects/' + folderProject + '/')) {
    path = path.replace('/api/v1/projects/', '/api/v1/local/projects/');
  }
  if (folderSession && path.startsWith('/api/v1/local/')) headers['X-CSRF-Token'] = folderSession.csrf_token;
  if (folderProject && path.startsWith('/api/v1/local/admin/')) headers['X-Admin-Folder']=folderProject;
  if (cache?.etag) headers["If-None-Match"] = cache.etag;
  if (match) headers['If-Match'] = match;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (authMode === "accounts" && csrfToken && !["GET", "HEAD", "OPTIONS"].includes(method)) {
    headers["X-CSRF-Token"] = csrfToken;
  }
  const response = await fetch(path, {
    credentials: "same-origin",
    headers,
    method,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: activeAbortController?.signal,
  });
  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};
  if (generation !== sessionGeneration) throw new Error("登录状态已更新");
  if (cache && response.status === 304) return cache.data;
  if (response.status === 401) clearSession();
  if (!response.ok) {
    const err = new Error(payload.error?.message ?? "暂时无法连接，请稍后重试");
    err.status = response.status;
    err.code = payload.error?.code;
    throw err;
  }
  if (cache) cache.etag = response.headers.get("ETag");
  return payload.data;
}

function paintNow() {
  paintRaf = 0;
  const wrapEl = $("graph-wrap");
  const canvasEl = $("flow-canvas");
  if (!wrapEl || !canvasEl) return;
  const w = cachedWrapW || wrapEl.clientWidth;
  const h = cachedWrapH || wrapEl.clientHeight;
  renderCanvasFrame(canvasEl, {
    graph: currentGraph,
    tx,
    ty,
    zoom,
    selectedId: drawerState?.nodeId ?? null,
    hoveredId: hoveredNodeId,
    highlightIds: searchHighlightIds,
    statusLabels,
    viewW: w,
    viewH: h,
  });
  const pct = `${Math.round(zoom * 100)}%`;
  if (pct !== lastZoomPct) {
    lastZoomPct = pct;
    $("zoom-level").textContent = pct;
  }
}

function schedulePaint() {
  if (!paintRaf) paintRaf = requestAnimationFrame(paintNow);
}

initAppearance(dark => {
  for (const model of document.querySelectorAll('.stage-model[data-provider]')) {
    model.style.color = modelColor(model.dataset.provider, model.textContent, dark);
  }
  if (!$('workspace').hidden) schedulePaint();
});

function paintImmediate() {
  if (paintRaf) {
    cancelAnimationFrame(paintRaf);
    paintRaf = 0;
  }
  paintNow();
}

function graphSignature(atlas, findings) {
  const neg = (findings ?? []).filter(isNegativeFinding).map((f) => `${f.id}:${f.model_name}:${f.kind}:${f.feedback?.disposition ?? ""}`);
  return JSON.stringify({
    p: atlas?.projects?.length ?? 0,
    sp: selectedProject,
    fm: filterIdentity,
    fmod: filterModule,
    sel: drawerState?.nodeId ?? '',
    g: (atlas?.goals ?? []).map((g) => `${g.id}:${g.model_name}:${g.version}:${g.progress}:${g.plan_state}`),
    c: (atlas?.changes ?? []).map((c) => `${c.id}:${c.model_name}:${c.version}:${c.status}:${c.claim?.member ?? ""}:${c.claim_state ?? ""}:${c.waiting_for_coordination ? 1 : 0}:${(c.likely_scope ?? []).join(",")}`),
    r: (atlas?.collaboration?.relations ?? []).map((r) => `${r.id}:${r.status}:${r.stale ? 1 : 0}`),
    blockers: (atlas?.changes ?? []).map((c) => c.blocked_reasons),
    workflow: (atlas?.changes ?? []).map((c) => c.orchestration),
    u: (atlas?.collaboration?.feedback_uses ?? []).map((u) => `${u.id}:${u.outcome}`),
    d: (atlas?.decisions ?? []).map((d) => `${d.id}:${d.version}:${d.status}`),
    f: neg,
  });
}

function fitCanvas() {
  const wrapEl = $("graph-wrap");
  if (!wrapEl) return;
  const w = cachedWrapW || wrapEl.clientWidth;
  const h = cachedWrapH || wrapEl.clientHeight;
  if (!currentGraph.placed.length) {
    zoom = 1;
    tx = 0;
    ty = 0;
    paintImmediate();
    return;
  }
  if (!w || !h) return;
  ({ zoom, tx, ty } = fitGraph(currentGraph, w, h));
  minZoom = Math.min(0.25, zoom);
  movedByUser = false;
  keepSelectedVisible();
  paintImmediate();
}

// Slide the fitted graph just far enough to clear the inspector. Never change manual zoom/pan.
function keepSelectedVisible() {
  const node = nodeById.get(drawerState?.nodeId);
  const drawer = $('drawer');
  if (!node || drawer.hidden || movedByUser) return;
  const right = drawer.getBoundingClientRect().left - $('graph-wrap').getBoundingClientRect().left - 20;
  const width = currentGraph.nodeW * zoom;
  if (right < width + 16) return; // On phones the inspector is a full-width overlay.
  tx = Math.min(tx, right - node.x * zoom - width);
}

function zoomBy(factor, cx, cy) {
  movedByUser = true;
  const nz = clampZ(zoom * factor);
  const px = (cx - tx) / zoom;
  const py = (cy - ty) / zoom;
  zoom = nz;
  tx = cx - px * nz;
  ty = cy - py * nz;
  schedulePaint();
}

function revealNode(node) {
  const wrapEl = $("graph-wrap");
  if (!wrapEl || !node) return;
  const w = cachedWrapW || wrapEl.clientWidth;
  const h = cachedWrapH || wrapEl.clientHeight;
  // At overview scale labels are hidden. Restore a readable scale on navigation.
  const refocus = zoom < 0.55;
  if (refocus) zoom = Math.min(1, Math.max(1, w - 48) / currentGraph.nodeW);
  const left = tx + node.x * zoom;
  const top = ty + node.y * zoom;
  const nw = currentGraph.nodeW * zoom;
  const nh = node.height * zoom;
  if (refocus || left < 24 || left + nw > w - 24 || top < 48 || top + nh > h - 48) {
    tx = (w - nw) / 2 - node.x * zoom;
    ty = (h - nh) / 2 - node.y * zoom;
    movedByUser = true;
    schedulePaint();
  }
}

function updateSearchHighlights(jumpToFirst = false) {
  const q = canvasSearchQuery.trim().toLowerCase();
  searchHighlightIds = new Set();
  if (q) {
    for (const n of currentGraph.placed) {
      const hay = [
        n.label,
        n.headerLeft,
        ...(n.kind === 'work' ? boardModels(n.ref) : []),
        n.ref?.claim?.member,
        n.ref?.created_by,
        n.ref?.member,
        n.footer,
        ...(n.ref?.likely_scope ?? []),
        n.ref?.file ?? "",
      ]
        .join(" ")
        .toLowerCase();
      if (hay.includes(q)) searchHighlightIds.add(n.id);
    }
    if (jumpToFirst && searchHighlightIds.size > 0) {
      const firstId = [...searchHighlightIds][0];
      const target = nodeById.get(firstId);
      if (target) {
        revealNode(target);
        selectNode(target.id);
      }
    }
  }
  $("clear-filters").hidden = !canvasSearchQuery && !filterIdentity && !filterModule;
  schedulePaint();
}

function renderCanvasNav() {
  const nav = $("canvas-nav");
  if (!project || !project.changes?.length) {
    nav.hidden = true;
    return;
  }
  nav.hidden = false;
  const members = [...new Set(project.changes.flatMap((c) => [c.claim?.member, c.created_by]).filter(Boolean))].sort();
  const modules = [...new Set(project.changes.flatMap((c) => (c.likely_scope ?? []).map(extractModulePrefix)))].sort();

  const models = [...new Set(project.changes.flatMap(boardModels))].sort();
  const identitySel = $("filter-member");
  identitySel.replaceChildren(new Option("全部模型", ""));
  for (const [key, label, values] of [["model", "模型", models], ["member", "成员账号", members]]) {
    const group = document.createElement("optgroup");
    group.label = label;
    for (const value of values) group.append(new Option(value, key + ":" + value));
    identitySel.append(group);
  }
  identitySel.value = filterIdentity;
  if (identitySel.selectedIndex < 0) identitySel.value = filterIdentity = "";

  const modSel = $("filter-module");
  const prevMod = filterModule;
  modSel.replaceChildren();
  for (const [val, label] of [["", "全部模块"], ...modules.map((m) => [m, m])]) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    modSel.append(opt);
  }
  filterModule = modules.includes(prevMod) ? prevMod : "";
  modSel.value = filterModule;
  $("clear-filters").hidden = !canvasSearchQuery && !filterIdentity && !filterModule;
}

const stageResults = {
  revised: '✓ 已修订', waiting_input: '等待确认',
  completed: '✓ 已完成', passed: '✓ 命令通过', pass: '✓ 审计通过', approve: '✓ 审查通过',
  revise: '↩ 退回修订', changes_requested: '↩ 退回修复', missing_evidence: '缺少证据',
  needs_input: '等待确认', policy_violation: '限制待核实', failed: '✕ 失败', interrupted: '已中断',
  skipped: '已跳过', inactive: '活动未确认', running: '执行中', reconnecting: '正在重连',
  outdated: '旧版本结果', unconfirmed: '结果待核实',
};

function stageButton(work, stage) {
  const button = el('button', 'stage-step');
  button.dataset.stageId = stage.id;
  button.dataset.relation = stage.relation;
  button.dataset.result = stage.result;
  const local = stage.executor === 'local';
  const name = local ? '本地测试' : stage.last_verified_model ?? '模型待确认';
  const model = el('span', 'stage-model', name);
  const participant = stage.participants.find(p => p.model === name);
  if (participant) {
    model.dataset.provider = participant.provider_id;
    model.style.color = modelColor(participant.provider_id, name, document.documentElement.dataset.theme === 'dark');
  }
  const phase = stage.phase === 'testing' ? '功能验收' : orchStateLabels[stage.phase] ?? stage.phase;
  const label = phase + (stage.attempts > 1 ? ' ×' + stage.attempts : '') + (stage.retries ? ' · 重试 ' + stage.retries + ' 次' : '');
  const outcome = stageResults[stage.result] ?? '等待上报';
  button.title = [name, label, outcome, ...stage.participants.map(p => p.provider_id + ' / ' + p.model)].join(' · ');
  button.append(model, el('strong', '', label), el('span', 'stage-outcome', outcome +
    (stage.failures && stage.attempts > 1 ? ' · 失败 ' + stage.failures + ' 次' : '')));
  button.addEventListener('click', () => openStage(work, stage, button));
  return button;
}

// Only the selected card needs a timeline. Its public summary never fetches a private report.
function renderWorkStages(node) {
  const work = node.ref, run = work.orchestration;
  const panel = el('section', 'drawer-section');
  panel.id = 'stage-board';
  panel.setAttribute('aria-label', '工作执行阶段');
  const head = el('div', 'stage-heading');
  const state = run.reconnecting ? '重连中' : run.integrated ? '已集成' :
    run.subtask_id && run.state === 'completed' ? '子任务已完成' : orchStateLabels[run.state] ?? statusLabels[run.state] ?? run.state;
  head.append(el('strong', '', '执行阶段'), el('span', 'badge ' + run.state, state));
  const count = node.stages.reduce((sum, s) => sum + s.attempts, 0);
  const summary = run.verified_model_count + ' 个模型 · ' + node.stages.length + ' 个阶段 · ' + count + ' 次尝试';
  panel.append(head, el('div', 'small muted', summary));
  const track = el('div', 'stage-track');
  for (const stage of node.stages) track.append(stageButton(work, stage));
  if (!node.stages.length) track.append(el('span', 'muted', '尚无执行步骤'));
  panel.append(track);
  if (run.state === 'waiting_input') {
    const reason = run.notice === '缺少历史证据' ? '缺少历史证据，无法核实全过程' : run.notice ?? '等待补充信息';
    panel.append(el('div', 'stage-wait', reason + (decisionCards ? '' : ' · 发起人可回原编程对话核对')));
  } else if (run.notice) panel.append(el('div', 'stage-wait', run.notice));
  const foot = el('div', 'stage-foot');
  if (run.candidate_sha) foot.append(el('code', '', '候选 ' + run.candidate_sha.slice(0, 7)));
  const history = el('button', 'link-btn', '查看执行历史');
  history.dataset.historyId = node.id;
  history.addEventListener('click', () => openStage(work, null, history));
  foot.append(history);
  panel.append(foot);
  const related = currentGraph.placed.filter(n => n.kind === 'work' && n.id !== node.id &&
    n.ref.project_id === work.project_id && n.ref.orchestration?.id === run.id);
  if (related.length) {
    panel.append(el('h3', '', '同次运行'));
    for (const other of related) {
      const branch = el('button', 'stage-branch ghost', other.ref.title);
      branch.addEventListener('click', () => selectNode(other.id));
      panel.append(branch);
    }
  }
  return panel;
}

function renderCanvas(force = false) {
  const safeAtlas = project ?? {
    goals: [],
    changes: [],
    sessions: [],
    decisions: [],
    projects: [],
    collaboration: { relations: [], feedback_uses: [] },
  };
  const sig = graphSignature(safeAtlas, findingData?.findings ?? []) + `|mp:${myProjects.projects.length}|inv:${myInvitations.length}|repo:${activeProjectMeta()?.repo_normalized ?? ""}`;
  if (!force && sig === lastGraphSignature) {
    schedulePaint();
    return;
  }
  lastGraphSignature = sig;
  const built = buildCollaborationGraph(safeAtlas, findingData?.findings ?? [], {
    filterModel: filterIdentity.startsWith("model:") ? filterIdentity.slice(6) : "",
    filterMember: filterIdentity.startsWith("member:") ? filterIdentity.slice(7) : "",
    filterModule,
    selectedNodeId: drawerState?.nodeId ?? null,
  });
  lastBuiltFileStats = built.fileStats ?? [];
  currentGraph = layoutCollaborationGraph(built);
  nodeById = new Map(currentGraph.placed.map((n) => [n.id, n]));
  updateSearchHighlights(false);

  // Keep lightweight sr-only keyboard buttons synced for accessibility
  const a11y = $("canvas-a11y");
  a11y.replaceChildren();
  for (const n of currentGraph.placed) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.nodeId = n.id;
    btn.textContent = `${n.headerLeft}: ${n.label}`;
    btn.addEventListener("focus", () => revealNode(n));
    btn.addEventListener("click", () => selectNode(n.id));
    a11y.append(btn);
  }

  // Empty states over panning dot grid
  const emptyBox = $("empty-canvas");
  const hasProjects = authMode === "accounts" ? myProjects.projects.length > 0 : Boolean(project?.projects?.length);
  if (!hasProjects || !currentGraph.placed.length) {
    emptyBox.hidden = false;
    emptyBox.replaceChildren();
    const card = el("div", "empty-card");
    if (folderProject) {
      card.append(el('h2', '', '已打开项目，等待第一项工作'),
        el('p', '', '客户端连接尚未核验。请在这个文件夹打开 Codex，确认工具已加载后提出第一条需求。'));
      const guide = el('button', 'secondary compact-btn', '检查接入');
      guide.addEventListener('click', () => openDrawer({ mode: 'onboarding' }));
      card.append(guide);
    } else if (folderSession && !hasProjects) {
      card.append(el('h2', '', '从本机文件夹开始'), el('p', '', '选择 WSL 中的 Git 文件夹，预览接入方式或打开已有项目。'));
      const choose = el('button', 'primary', '选择项目目录');
      choose.addEventListener('click', () => folderPicker.show(folderSession));
      card.append(choose);
    } else if (!hasProjects) {
      if (authMode === "accounts") {
        card.append(el("h2", "", "欢迎使用 Switchboard"));
        card.append(el("p", "", "项目默认私有。创建你的第一个项目并绑定仓库，或接受同伴的项目邀请即可开始在编程对话中协作。"));
        const actions = el("div", "list-card-actions");
        const btn = el("button", "primary", "＋ 新建第一个私有项目");
        btn.addEventListener("click", () => openProjectDialog());
        actions.append(btn);
        if (myInvitations.length) {
          const invBtn = el("button", "secondary", `查看待处理邀请 (${myInvitations.length})`);
          invBtn.addEventListener("click", () => openDrawer({ mode: "projects" }));
          actions.append(invBtn);
        }
        card.append(actions);
      } else {
        card.append(el("h2", "", "先建一个协作项目"));
        card.append(el("p", "", `当前凭据绑定仓库 ${project.repo}。新建项目后，回到编程对话即可开工。`));
        const btn = el("button", "primary", "＋ 新建项目");
        btn.addEventListener("click", () => openProjectDialog());
        card.append(btn);
      }
    } else {
      const activeProj = authMode === "accounts"
        ? activeProjectMeta()
        : (project.projects.find((p) => p.id === selectedProject) ?? project.projects.find((p) => p.state === "active"));
      if (authMode === "accounts" && activeProj && !activeProj.repo_normalized) {
        card.append(el("h2", "", "先绑定项目仓库，再接入编程客户端"));
        card.append(
          el(
            "p",
            "",
            activeProj.role === "owner"
              ? "仓库地址仅用于本机配对提示，不需要上传代码或 GitHub 密钥。绑定后即可签发 Agent 凭据。"
              : "该项目尚未绑定仓库，请联系项目所有者完成仓库绑定后再签发 Agent 凭据。",
          ),
        );
        if (activeProj.role === "owner") {
          const bindBtn = el("button", "primary", "绑定 Git 仓库");
          bindBtn.addEventListener("click", () => openProjectDialog(activeProj));
          card.append(bindBtn);
        }
      } else {
        card.append(el("h2", "", "画板已就绪，等待 Agent 登记工作"));
        card.append(
          el(
            "p",
            "",
            "在编程对话里提出需求。Agent 登记工作后，这里会显示模型、任务依赖和重叠提醒。",
          ),
        );
        if (activeProj) {
          const copyBox = el("div", "copy-box");
          copyBox.append(el("code", "", `project_id=${activeProj.id}`));
          const copyBtn = el("button", "secondary compact-btn", "复制项目 ID");
          copyBtn.addEventListener("click", () => copyText(activeProj.id, "已复制项目 ID"));
          copyBox.append(copyBtn);
          card.append(copyBox);
        }
        const guideBtn = el("button", "secondary compact-btn", authMode === "accounts" ? "接入 Agent / 签发凭据" : "查看 MCP 接入地址");
        guideBtn.addEventListener("click", () => openDrawer({ mode: "onboarding" }));
        card.append(guideBtn);
      }
    }
    emptyBox.append(card);
    paintImmediate();
    return;
  }
  emptyBox.hidden = true;

  if (!fittedOnce || !movedByUser) {
    fitCanvas();
    fittedOnce = true;
  } else {
    paintImmediate();
  }
}

function renderStatusBar() {
  const bar = $("status-bar");
  bar.replaceChildren();
  if (!project || !project.goals.length) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const collisions = computeCollisions(project.changes);
  const uncoordFiles = lastBuiltFileStats.filter((s) => s.coordState === "uncoordinated" || s.coordState === "waiting_reply");
  const coordFiles = lastBuiltFileStats.filter((s) => s.coordState === "coordinated" || s.coordState === "reused");
  const negCount = (findingData?.findings ?? []).filter(isNegativeFinding).length;
  const negotiating = project.summary.negotiating_decisions ?? 0;

  bar.append(el("span", "status-chip", `进行中 ${project.summary.active_changes} · 完成 ${project.summary.completed_changes}`));
  const waitingRuns = (orchestrationRunsData?.runs ?? []).filter(
    run => run.project_id === activeOrchestrationProjectId() && run.state === "waiting_input",
  );
  const waitingIds = new Set(waitingRuns.map(run => run.id));
  const notices = new Set();
  for (const { orchestration: run } of project.changes) {
    if (run?.notice && !(run.state === 'waiting_input' && waitingIds.has(run.id))) notices.add(run.notice);
  }
  for (const notice of notices) bar.append(el('span','status-chip warn',notice));
  if (waitingRuns.length) {
    const first = waitingRuns[0];
    const phase = orchestrationNotice(first) ?? orchStateLabels[first.current_step?.phase];
    const label = waitingRuns.length === 1 && phase ? `${phase} · 等待人工处理` : `${waitingRuns.length} 条协同运行等待人工处理`;
    const chip = el("button", "status-chip warn", decisionCards ? waitingRuns.length+' 条运行受阻 · 查看原因' : label);
    chip.type = "button";
    chip.addEventListener("click", () => {
      selectedOrchRunId = first.id;
      orchSubtab = "runs";
      if (drawerState?.mode === "orchestration") void loadOrchestrationData();
      else openDrawer({ mode: "orchestration" });
    });
    bar.append(chip);
  }
  if (uncoordFiles.length) {
    const first = uncoordFiles[0];
    const chip = el("button", "status-chip warn", `⚠ ${uncoordFiles.length} 处范围重叠（待协调）：${first.file}`);
    chip.type = "button";
    chip.addEventListener("click", () => {
      const targetId = nodeById.has(`hub:${first.file}`) ? `hub:${first.file}` : `work:${first.changes[0]?.id}`;
      if (nodeById.has(targetId)) {
        revealNode(nodeById.get(targetId));
        selectNode(targetId);
      }
    });
    bar.append(chip);
  } else if (coordFiles.length || collisions.length) {
    const first = coordFiles[0] ?? collisions[0];
    const chip = el("button", "status-chip ok", `✓ ${coordFiles.length || collisions.length} 处范围重叠（已分工）：${first.file}`);
    chip.type = "button";
    chip.addEventListener("click", () => {
      const targetId = nodeById.has(`hub:${first.file}`) ? `hub:${first.file}` : `work:${first.changes[0]?.id}`;
      if (nodeById.has(targetId)) {
        revealNode(nodeById.get(targetId));
        selectNode(targetId);
      }
    });
    bar.append(chip);
  }
  if (negotiating > 0) {
    const chip = el("button", "status-chip warn", `协商中 ${negotiating}`);
    chip.type = "button";
    chip.addEventListener("click", () => openDrawer({ mode: "activity" }));
    bar.append(chip);
  }
  if (negCount > 0) {
    const chip = el("button", "status-chip bad", `否定与踩坑 ${negCount}`);
    chip.type = "button";
    chip.addEventListener("click", () => {
      findingFilter = "negative";
      openDrawer({ mode: "findings" });
    });
    bar.append(chip);
  }
}

function renderTopbar() {
  const select = $("project-select");
  $('open-folder').hidden = !folderSession;
  $('new-project').hidden = !!folderSession;
  $('edit-project').hidden = !!folderSession && (!!folderProject || !selectedProject);
  select.replaceChildren();
  if (authMode === "accounts") {
    if (!myProjects.projects.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "暂无项目";
      select.append(opt);
    } else {
      const addGroup = (label, items) => {
        if (!items.length) return;
        const group = document.createElement("optgroup");
        group.label = label;
        for (const p of items) {
          const opt = document.createElement("option");
          opt.value = p.id;
          opt.textContent = `${p.title}${p.state === "archived" ? " · 已归档" : ""}`;
          group.append(opt);
        }
        select.append(group);
      };
      addGroup("我的项目", myProjects.owned);
      addGroup("加入的项目", myProjects.joined);
    }
    select.value = selectedProject;
    const meta = activeProjectMeta();
    $("edit-project").disabled = !meta || meta.role !== "owner";
    $("btn-members").disabled = !meta;
    $("btn-onboarding").disabled = !meta;
    $("btn-findings").disabled = !meta;
    $("btn-activity").disabled = !meta;
    $("btn-account").textContent = currentUser ? `${currentUser.display_name} (@${currentUser.username})` : "账号";
    const invBadge = $("invites-badge");
    invBadge.textContent = String(myInvitations.length);
    invBadge.hidden = myInvitations.length === 0;
  } else {
    for (const [value, label] of [
      ["", folderProject ? "返回登录项目列表" : "全部项目"],
      ...(project?.projects ?? []).map((p) => [p.id, `${p.title}${p.state === "archived" ? " · 已归档" : ""}`]),
    ]) {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label;
      select.append(opt);
    }
    select.value = selectedProject;
    $("edit-project").disabled = !(project?.projects ?? []).some((p) => p.id === selectedProject);
  }
  $("findings-badge").textContent = String((findingData?.findings ?? []).length);

  const r = project?.reliability;
  const hasRuntimeAlert =
    Boolean(project) &&
    ((r?.runtimes ?? []).some((rt) => rt.unresponsive) ||
      (r?.pending_updates ?? 0) > 0 ||
      (r?.stop_controls ?? []).some(
        (s) =>
          (project.goals.some((g) => g.id === s.aggregate_id && g.version === s.version) ||
            project.projects.some((p) => p.id === s.aggregate_id && p.version === s.version)) &&
          s.outcome !== "stopped" &&
          s.outcome !== "superseded",
      ) ||
      project.decisions.some((d) => d.status === "needs_input"));
  $("runtime-alert-dot").hidden = !hasRuntimeAlert;

  document.querySelectorAll("[data-drawer]").forEach((btn) => {
    btn.classList.toggle("active", drawerState?.mode === btn.dataset.drawer);
    btn.setAttribute('aria-expanded', String(drawerState?.mode === btn.dataset.drawer));
    btn.setAttribute('aria-controls', 'drawer');
  });
}

function selectNode(nodeId) {
  drawerState = { mode: "node", nodeId };
  $('hover-tip').hidden = true;
  hoveredNodeId = null;
  renderTopbar();
  renderCanvas();
  renderDrawer();
  keepSelectedVisible();
  schedulePaint();
  $('drawer-body').scrollTop = 0;
  $('drawer-close').focus({ preventScroll: true });
}

function openDrawer(next) {
  if (drawerState && drawerState.mode === next.mode && next.mode !== "node") {
    closeDrawer();
    return;
  }
  const fromCard = Boolean(drawerState?.nodeId);
  drawerState = next;
  renderTopbar();
  if (fromCard) renderCanvas();
  else schedulePaint();
  renderDrawer();
  if (authMode === "accounts") {
    if (next.mode === "members" && selectedProject) void loadProjectMembers(selectedProject);
    if (next.mode === "onboarding" && selectedProject) void loadProjectCredentials(selectedProject);
    if (next.mode === "account") void loadMySessions();
    if (next.mode === "projects") void loadAccountsOverview();
  }
  if (next.mode === "orchestration") void loadOrchestrationData();
}

function closeDrawer() {
  $('drawer-body').querySelector('.local-clients')?.remove();
  const wasNode = drawerState?.mode === 'node' || drawerState?.mode === 'stage';
  drawerState = null;
  renderTopbar();
  if (wasNode) renderCanvas();
  else schedulePaint();
  $("drawer").hidden = true;
  document.querySelector(".stage-layout")?.classList.remove("drawer-open");
  if (wasNode) {
    $('drawer-body').replaceChildren();
    $('graph-wrap').focus({ preventScroll: true });
  }
}

async function copyText(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    message(successMsg);
  } catch {
    message(text);
  }
}

function buildFindingCard(finding, expanded = false) {
  const card = document.createElement("details");
  card.className = `finding-card${isNegativeFinding(finding) ? " negative" : ""}`;
  const openCards = (drawerState.openCards ??= new Map());
  card.open = openCards.get(finding.id) ?? expanded;
  card.addEventListener("toggle", () => {
    if (card.isConnected) openCards.set(finding.id, card.open);
  });

  const summary = document.createElement("summary");
  summary.className = "finding-summary";
  const top = el("div", "finding-summary-top");
  const tags = el("div", "finding-tags");
  tags.append(el("span", `badge${isNegativeFinding(finding) ? " bad" : ""}`, findingLabels[finding.kind] ?? finding.kind));
  if (finding.feedback?.disposition) {
    tags.append(el("span", "badge warn", statusLabels[finding.feedback.disposition] ?? finding.feedback.disposition));
  }
  const timeStr = new Date(finding.created_at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  top.append(tags, el("span", "finding-brief-meta", `${modelLabel(finding)} · ${timeStr}`));
  const preview = el("p", "finding-preview", finding.content);
  summary.append(top, preview);
  card.append(summary);

  const body = el("div", "finding-detail");
  const sourceText = finding.feedback
    ? basisLabels[finding.feedback.basis] ?? "Agent 上报"
    : `置信度 ${Math.round(finding.confidence * 100)}% · Agent 上报`;
  body.append(el("p", "small muted", sourceText));
  body.append(el("p", "finding-content", finding.content));

  if (finding.feedback || finding.conditions) {
    const reasonText = finding.feedback ? finding.feedback.reason ?? "未提供原因" : finding.detail;
    if (reasonText) body.append(el("p", "small", `原因：${reasonText}`));
    const cond = finding.feedback?.conditions ?? finding.conditions;
    if (cond) body.append(el("p", "small muted", `适用条件：${cond}`));
    if (finding.feedback?.head_sha) body.append(el("p", "small muted", `版本：${finding.feedback.head_sha.slice(0, 10)}`));
  }
  if (finding.evidence?.length) {
    body.append(
      el(
        "div",
        "scope-box",
        finding.evidence.map((e) => [e.description, e.command, e.result, e.head_sha?.slice(0, 10)].filter(Boolean).join(" · ")).join(" | "),
      ),
    );
  }
  if (finding.amended_by?.length) {
    body.append(el("p", "small muted", `已有 ${finding.amended_by.length} 条反驳或替代记录（不构成全项目永久禁令）`));
  }
  if (finding.uses?.length) {
    body.append(
      el(
        "p",
        "small",
        `采用记录：${finding.uses.map((u) => `${modelLabel(u)}：${outcomeLabels[u.outcome] ?? u.outcome}（${u.rationale}）`).join("；")}`,
      ),
    );
  }

  const meta = el("div", "finding-source");
  meta.append(el("strong", "", finding.change_title));
  meta.append(el("span", "", `${modelLabel(finding)} · 成员 ${finding.member}`));
  meta.append(el("time", "", new Date(finding.created_at).toLocaleString("zh-CN")));
  const dl = document.createElement("dl");
  for (const [k, v] of [
    ["客户端", finding.agent_type],
    ["Finding", finding.id],
    ["Change", finding.change_id],
    ["Session", finding.session_id],
  ]) {
    dl.append(el("dt", "", k), el("dd", "", v));
  }
  meta.append(dl);
  body.append(meta);
  card.append(body);
  return card;
}

function buildDecisionCard(decision) {
  const card = el("article", "decision-card");
  card.dataset.decision = decision.id;
  card.dataset.status = decision.status;
  const row = el("div", "badge-row");
  row.append(el("strong", "", decision.question));
  row.append(el("span", `badge ${decision.status}`, statusLabels[decision.status] ?? decision.status));
  card.append(row);

  const reviews = decision.current_reviews ?? [];
  const missing = decision.missing_change_ids ?? [];
  const required = decision.required_change_ids ?? decision.affected_change_ids ?? [];
  card.append(el("p", "small muted", `第 ${decision.review_round ?? 1}/${decision.round_limit ?? 3} 轮 · ${reviews.length}/${required.length} 项已答复`));
  if (reviews.length) {
    card.append(el("p", "small", `已答复：${reviews.map((r) => `${modelLabel(r)}（${r.stance === "accept" ? "同意" : "异议"}）`).join("；")}`));
  }
  if (missing.length) {
    card.append(el("p", "small muted", `待答复：${missing.map(workLabel).join("；")}`));
  }
  if (decision.status === "deferred") {
    card.append(
      el(
        "p",
        "isolation-note",
        decision.deferred_reason === "unanswered_timeout"
          ? "本轮等待答复已超时。保留未答复项与证据，隔离争议范围后继续推进。"
          : "已达到协商轮次上限。建议隔离受影响工作、保留分歧与证据，按各自边界继续推进。",
      ),
    );
  }
  if (decision.status === "needs_input") {
    if (decisionCards && (folderSession || activeProjectMeta()?.role==='owner')) {
      const link=el('a','input-note','处理需求边界决定 →');
      link.href='/admin?'+new URLSearchParams({decision:decision.id,...(folderProject?{folder:folderProject}:{})});
      card.append(link);
    } else card.append(el("p", "input-note", "涉及需求边界或信息缺失，请回到对应 Agent 对话澄清。"));
  }
  if (["agent_resolved", "human_resolved"].includes(decision.status)) {
    const chosen = decision.options.find((o) => o.id === decision.option_id);
    card.append(
      el(
        "p",
        "resolved-note",
        `${decision.status === "agent_resolved" ? "✓ Agent 已达成一致" : "历史人工结果"}${chosen ? `：${chosen.label}` : ""}`,
      ),
    );
  }
  if (decision.resolution) card.append(el("p", "small prewrap", decision.resolution));

  const details = document.createElement("details");
  details.append(el("summary", "small", "查看选项与本轮报告证据"));
  details.append(el("p", "small muted prewrap", decision.context));
  for (const r of reviews) {
    const box = el("div", "coordination-review");
    const opt = decision.options.find((o) => o.id === r.option_id);
    box.append(el("h4", "", `${modelLabel(r)} · ${r.stance === "accept" ? "同意" : "异议"}${opt ? ` · ${opt.label}` : ""}`));
    box.append(el("p", "small prewrap", r.rationale));
    for (const [k, label] of [
      ["goal_alignment", "目标一致性"],
      ["constraints_check", "约束核查"],
      ["verification", "验证证据"],
    ]) {
      box.append(el("strong", "small", label), el("p", "small prewrap", r.evidence?.[k] ?? ""));
    }
    details.append(box);
  }
  card.append(details);
  return card;
}

async function loadAccountsOverview() {
  if (authMode !== "accounts" || !currentUser) return;
  const gen = sessionGeneration;
  try {
    const [projRes, invRes] = await Promise.all([
      api("/api/v1/projects"),
      api("/api/v1/me/invitations"),
    ]);
    if (gen !== sessionGeneration) return;
    myProjects = projRes;
    myInvitations = invRes.invitations ?? [];
    renderTopbar();
    if (drawerState?.mode === "projects") renderDrawer();
  } catch (err) {
    if (err.name !== "AbortError" && gen === sessionGeneration) message(err.message, true);
  }
}

async function loadProjectMembers(projectId) {
  if (authMode !== "accounts" || !projectId) return;
  const gen = sessionGeneration;
  projectMembersData = { loading: true, projectId };
  if (drawerState?.mode === "members") renderDrawer();
  try {
    const data = await api(`/api/v1/projects/${encodeURIComponent(projectId)}/members`);
    if (gen !== sessionGeneration || projectId !== selectedProject) return;
    projectMembersData = { ...data, projectId, loading: false };
    if (drawerState?.mode === "members") renderDrawer();
  } catch (err) {
    if (err.name !== "AbortError" && gen === sessionGeneration) {
      projectMembersData = { error: err.message, projectId, loading: false };
      if (drawerState?.mode === "members") renderDrawer();
    }
  }
}

async function loadProjectCredentials(projectId) {
  if (authMode !== "accounts" || !projectId) return;
  const gen = sessionGeneration;
  projectCredentialsData = { loading: true, projectId };
  if (drawerState?.mode === "onboarding") renderDrawer();
  try {
    const data = await api(`/api/v1/projects/${encodeURIComponent(projectId)}/credentials`);
    if (gen !== sessionGeneration || projectId !== selectedProject) return;
    projectCredentialsData = { credentials: data.credentials ?? [], projectId, loading: false };
    if (drawerState?.mode === "onboarding") renderDrawer();
  } catch (err) {
    if (err.name !== "AbortError" && gen === sessionGeneration) {
      projectCredentialsData = { error: err.message, projectId, loading: false };
      if (drawerState?.mode === "onboarding") renderDrawer();
    }
  }
}

async function loadMySessions() {
  if (authMode !== "accounts" || !currentUser) return;
  const gen = sessionGeneration;
  mySessionsData = { loading: true };
  if (drawerState?.mode === "account") renderDrawer();
  try {
    const data = await api("/api/v1/me/sessions");
    if (gen !== sessionGeneration) return;
    mySessionsData = { sessions: data.sessions ?? [], loading: false };
    if (drawerState?.mode === "account") renderDrawer();
  } catch (err) {
    if (err.name !== "AbortError" && gen === sessionGeneration) {
      mySessionsData = { error: err.message, loading: false };
      if (drawerState?.mode === "account") renderDrawer();
    }
  }
}

function renderProjectsDrawer(body) {
  $("drawer-title").textContent = "项目与邀请";
  if (myInvitations.length) {
    const invSec = el("section", "drawer-section");
    invSec.append(el("h3", "", `待处理邀请 (${myInvitations.length})`));
    for (const inv of myInvitations) {
      const card = el("div", "list-card");
      card.append(el("strong", "", inv.project_title));
      card.append(el("p", "small muted", `邀请人：${inv.invited_by_display_name} (@${inv.invited_by_username}) · 仓库：${inv.project_repo || "未绑定"}`));
      card.append(el("p", "small muted", "接受后你将可读取该项目的历史摘要、共享发现与用户反馈。"));
      const actions = el("div", "list-card-actions");
      const acceptBtn = el("button", "primary compact-btn", "接受加入");
      acceptBtn.addEventListener("click", async () => {
        acceptBtn.disabled = true;
        try {
          await api(`/api/v1/me/invitations/${encodeURIComponent(inv.id)}/accept`, {});
          await selectProject(inv.project_id);
          message(`已加入项目「${inv.project_title}」`);
        } catch (err) {
          message(err.message, true);
          acceptBtn.disabled = false;
        }
      });
      const declineBtn = el("button", "secondary compact-btn", "拒绝");
      declineBtn.addEventListener("click", async () => {
        declineBtn.disabled = true;
        try {
          await api(`/api/v1/me/invitations/${encodeURIComponent(inv.id)}/decline`, {});
          await loadAccountsOverview();
          renderCanvas(true);
          message("已拒绝邀请");
        } catch (err) {
          message(err.message, true);
          declineBtn.disabled = false;
        }
      });
      actions.append(acceptBtn, declineBtn);
      card.append(actions);
      invSec.append(card);
    }
    body.append(invSec);
  }

  const renderGroup = (heading, list, emptyText) => {
    const sec = el("section", "drawer-section");
    sec.append(el("h3", "", `${heading} (${list.length})`));
    if (!list.length) {
      sec.append(el("p", "small muted", emptyText));
    }
    for (const p of list) {
      const card = el("div", `list-card${p.id === selectedProject ? " selected" : ""}`);
      const head = el("div", "list-card-head");
      head.append(el("strong", "", p.title));
      head.append(el("span", `badge ${p.state === "active" ? "ok" : ""}`, p.state === "active" ? "进行中" : "已归档"));
      card.append(head);
      card.append(el("p", "small muted", `仓库：${p.repo_normalized || "未绑定"} · 成员 ${p.member_count} 人`));
      if (p.description) card.append(el("p", "small", p.description));
      const actions = el("div", "list-card-actions");
      const openBtn = el("button", p.id === selectedProject ? "secondary compact-btn" : "primary compact-btn", p.id === selectedProject ? "当前画板" : "切换画板");
      openBtn.disabled = p.id === selectedProject;
      openBtn.addEventListener("click", () => {
        closeDrawer();
        void selectProject(p.id);
      });
      actions.append(openBtn);
      if (p.role === "owner") {
        const editBtn = el("button", "secondary compact-btn", "设置/绑仓");
        editBtn.addEventListener("click", () => openProjectDialog(p));
        actions.append(editBtn);
      }
      card.append(actions);
      sec.append(card);
    }
    body.append(sec);
  };

  renderGroup("我的项目", myProjects.owned, "还没有自己创建的项目，点击上方「＋ 新建项目」开始。");
  renderGroup("加入的项目", myProjects.joined, "暂未加入同伴的项目。");
}

function renderMembersDrawer(body) {
  $("drawer-title").textContent = "项目成员与协作";
  const meta = activeProjectMeta();
  if (!meta) {
    body.append(el("p", "small muted", "请先选择一个项目。"));
    return;
  }
  if (!projectMembersData || projectMembersData.loading || projectMembersData.projectId !== meta.id) {
    body.append(el("p", "small muted", "正在加载成员列表…"));
    return;
  }
  if (projectMembersData.error) {
    body.append(el("p", "small", `加载失败：${projectMembersData.error}`));
    return;
  }

  // Pending ownership transfer acceptance banner
  if (projectMembersData.pending_transfer_to_user_id === currentUser?.id) {
    const box = el("div", "notice-box warn");
    box.append(el("strong", "", "待确认：项目所有者已向你发起所有权转让"));
    box.append(el("p", "small", "接受后你将成为该项目的唯一所有者，原所有者降为普通成员。"));
    const acceptBtn = el("button", "primary compact-btn", "确认接受所有权");
    acceptBtn.addEventListener("click", async () => {
      acceptBtn.disabled = true;
      try {
        await api(`/api/v1/projects/${encodeURIComponent(meta.id)}/transfer/accept`, {});
        await refresh();
        await loadProjectMembers(meta.id);
        message("已成为项目所有者");
      } catch (err) {
        message(err.message, true);
        acceptBtn.disabled = false;
      }
    });
    box.append(acceptBtn);
    body.append(box);
  }

  if (meta.role === "owner" && meta.state === "active") {
    const invForm = el("form", "inline-form");
    invForm.append(el("strong", "small", "邀请已注册成员加入此项目"));
    const row = el("div", "inline-form-row");
    const input = document.createElement("input");
    input.type = "text";
    input.required = true;
    input.placeholder = "输入对方的准确用户名（如 bob）";
    input.maxLength = 32;
    const btn = el("button", "primary compact-btn", "发送邀请");
    row.append(input, btn);
    invForm.append(row);
    invForm.append(el("p", "small muted", "新成员接受后可以查看本项目的协作摘要、发现与历史反馈。"));
    invForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      btn.disabled = true;
      try {
        await api(`/api/v1/projects/${encodeURIComponent(meta.id)}/invitations`, { username: input.value.trim() });
        input.value = "";
        await loadProjectMembers(meta.id);
        message("邀请已发送，等待对方登录接受");
      } catch (err) {
        message(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
    body.append(invForm);
  }

  const sec = el("section", "drawer-section");
  sec.append(el("h3", "", `当前成员 (${projectMembersData.members.length})`));
  for (const m of projectMembersData.members) {
    const card = el("div", "list-card");
    const head = el("div", "list-card-head");
    head.append(el("strong", "", `${m.display_name} (@${m.username})`));
    head.append(el("span", `badge ${m.role === "owner" ? "ok" : ""}`, m.role === "owner" ? "所有者" : "成员"));
    card.append(head);
    const actions = el("div", "list-card-actions");
    if (meta.role === "owner" && m.role !== "owner") {
      const rmBtn = el("button", "danger-btn compact-btn", "移除成员");
      rmBtn.addEventListener("click", async () => {
        if (!confirm(`确定移除 @${m.username}？移除后其本项目 Agent 凭据和租约将立即失效。`)) return;
        rmBtn.disabled = true;
        try {
          await api(`/api/v1/projects/${encodeURIComponent(meta.id)}/members/${encodeURIComponent(m.membership_id)}`, undefined, "DELETE");
          await loadProjectMembers(meta.id);
          await refresh();
          message(`已移除 @${m.username} 并吊销其项目凭据`);
        } catch (err) {
          message(err.message, true);
          rmBtn.disabled = false;
        }
      });
      const trBtn = el("button", "secondary compact-btn", "转让所有权");
      trBtn.addEventListener("click", async () => {
        const pw = prompt(`将项目所有权转让给 @${m.username}，请输入你的当前密码确认：`);
        if (!pw) return;
        trBtn.disabled = true;
        try {
          await api(`/api/v1/projects/${encodeURIComponent(meta.id)}/transfer`, { target_user_id: m.user_id, password: pw });
          await loadProjectMembers(meta.id);
          message(`已向 @${m.username} 发起所有权转让，等待对方确认接受`);
        } catch (err) {
          message(err.message, true);
          trBtn.disabled = false;
        }
      });
      actions.append(trBtn, rmBtn);
    }
    if (m.user_id === currentUser?.id && m.role !== "owner") {
      const leaveBtn = el("button", "danger-btn compact-btn", "退出项目");
      leaveBtn.addEventListener("click", async () => {
        if (!confirm(`确定退出项目「${meta.title}」？你在本项目的 Agent 凭据将立即失效。`)) return;
        leaveBtn.disabled = true;
        try {
          await api(`/api/v1/projects/${encodeURIComponent(meta.id)}/leave`, {});
          selectedProject = "";
          setProjectHash("");
          closeDrawer();
          await refresh();
          message(`已退出项目「${meta.title}」`);
        } catch (err) {
          message(err.message, true);
          leaveBtn.disabled = false;
        }
      });
      actions.append(leaveBtn);
    }
    if (actions.childElementCount) card.append(actions);
    sec.append(card);
  }
  body.append(sec);

  if (meta.role === "owner" && projectMembersData.invitations?.length) {
    const pSec = el("section", "drawer-section");
    pSec.append(el("h3", "", `待对方接受的邀请 (${projectMembersData.invitations.length})`));
    for (const inv of projectMembersData.invitations) {
      const card = el("div", "list-card");
      card.append(el("strong", "", `${inv.invitee_display_name} (@${inv.invitee_username})`));
      card.append(el("p", "small muted", `过期时间：${new Date(inv.expires_at).toLocaleString("zh-CN")}`));
      const revBtn = el("button", "secondary compact-btn", "撤回邀请");
      revBtn.addEventListener("click", async () => {
        revBtn.disabled = true;
        try {
          await api(`/api/v1/projects/${encodeURIComponent(meta.id)}/invitations/${encodeURIComponent(inv.id)}`, undefined, "DELETE");
          await loadProjectMembers(meta.id);
          message("已撤回邀请");
        } catch (err) {
          message(err.message, true);
          revBtn.disabled = false;
        }
      });
      card.append(revBtn);
      pSec.append(card);
    }
    body.append(pSec);
  }
}

function renderAccountsOnboardingDrawer(body) {
  $("drawer-title").textContent = "接入编程 Agent";
  const meta = activeProjectMeta();
  if (!meta) {
    body.append(el("p", "small muted", "请先创建或选择一个项目。"));
    return;
  }

  const mcpUrl = `${location.origin}/mcp`;
  const infoSec = el("section", "drawer-section");
  infoSec.append(el("h3", "", "项目与 MCP 地址"));
  const urlBox = el("div", "copy-box");
  urlBox.append(el("code", "", mcpUrl));
  const copyUrl = el("button", "secondary compact-btn", "复制");
  copyUrl.addEventListener("click", () => copyText(mcpUrl, "已复制 MCP 地址"));
  urlBox.append(copyUrl);
  infoSec.append(urlBox);
  infoSec.append(el("p", "small muted", `项目 ID：${meta.id}`));
  infoSec.append(el("p", "small muted", `绑定仓库：${meta.repo_normalized || "尚未绑定"}`));
  infoSec.append(el("p", "small muted", "共享范围：仅共享工作摘要、文件路径范围、发现、失败原因与验证证据；默认不上传原始聊天、源码全文或凭据。"));
  body.append(infoSec);

  if (!meta.repo_normalized) {
    const warn = el("div", "notice-box warn");
    warn.append(el("strong", "", "尚未绑定仓库"));
    warn.append(el("p", "small", meta.role === "owner" ? "绑定 Git 仓库地址后即可签发个人 Agent 凭据。" : "请等待项目所有者绑定 Git 仓库后再签发凭据。"));
    if (meta.role === "owner") {
      const bindBtn = el("button", "primary compact-btn", "立即绑定仓库");
      bindBtn.addEventListener("click", () => openProjectDialog(meta));
      warn.append(bindBtn);
    }
    body.append(warn);
    return;
  }

  if (issuedTokenBanner && issuedTokenBanner.projectId === meta.id) {
    const reveal = el("div", "token-reveal");
    reveal.append(el("h4", "", `新凭据已签发（${issuedTokenBanner.label}）— 仅显示这一次！`));
    reveal.append(el("code", "", issuedTokenBanner.token));
    const setupCmd = `export SWITCHBOARD_AGENT_TOKEN=${JSON.stringify(issuedTokenBanner.token)}\nnpm run client:setup -- --cwd /path/to/your-repo --server ${mcpUrl} --force`;
    const row = el("div", "list-card-actions");
    const copyTok = el("button", "primary compact-btn", "复制令牌");
    copyTok.addEventListener("click", () => copyText(issuedTokenBanner.token, "已复制 Agent 令牌"));
    const copyCmd = el("button", "secondary compact-btn", "复制配对命令");
    copyCmd.addEventListener("click", () => copyText(setupCmd, "已复制配对命令"));
    const dismiss = el("button", "ghost compact-btn", "我已保存，关闭提示");
    dismiss.addEventListener("click", () => {
      issuedTokenBanner = null;
      renderDrawer();
    });
    row.append(copyTok, copyCmd, dismiss);
    reveal.append(row);
    body.append(reveal);
  }

  if (meta.state === "active") {
    const form = el("form", "inline-form");
    form.append(el("strong", "small", "为当前电脑 / 客户端签发新凭据"));
    const labelInput = document.createElement("input");
    labelInput.type = "text";
    labelInput.required = true;
    labelInput.maxLength = 80;
    labelInput.placeholder = "客户端标签，例如：MacBook-Codex 或 Linux-Claude";
    const row = el("div", "inline-form-row");
    const daysSelect = document.createElement("select");
    for (const [val, txt] of [["30", "30 天有效"], ["90", "90 天有效（建议）"], ["180", "180 天有效"]]) {
      daysSelect.append(new Option(txt, val));
    }
    daysSelect.value = "90";
    const issueBtn = el("button", "primary compact-btn", "签发凭据");
    row.append(daysSelect, issueBtn);
    form.append(labelInput, row);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      issueBtn.disabled = true;
      try {
        const res = await api(`/api/v1/projects/${encodeURIComponent(meta.id)}/credentials`, {
          label: labelInput.value.trim(),
          expires_in_days: Number(daysSelect.value),
        });
        issuedTokenBanner = { projectId: meta.id, label: res.credential.label, token: res.token };
        labelInput.value = "";
        await loadProjectCredentials(meta.id);
        renderDrawer();
        message("已签发新 Agent 凭据，请立即保存明文令牌");
      } catch (err) {
        message(err.message, true);
      } finally {
        issueBtn.disabled = false;
      }
    });
    body.append(form);
  }

  const credSec = el("section", "drawer-section");
  const creds = projectCredentialsData?.projectId === meta.id ? (projectCredentialsData.credentials ?? []) : [];
  credSec.append(el("h3", "", `${meta.role === "owner" ? "项目 Agent 凭据" : "我的 Agent 凭据"} (${creds.length})`));
  if (projectCredentialsData?.loading) {
    credSec.append(el("p", "small muted", "正在加载凭据列表…"));
  } else if (!creds.length) {
    credSec.append(el("p", "small muted", "暂无已签发凭据。支持为多个客户端分别签发凭据，轮换或撤销互不影响。"));
  } else {
    for (const c of creds) {
      const card = el("div", "list-card");
      const head = el("div", "list-card-head");
      head.append(el("strong", "", `${c.label} (${c.public_id}…${c.token_last4})`));
      head.append(el("span", `badge ${c.status === "active" ? "ok" : "bad"}`, c.status === "active" ? "有效" : c.status === "revoked" ? "已撤销" : "已过期"));
      card.append(head);
      card.append(el("p", "small muted", `持有人：${c.display_name} (@${c.username}) · 到期：${new Date(c.expires_at).toLocaleDateString("zh-CN")}${c.last_used_at ? ` · 最近使用：${new Date(c.last_used_at).toLocaleString("zh-CN")}` : " · 尚未使用"}`));
      if (c.can_plan) card.append(el("span", "badge ok", "已授规划权限"));
      if (c.status === "active") {
        const actions = el("div", "list-card-actions");
        if (meta.role === "owner") {
          const planBtn = el("button", "secondary compact-btn", c.can_plan ? "收回规划权限" : "授予规划权限");
          planBtn.addEventListener("click", async () => {
            planBtn.disabled = true;
            try {
              await api(`/api/v1/projects/${encodeURIComponent(meta.id)}/credentials/${encodeURIComponent(c.id)}/planning`, { can_plan: !c.can_plan }, "PATCH");
              await loadProjectCredentials(meta.id);
              message(c.can_plan ? "已收回规划权限" : "已授予规划权限");
            } catch (err) {
              message(err.message, true);
              planBtn.disabled = false;
            }
          });
          actions.append(planBtn);
        }
        const revBtn = el("button", "danger-btn compact-btn", "撤销凭据");
        revBtn.addEventListener("click", async () => {
          if (!confirm(`确定撤销凭据「${c.label}」？该客户端会立即失活并释放当前租约。`)) return;
          revBtn.disabled = true;
          try {
            await api(`/api/v1/projects/${encodeURIComponent(meta.id)}/credentials/${encodeURIComponent(c.id)}`, undefined, "DELETE");
            await loadProjectCredentials(meta.id);
            message("凭据已立即撤销");
          } catch (err) {
            message(err.message, true);
            revBtn.disabled = false;
          }
        });
        actions.append(revBtn);
        card.append(actions);
      }
      credSec.append(card);
    }
  }
  body.append(credSec);
}

function renderAccountDrawer(body) {
  $("drawer-title").textContent = "账号与安全";
  if (!currentUser) return;

  const profileForm = el("form", "inline-form");
  profileForm.append(el("strong", "small", `个人资料（用户名：@${currentUser.username}，固定不可更改）`));
  const nameInput = document.createElement("input");
  nameInput.id = "account-display-name";
  nameInput.type = "text";
  nameInput.required = true;
  nameInput.maxLength = 80;
  nameInput.value = currentUser.display_name;
  const saveProfile = el("button", "primary compact-btn", "保存展示名");
  profileForm.append(nameInput, saveProfile);
  profileForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    saveProfile.disabled = true;
    try {
      const res = await api("/api/v1/me", { display_name: nameInput.value.trim() }, "PATCH");
      currentUser = res.user;
      renderTopbar();
      message("展示名已更新");
    } catch (err) {
      message(err.message, true);
    } finally {
      saveProfile.disabled = false;
    }
  });
  body.append(profileForm);

  const pwForm = el("form", "inline-form");
  pwForm.append(el("strong", "small", "修改密码（会自动注销其他设备会话）"));
  const curPw = document.createElement("input");
  curPw.type = "password";
  curPw.required = true;
  curPw.autocomplete = "current-password";
  curPw.placeholder = "当前密码";
  const newPw = document.createElement("input");
  newPw.type = "password";
  newPw.required = true;
  newPw.minLength = 10;
  newPw.autocomplete = "new-password";
  newPw.placeholder = "新密码（至少 10 位）";
  const savePw = el("button", "primary compact-btn", "更新密码");
  pwForm.append(curPw, newPw, savePw);
  pwForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    savePw.disabled = true;
    try {
      await api("/api/v1/me/password", { current_password: curPw.value, new_password: newPw.value });
      curPw.value = "";
      newPw.value = "";
      await loadMySessions();
      message("密码已修改，其他浏览器会话已注销");
    } catch (err) {
      message(err.message, true);
    } finally {
      savePw.disabled = false;
    }
  });
  body.append(pwForm);

  const sessSec = el("section", "drawer-section");
  const sessions = mySessionsData?.sessions ?? [];
  sessSec.append(el("h3", "", `已登录设备会话 (${sessions.length})`));
  if (mySessionsData?.loading) {
    sessSec.append(el("p", "small muted", "正在加载会话列表…"));
  } else {
    if (sessions.length > 1) {
      const revokeAll = el("button", "secondary compact-btn", "注销其他所有设备");
      revokeAll.style.marginBottom = "8px";
      revokeAll.addEventListener("click", async () => {
        revokeAll.disabled = true;
        try {
          await api("/api/v1/me/sessions/revoke-others", {});
          await loadMySessions();
          message("已注销其他设备会话");
        } catch (err) {
          message(err.message, true);
          revokeAll.disabled = false;
        }
      });
      sessSec.append(revokeAll);
    }
    for (const s of sessions) {
      const card = el("div", "list-card");
      const head = el("div", "list-card-head");
      head.append(el("strong", "small", s.current ? "当前浏览器会话" : `会话 ${s.id.slice(0, 8)}`));
      if (s.current) head.append(el("span", "badge ok", "当前"));
      card.append(head);
      card.append(el("p", "small muted", `最近活动：${new Date(s.last_active_at).toLocaleString("zh-CN")}`));
      if (!s.current) {
        const btn = el("button", "danger-btn compact-btn", "注销此会话");
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          try {
            await api(`/api/v1/me/sessions/${encodeURIComponent(s.id)}`, undefined, "DELETE");
            await loadMySessions();
            message("已注销该会话");
          } catch (err) {
            message(err.message, true);
            btn.disabled = false;
          }
        });
        card.append(btn);
      }
      sessSec.append(card);
    }
  }
  body.append(sessSec);
}

function activeOrchestrationProjectId() {
  if (selectedProject) return selectedProject;
  const fallback = project?.selected_project_id ?? project?.projects?.[0]?.id ?? "";
  return fallback;
}

function formatDurationMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "未知";
  if (ms < 1000) return `${ms}ms`;
  const sec = (ms / 1000).toFixed(1);
  return `${sec}s`;
}

function openStage(work, stage, trigger) {
  const view = { mode: 'stage', nodeId: 'work:' + work.id, projectId: work.project_id, workId: work.id,
    runId: work.orchestration.id, stage, returnFocus: { ...trigger.dataset },
    title: work.title, revision: work.orchestration.revision, report: { loading: true } };
  drawerState = view;
  renderTopbar();
  renderDrawer();
  $('drawer-body').scrollTop = 0;
  $('drawer-close').focus();
  void loadStage(view);
}

function backToWork() {
  const { nodeId, returnFocus } = drawerState;
  if (!nodeById.has(nodeId)) return closeDrawer();
  selectNode(nodeId);
  restoreStageFocus(returnFocus);
}

function restoreStageFocus(target) {
  if (!target) return;
  const key = target.stageId ? 'stageId' : 'historyId';
  const buttons = document.querySelectorAll('#stage-board button');
  const button = [...buttons].find(b => b.dataset[key] === target[key]);
  button?.focus({ preventScroll: true });
  button?.scrollIntoView({ block: 'nearest' });
}

async function loadStage(view) {
  const request = newRequestId();
  view.request = request;
  const cache = { etag: view.report.etag, data: view.report.data };
  try {
    const data = await api('/api/v1/projects/' + view.projectId + '/runs/' + view.runId, undefined, 'GET', cache);
    if (drawerState !== view || request !== view.request) return;
    if (data === view.report.data) return;
    view.report = { data, etag: cache.etag };
  } catch (error) {
    if (drawerState !== view || request !== view.request) return;
    view.report = { forbidden: error.status === 403,
      error: error.status === 403 ? '详细报告仅对发起人可见，画板仍可查看公开阶段。' : error.message };
  }
  renderDrawer();
}

async function loadOrchestrationRunDetail(projectId, runId, quiet = false) {
  const reqId = ++orchRequest;
  const gen = sessionGeneration;
  const cached = orchestrationDetailData?.projectId === projectId && orchestrationDetailData.runId === runId
    ? { etag: orchestrationDetailData.etag, data: orchestrationDetailData.data } : {};
  if (!quiet || orchestrationDetailData?.runId !== runId) {
    orchestrationDetailData = { loading: true, projectId, runId };
    if (drawerState?.mode === "orchestration") renderDrawer();
  }
  try {
    const res = await api(`/api/v1/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}`, undefined, 'GET', cached);
    if (reqId !== orchRequest || gen !== sessionGeneration || projectId !== activeOrchestrationProjectId()) return;
    orchestrationDetailData = { loading: false, projectId, runId, data: res, etag: cached.etag };
  } catch (error) {
    if (reqId !== orchRequest || gen !== sessionGeneration || projectId !== activeOrchestrationProjectId()) return;
    orchestrationDetailData = {
      loading: false,
      runId,
      forbidden: error.status === 403,
      error: error.status === 403 ? "该协同运行的详细报告仅对发起人可见。" : error.message,
    };
  }
  if (drawerState?.mode === "orchestration") renderDrawer();
}

let refreshingOrchestration = false;
setInterval(async () => {
  if (document.hidden || drawerState?.mode !== "orchestration" || orchSubtab !== "runs" || refreshingOrchestration ||
    orchestrationRunsData?.loading || orchestrationDetailData?.loading) return;
  if (orchestrationRunsData?.runs.every(r => ['completed', 'cancelled', 'failed'].includes(r.state)) &&
    Date.now() - orchestrationRunsData.loadedAt < 30000) return;
  refreshingOrchestration = true;
  try { await loadOrchestrationData({ quiet: true }); } finally { refreshingOrchestration = false; }
}, 5000);

async function loadOrchestrationStats(projectId) {
  const pending = { loading: true };
  orchestrationStatsData = pending;
  if (drawerState?.mode === 'orchestration') renderDrawer();
  try {
    const stats = await api(`/api/v1/projects/${encodeURIComponent(projectId)}/orchestration/stats`);
    if (orchestrationStatsData !== pending || activeOrchestrationProjectId() !== projectId) return;
    orchestrationStatsData = { loading: false, stats };
  } catch (error) {
    if (orchestrationStatsData !== pending || activeOrchestrationProjectId() !== projectId) return;
    orchestrationStatsData = { loading: false, error: error.message };
  }
  if (drawerState?.mode === 'orchestration' && orchSubtab === 'stats') renderDrawer();
}

async function loadOrchestrationData({ listOnly = false, quiet = listOnly } = {}) {
  const projectId = activeOrchestrationProjectId();
  if (!projectId) {
    $("orch-badge").textContent = "0";
    orchestrationRunsData = { loading: false, runs: [] };
    orchestrationStatsData = { loading: false, stats: null };
    if (drawerState?.mode === "orchestration") renderDrawer();
    return;
  }
  if (!listOnly && orchSubtab === 'stats') return loadOrchestrationStats(projectId);
  const reqId = ++orchRequest;
  const gen = sessionGeneration;
  if (!quiet) {
    orchestrationRunsData = { loading: true, runs: orchestrationRunsData?.runs ?? [] };
    if (drawerState?.mode === "orchestration") renderDrawer();
  }
  try {
    const runsRes = await api(`/api/v1/projects/${encodeURIComponent(projectId)}/runs`);
    if (reqId !== orchRequest || gen !== sessionGeneration || projectId !== activeOrchestrationProjectId()) return;
    const runs = runsRes.runs ?? [];
    const page = orchestrationRunsData;
    const retain = quiet && !listOnly && page?.older;
    if (retain) {
      const ids = new Set(runs.map(r => r.id));
      runs.push(...page.runs.filter(r => !ids.has(r.id)));
    }
    const cursor = retain ? page.cursor : runsRes.next_cursor;
    orchestrationRunsData = { loading: false, runs, cursor, older: retain, loadedAt: Date.now() };
    if ($("orch-badge")) $("orch-badge").textContent = String(runs.length) + (cursor ? '+' : '');
    renderStatusBar();
    if (runs.length > 0 && (!selectedOrchRunId || !runs.some((r) => r.id === selectedOrchRunId))) {
      orchestrationDetailData = null;
      selectedOrchRunId = runs[0].id;
    }
    if (!runs.length) { selectedOrchRunId = null; orchestrationDetailData = null; }
    if (listOnly) return;
    if ((!quiet || !selectedOrchRunId) && drawerState?.mode === "orchestration") renderDrawer();
    if (selectedOrchRunId && orchSubtab === "runs") {
      await loadOrchestrationRunDetail(projectId, selectedOrchRunId, quiet);
    }
  } catch (error) {
    if (reqId !== orchRequest || gen !== sessionGeneration || projectId !== activeOrchestrationProjectId()) return;
    if (listOnly) {
      $("orch-badge").textContent = "–";
      return;
    }
    orchestrationRunsData = { loading: false, runs: [], error: error.message };
    if (drawerState?.mode === "orchestration") renderDrawer();
  }
}

async function loadOlderRuns(projectId, page) {
  if (page !== orchestrationRunsData || page.paging || !page.cursor) return;
  page.paging = true;
  try {
    const data = await api('/api/v1/projects/' + projectId + '/runs?before=' + encodeURIComponent(page.cursor));
    if (page !== orchestrationRunsData || projectId !== activeOrchestrationProjectId()) return;
    const ids = new Set(page.runs.map(r => r.id));
    page.runs.push(...data.runs.filter(r => !ids.has(r.id)));
    page.cursor = data.next_cursor;
    page.older = true;
    if (drawerState?.mode === 'orchestration') renderDrawer();
  } catch (error) {
    if (page === orchestrationRunsData) message(error.message, true);
  } finally { page.paging = false; }
}

function stepModelLabel(step, reconnecting) {
  if (step.phase === 'testing') return '本地测试（不调用模型）';
  if (!step.model_verified || !step.actual_model) return '模型未确认（请求：' + step.requested_model + '）';
  if (reconnecting && step.status === 'running') return '重连中 · 最近确认 ' + step.actual_model;
  return step.actual_model;
}

async function openRunReply({ data: { run, steps }, etag }) {
  if (decisionCards) {
    try {
      const {openDecision}=await import('/decision-card.js');
      const prefix=authMode==='accounts'?'/api/v1/admin':'/api/v1/local/admin';
      await openDecision({project:run.project_id,run:run.id,request:(path,body)=>api(prefix+path,body)});
    } catch (e) {message(e.message,true);}
    return;
  }
  const url = '/api/v1/local/projects/' + run.project_id + '/runs/' + run.id + '/reply' + (folderProject ? '?folder=1' : '');
  const dialog = el('dialog', 'run-reply');
  dialog.setAttribute('aria-label', '回复等待事项');
  const close = el('button', '', '关闭');
  close.onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  const status = el('p', 'small muted', '正在读取本机回复…');
  status.setAttribute('role', 'status');
  dialog.append(close, el('h3', '', '回复等待事项'), el('p', 'prewrap', run.waiting_reason || '需要确认'), status);
  if (adminEnabled && folderSession) {
    const link = el('a', '', '去后台回复并交给执行端 →');
    link.href = '/admin?' + new URLSearchParams({run:run.id,...(folderProject ? {folder:run.project_id} : {})});
    dialog.append(link);
  }
  document.body.append(dialog);
  dialog.showModal();
  let saved;
  try { saved = await api(url, undefined, 'GET', null, etag); }
  catch (error) { status.textContent = error.message; return; }
  if (!dialog.isConnected) return;
  const last = steps.filter(s => s.run_epoch === run.run_epoch && !s.subtask_id).at(-1);
  const { choices, suggested } = replyChoices(last, run.waiting_reason);
  dialog.append(el('strong', '', suggested ? '模型建议' : '通用建议（本轮无可用模型选项）'));
  const answer = el('textarea');
  answer.rows = 4;
  answer.maxLength = 1600;
  answer.placeholder = '直接输入自己的决定，或修改所选建议。请勿填写凭据。';
  answer.setAttribute('aria-label', '自定义回复');
  answer.value = saved?.answer ?? '';
  const action = el('select');
  action.setAttribute('aria-label', '处理意向');
  for (const [value, name] of [['continue', '核查后继续'], ['defer', '暂缓'], ['cancel', '终止本轮']]) action.add(new Option(name, value));
  action.value = saved?.action ?? 'continue';
  choices.forEach((o, i) => {
    const pick = el('button', 'reply-choice', (suggested && !i ? '推荐 · ' : '') + o.label);
    if (o.impact) pick.append(el('span', 'small muted', o.impact));
    pick.onclick = () => {
      answer.value = o.label;
      action.value = ['defer', 'clarify'].includes(o.kind) ? 'defer' : 'continue';
      answer.dispatchEvent(new Event('input'));
      answer.focus();
    };
    dialog.append(pick);
  });
  const save = el('button', 'primary', '保存回复');
  const copy = el('button', '', '复制给原对话');
  const preview = el('textarea');
  preview.readOnly = true;
  preview.rows = 4;
  preview.setAttribute('aria-label', '交接内容');
  function update() {
    const current = saved && saved.answer === answer.value.trim() && saved.action === action.value;
    save.disabled = !answer.value.trim() || !!current;
    copy.hidden = preview.hidden = !current;
    status.textContent = current ? '已保存到本机。请复制给原编程对话执行，尚未改变运行状态。' : '仅保存到本机，不会自动启动模型、放行验收或终止任务。';
    if (current) preview.value = '请核对 Switchboard 运行 ' + run.id + ' 第 ' + run.run_epoch + ' 轮及当前等待状态。处理意向：' +
      action.selectedOptions[0].text + '。我的回复：' + saved.answer + '。仅在原授权和预算内处理，不跳过证据或安全检查。';
  }
  answer.oninput = action.onchange = update;
  save.onclick = async () => {
    save.disabled = true;
    try {
      saved = await api(url, { action: action.value, answer: answer.value.trim() }, 'POST', null, etag);
      answer.value = saved.answer;
      update();
    } catch (error) { status.textContent = error.message; save.disabled = false; }
  };
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(preview.value); status.textContent = '已复制，请粘贴到原编程对话。'; }
    catch { preview.select(); status.textContent = '请手动复制已选中的交接内容。'; }
  };
  dialog.append(answer, action, save, copy, preview);
  update();
}

function renderRunDetail(body, report, stage = null) {
  const detailSec = el("section", "drawer-section");
  detailSec.append(el("h3", "", stage ? (orchStateLabels[stage.phase] ?? stage.phase) + ' · 尝试记录' : '执行详情与时间线'));
  if (!report || report.loading) {
    detailSec.append(el("p", "small muted", "正在读取运行详情…"));
    body.append(detailSec);
    return;
  }
  if (report.error) {
    detailSec.append(el("div", `notice-box${report.forbidden ? " warn" : ""}`, report.error));
    body.append(detailSec);
    return;
  }
  const detail = report.data;
  if (!detail?.run) {
    detailSec.append(el("p", "small muted", "点击上方某条运行记录查看步骤与证据。"));
    body.append(detailSec);
    return;
  }

  const r = detail.run;
  if (r.state === 'waiting_input' && (decisionCards ? folderSession || activeProjectMeta()?.role==='owner' : folderSession?.recent) && report.etag) {
    const reply = el('button', 'primary', decisionCards?'查看处理方式':'回复等待事项');
    reply.onclick = () => openRunReply(report);
    detailSec.append(reply);
  }
  if (r.waiting_reason) detailSec.append(el('p', 'isolation-note', '等待原因：' + r.waiting_reason));
  const usage = r.budget_usage ?? {};
  const budget = r.budget ?? {};
  detailSec.append(el("p", "small muted", `预算使用：模型任务 ${usage.model_tasks ?? 0}/${budget.max_model_tasks ?? "-"} · 方案修订 ${usage.plan_revisions ?? 0}/${budget.max_plan_revisions ?? "-"} · 返修 ${usage.repairs ?? 0}/${budget.max_repairs ?? "-"} · 耗时 ${formatDurationMs(usage.elapsed_ms)}`));

  const stepList = el("div", "orch-step-list");
  const observed = { startup: '启动客户端', initialize: '初始化协议', session: '创建会话并核实模型', waiting: '等待模型响应',
    output: '收到模型输出', reading: '收到文件读取或搜索事件', tool: '收到工具调用', tool_result: '收到工具结果',
    permission_denied: '工具权限被拒绝', tool_failed: '工具执行失败', retry: '准备重试' };
  const entries = [...new Map((detail.events ?? []).map(e => [e.run_epoch + ':' + e.seq, e])).values()];
  const steps = (detail.steps ?? []).filter(s => !stage || (s.phase === stage.phase && s.subtask_id === stage.subtask_id));
  const rounds=entries.filter(e=>e.event_type==='evidence.collecting').length;
  if (r.state==='waiting_input' && r.waiting_reason==='缺少隔离能力') {
    detailSec.append(el('p','isolation-note','能力不支持 · 请从原对话查询各角色的隔离预检结果'));
  }
  if (r.candidate_sha && steps.some(s => s.id === r.passing_test_step_id)) {
    detailSec.append(el('p','small','本地执行 · 本地测试通过 · '+r.candidate_sha.slice(0,12)));
  }
  detailSec.append(el('p','small muted','补证 '+rounds+' 次 · '+(r.state==='finalizing'?'等待同步':orchStateLabels[r.state] ?? r.state)));
  const timeline = steps.map(step => ({ step, epoch: step.run_epoch, at: Date.parse(step.started_at) }));
  for (const event of entries) {
    if (!stage && (event.event_type.startsWith('evidence.') || ['run.budget_changed','policy.denied','policy.violated'].includes(event.event_type))) {
      timeline.push({ event, epoch: event.run_epoch, at: Date.parse(event.created_at) });
    }
  }
  timeline.sort((a,b) => a.epoch - b.epoch || a.at - b.at);
  for (const {step:s,event} of timeline) {
    if (event) {
      const p=event.payload;
      if (event.event_type.startsWith('policy.')) {
        stepList.append(el('p','orch-step-card',event.event_type==='policy.denied' ? '执行器 · 工具请求已拒绝（未认定违规）' : '执行器 · 已确认违反限制'));
        continue;
      }
      const labels={'evidence.collecting':'正在补证','evidence.added':'新增清单','evidence.unchanged':'材料未变','evidence.unavailable':'缺少历史证据'};
      const txt=event.event_type==='run.budget_changed' ? '预算生效 · 模型任务 '+(p.max_model_tasks ?? p.current?.max_model_tasks ?? '未知')+' · 分钟 '+(p.max_minutes ?? p.current?.max_minutes ?? '未知') :
        '执行器 · 第 '+p.round+' 轮 · '+(labels[event.event_type] ?? '待核对')+' · '+(p.candidate_sha?.slice(0,12) ?? '未知')+' · '+formatDurationMs(p.duration_ms);
      stepList.append(el('p','orch-step-card',txt));
      continue;
    }
    const sc = el("div", `orch-step-card ${s.status}`);
    const sh = el("div", "list-card-head");
    const actualLabel = stepModelLabel(s, s.artifact_summary?.reconnecting);
    sh.append(
      el("strong", "", `${orchStateLabels[s.phase] ?? s.phase} #${s.attempt}${s.subtask_id ? ` [${s.subtask_id}]` : ""}`),
      el("span", "badge", s.status),
    );
    sc.append(sh);
    sc.append(el("p", "small muted", `角色：${s.role} · 渠道：${s.provider_id} · 模型：${actualLabel} · 耗时：${formatDurationMs(s.duration_ms)}`));
    const progress = s.artifact_summary ?? {};
    sc.append(el('p', 'small muted', '执行代次 ' + s.run_epoch + ' · 输入版本 ' + s.input_version + ' · 任务版本 ' + s.task_definition_version));
    if (s.phase !== 'code_review' && typeof progress.summary === 'string') sc.append(el('p', 'small', progress.summary));
    if (s.phase === 'plan_review' && progress.verdict) sc.append(el('p', 'small', '审查结论：' + (stageResults[progress.verdict] ?? '待核实')));
    sc.append(el('p','small muted','结论来源：'+(s.phase==='testing'?'执行器':s.model_verified?'模型（身份已核实）':'模型（身份未核实）')));
    if (!s.usage && s.phase!=='testing') sc.append(el('p','small muted','用量未知'));
    const history = entries.filter(e => e.payload?.step_id === s.id && e.run_epoch === s.run_epoch);
    const retries = history.filter(e => e.event_type === 'step.retry');
    const lastActivity = progress.last_activity_at ?? history.filter(e => e.payload.last_activity_at).at(-1)?.payload.last_activity_at;
    if (s.status === 'running' && !progress.reconnecting && s.run_epoch === r.run_epoch &&
        (r.state === s.phase || (r.state === 'implementing' && s.phase === 'repairing'))) {
      const elapsed = Math.max(0, Date.now() - Date.parse(s.started_at));
      sc.append(el('p', 'small', '最近观测：' + (observed[progress.activity] ?? '等待上报') + ' · 本步骤已用 ' + formatDurationMs(elapsed)));
    }
    if (lastActivity) sc.append(el('p', 'small muted', '最近有效活动：' + new Date(lastActivity).toLocaleString()));
    if (retries.length) sc.append(el('p', 'small warn', '重试 ' + retries.length + ' 次：' + retries.map(e => e.payload.reason).join('、')));
    if (s.candidate_sha) {
      sc.append(el("p", "orch-mono muted", `绑定 SHA：${s.candidate_sha.slice(0, 12)}`));
    }
    if (s.usage) {
      const tok = typeof s.usage.total_tokens === "number" ? `${s.usage.total_tokens} tokens` : "tokens 未知";
      const cost = typeof s.usage.cost_usd === "number" ? `$${s.usage.cost_usd.toFixed(4)}` : "费用未知";
      const missing = s.usage.unknown_usage_requests ? `（${s.usage.unknown_usage_requests} 次用量未知）` : '';
      sc.append(el("p", "small muted", `用量：${tok}${missing} · API 费用：${cost}（${s.usage.billing_mode ?? "unknown"}）`));
    }
    if (s.phase === "testing" && Array.isArray(s.artifact_summary?.commands)) {
      for (const cmd of s.artifact_summary.commands) {
        sc.append(el("p", "orch-mono", `${cmd.passed ? "✓" : "✕"} ${cmd.command_id} exit=${cmd.exit_code ?? "err"} ${formatDurationMs(cmd.duration_ms)}`));
      }
    }
    if (s.phase === "code_review" && s.artifact_summary?.verdict) {
      sc.append(el("p", "small", `审计结论：${s.artifact_summary.verdict ?? "unknown"} — ${s.artifact_summary.summary ?? ""}`));
      for (const issue of s.artifact_summary.issues ?? []) {
        const item = el("div", "orch-issue-item");
        item.append(el("strong", "", `[${issue.severity}] ${issue.file}${issue.line ? `:${issue.line}` : ""} · ${issue.summary}`));
        item.append(el("p", "small muted", `依据：${issue.evidence} · 验证：${issue.verification_method}`));
        sc.append(item);
      }
    }
    if (s.failure_code || s.failure_message) {
      sc.append(el('p', 'blocked small', [s.failure_code, s.failure_message].filter(Boolean).join(' · ')));
    }
    stepList.append(sc);
  }
  detailSec.append(stepList);

  if (!stage && r.delivery_summary) {
    const ds = r.delivery_summary;
    const box = el("div", "verification-box");
    box.append(el("strong", "", "最终交付摘要"));
    box.append(el("p", "small", `测试：${ds.tests_passed ? "通过" : "未通过"} · 审计：${ds.audit_verdict ?? "not_run"} · 返修：${ds.repair_rounds ?? 0} 轮`));
    if (Array.isArray(ds.changed_files) && ds.changed_files.length) {
      box.append(el("p", "orch-mono", `改动文件：${ds.changed_files.join(", ")}`));
    }
    if (Array.isArray(ds.remaining_risks) && ds.remaining_risks.length) {
      box.append(el("p", "small warn", `剩余风险：${ds.remaining_risks.join("；")}`));
    }
    detailSec.append(box);
  }

  if (!stage && entries.length) {
    detailSec.append(el("h4", "", `事件时间线（${entries.length}）`));
    for (const ev of entries) {
      const row = el("div", "event-row");
      row.append(
        el("time", "", `#${ev.seq} (epoch ${ev.run_epoch}) · ${new Date(ev.created_at).toLocaleString()}`),
        el("span", "", `${ev.event_type} [${ev.source}]`),
      );
      detailSec.append(row);
    }
  }
  body.append(detailSec);
}

function renderOrchestrationDrawer(body) {
  $("drawer-title").textContent = "多模型协同运行";
  const projectId = activeOrchestrationProjectId();
  if (!projectId) {
    body.append(el("p", "small muted", "请先选择一个项目以查看多模型协同运行记录与统计。"));
    return;
  }

  const tabs = el("div", "orch-subtabs");
  for (const [id, label] of [
    ["runs", "运行与时间线"],
    ["config", "模型与角色"],
    ["stats", "使用统计"],
  ]) {
    const btn = el("button", `orch-subtab${orchSubtab === id ? " active" : ""}`, label);
    btn.type = "button";
    btn.dataset.orchTab = id;
    btn.addEventListener("click", () => {
      orchSubtab = id;
      if (id === 'stats' || !orchestrationRunsData) {
        void loadOrchestrationData();
        return;
      }
      renderDrawer();
      if (id === "runs" && selectedOrchRunId && orchestrationDetailData?.runId !== selectedOrchRunId) {
        void loadOrchestrationRunDetail(projectId, selectedOrchRunId);
      }
    });
    tabs.append(btn);
  }
  const reloadBtn = el("button", "ghost compact-btn", "刷新");
  reloadBtn.type = "button";
  reloadBtn.addEventListener("click", () => void loadOrchestrationData());
  tabs.append(reloadBtn);
  body.append(tabs);

  if (orchSubtab === "runs") {
    const sec = el("section", "drawer-section");
    if (!orchestrationRunsData || orchestrationRunsData.loading) {
      sec.append(el("p", "small muted", "正在加载协同运行记录…"));
      body.append(sec);
      return;
    }
    if (orchestrationRunsData.error) {
      sec.append(el("p", "blocked", `加载失败：${orchestrationRunsData.error}`));
      body.append(sec);
      return;
    }
    const runs = orchestrationRunsData.runs ?? [];
    if (!runs.length) {
      sec.append(el("div", "notice-box", "当前项目尚无多模型协同运行记录。在编程对话中说「用协同模式开发这个功能」或本机运行 npm run orch 启动后，过程与证据会自动呈现在此。"));
      body.append(sec);
      return;
    }

    sec.append(el("h3", "", `协同运行（${runs.length}）`));
    for (const run of runs) {
      const card = el("div", `orch-run-card${run.id === selectedOrchRunId ? " selected" : ""}`);
      card.dataset.runId = run.id;
      const head = el("div", "list-card-head");
      const badgeTone = run.state === "completed" ? " ok" : run.state === "failed" ? " bad" : ["waiting_input", "paused", "recovery_required"].includes(run.state) ? " warn" : "";
      head.append(
        el("strong", "", `${orchTemplateLabels[run.template] ?? run.template} · ${run.id.slice(0, 8)}`),
        el("span", `badge${badgeTone}`, orchStateLabels[run.state] ?? run.state),
      );
      card.append(head);

      const cur = run.current_step;
      const notice = orchestrationNotice(run);
      if (notice) card.append(el('p', 'small', notice));
      const curModel = cur ? (cur.status==='running' && !cur.reconnecting ? '当前 · ' : '最近 · ')+stepModelLabel(cur, cur.reconnecting) : '等待步骤';
      card.append(el("p", "small muted", `当前阶段：${cur ? (orchStateLabels[cur.phase] ?? cur.phase) : "-"} · 模型：${curModel} · 返修：${run.repair_count} 次`));
      if (run.latest_audit_verdict) {
        const verdict = {pass:'通过',changes_requested:'退回修复',missing_evidence:'缺少证据',policy_violation:'疑似违反限制，待核实',needs_input:'需要业务决定'};
        card.append(el('p','small','最近审计：'+(verdict[run.latest_audit_verdict] ?? '未核实')));
      }
      if (run.candidate_branch) {
        card.append(el("p", "orch-mono muted", `${run.candidate_branch}${run.candidate_sha ? ` @ ${run.candidate_sha.slice(0, 12)}` : ""}`));
      }
      if (run.waiting_reason) {
        card.append(el("p", "isolation-note", `等待原因：${run.waiting_reason}`));
      }
      if (run.failure_reason) {
        card.append(el("p", "blocked small", `失败原因：${run.failure_reason}`));
      }
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      card.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); card.click(); }
      });
      card.addEventListener("click", () => {
        selectedOrchRunId = run.id;
        void loadOrchestrationRunDetail(projectId, run.id);
      });
      sec.append(card);
    }
    if (orchestrationRunsData.cursor) {
      const older = el('button', 'secondary compact-btn', '加载更早的运行');
      older.addEventListener('click', () => void loadOlderRuns(projectId, orchestrationRunsData));
      sec.append(older);
    }
    body.append(sec);

    renderRunDetail(body, orchestrationDetailData);
    return;
  }

  if (orchSubtab === "config") {
    const sec = el("section", "drawer-section");
    sec.append(el("h3", "", "脱敏模型与角色配置"));
    sec.append(el("p", "small muted", "个人模型账号与本机配置保存在开发机 .switchboard/orchestration.json，网页仅展示运行上报的脱敏摘要（不含密钥与本地路径）。"));
    const runs = orchestrationRunsData?.runs ?? [];
    const snap = runs.find((r) => r.config_snapshot && Object.keys(r.config_snapshot).length > 0)?.config_snapshot ?? null;
    if (!snap) {
      sec.append(el("div", "notice-box", "尚未同步到本机配置摘要。在本机运行 npm run orch -- init --enable 与 npm run orch -- doctor 完成检测并启动协同运行后，此处将展示已启用的模型与角色映射。"));
      body.append(sec);
      return;
    }
    if (Array.isArray(snap.providers)) {
      sec.append(el("h4", "", "模型提供商"));
      for (const p of snap.providers) {
        const card = el("div", "list-card");
        card.append(
          el("div", "list-card-head", `${p.id} (${p.kind}) · ${p.enabled ? "已启用" : "默认关闭"}`),
          el("p", "small muted", `计费模式：${p.billing_mode ?? "unknown"}${p.read_only ? " · 仅只读" : ""}`),
        );
        sec.append(card);
      }
    }
    if (Array.isArray(snap.roles)) {
      sec.append(el("h4", "", "角色分工"));
      for (const r of snap.roles) {
        const card = el("div", "list-card");
        card.append(
          el("strong", "", `${r.id} → ${r.model_profile}`),
          el("p", "small muted", `权限：${r.access_mode === "read_only" ? "只读" : "工作树可写"} · ${r.description ?? ""}`),
        );
        sec.append(card);
      }
    }
    body.append(sec);
    return;
  }

  // Stats tab
  const statSec = el("section", "drawer-section");
  statSec.append(el("h3", "", "模型效果与使用统计"));
  if (!orchestrationStatsData || orchestrationStatsData.loading) {
    statSec.append(el("p", "small muted", "正在计算统计数据…"));
    body.append(statSec);
    return;
  }
  if (orchestrationStatsData.error) {
    statSec.append(el("p", "blocked", `统计读取失败：${orchestrationStatsData.error}`));
    body.append(statSec);
    return;
  }
  const st = orchestrationStatsData.stats;
  if (!st || st.total_runs === 0) {
    statSec.append(el("div", "notice-box", "暂无协同运行统计数据。完成运行后将统计各模型调用次数、耗时、首次通过率、返修与审计命中；无法取得的 Token 或费用将标注为“未知”。"));
    body.append(statSec);
    return;
  }

  const grid = el("div", "orch-stat-grid");
  for (const [label, val] of [
    ["总运行数", String(st.total_runs)],
    ["已完成", String(st.completed_runs)],
    ["首次通过率", st.first_pass_rate === null ? "未知" : `${Math.round(st.first_pass_rate * 100)}%`],
    ["累计返修步数", String(st.total_repair_steps)],
  ]) {
    const box = el("div", "orch-stat-box");
    box.append(el("div", "orch-stat-label", label), el("div", "orch-stat-value", val));
    grid.append(box);
  }
  statSec.append(grid);
  if (st.audit_effects) {
    const rate=x=>x==null?'未知':Math.round(x*1000)/10+'%';
    statSec.append(el('h4','','验收效果 · 按运行去重'));
    const a=st.audit_effects.total;
    statSec.append(el('p','small','首审通过 '+rate(a.first_audit_pass_rate)+' · 人工介入 '+rate(a.human_intervention_rate)+' · 重复追问 '+a.repeated_questions+' · 额外审计调用 '+a.extra_audit_calls+'（未知 '+a.unknown_audit_usage+' 条）'));
    statSec.append(el('p','small','补证成功 '+rate(a.collection_success_rate)+' · 已解决 '+a.resolved+' / 等待 '+a.waiting+' / 终止 '+a.terminated+' · 等待 '+formatDurationMs(a.wait_ms)));
    statSec.append(el('p','small','业务决定 '+a.business_decisions+' · 缺证 '+a.evidence_gaps+' · 确认违规 '+a.confirmed_violations+' · 未核实疑点 '+a.unconfirmed_suspicions));
    for (const g of st.audit_effects.groups) statSec.append(el('p','small muted',g.template+' · '+g.model+' · '+g.runs+' 次 · 首审通过 '+rate(g.first_audit_pass_rate)+' · 补证成功 '+rate(g.collection_success_rate)));
  }

  statSec.append(el("h4", "", "各模型表现（真实观测）"));
  for (const m of st.models ?? []) {
    const card = el("div", "list-card");
    card.append(el("strong", "", `${m.model_label} (${m.provider_id})`));
    const missing = m.unknown_usage_requests ? `（${m.unknown_usage_requests} 次用量未知）` : '';
    card.append(el("p", "small muted", `请求 ${m.invocations} 次${missing} · 步骤 ${m.steps} 个（成功 ${m.completed} / 失败 ${m.failed}） · 每步平均耗时 ${formatDurationMs(m.avg_duration_ms)}`));
    card.append(el("p", "small muted", `审计发现 ${m.audit_findings_reported} 项 · 返修 ${m.repair_steps} 次 · Token：${m.total_tokens === null ? "未知" : m.total_tokens} · API 费用：${m.api_cost_usd === null ? "未知" : `$${m.api_cost_usd.toFixed(4)}`}`));
    statSec.append(card);
  }
  body.append(statSec);
}

function renderLocalClients(sec, id) {
  const path = '/api/v1/local/projects/' + id + '/clients';
  const box = el('div', 'local-clients');
  sec.append(box);
  const current = () => box.isConnected && folderProject === id && drawerState?.mode === 'onboarding';
  async function load(change) {
    if (!current() || box.hasAttribute('inert')) return;
    box.setAttribute('inert', '');
    try {
      const data = await api(path, change);
      if (!current()) return;
      box.replaceChildren(el('h3', '', '客户端管理'));
      if (data.token) {
        const dialog = el('dialog', 'local-issued');
        const value = 'Bearer ' + data.token;
        const code = el('code', '', value);
        const copy = el('button', 'primary compact-btn', '复制完整凭证值');
        const close = el('button', 'secondary compact-btn', '已保存，关闭');
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(value); copy.textContent = '已复制'; }
          catch { copy.textContent = '请手动选中上方内容复制'; }
        };
        close.onclick = () => dialog.close();
        dialog.onclose = () => dialog.remove();
        dialog.append(el('h3', '', change.name + ' · 仅显示一次'), el('p', '', '远程 HTTP · ' + location.origin + '/mcp'),
          el('p', '', '请求头名称：Authorization。复制下方完整值，不要发到聊天中。'), code, copy, close);
        document.body.append(dialog);
        dialog.showModal();
      }
      box.append(el('p', 'small muted', data.available ? '仅列出本机签发的 HTTP 客户端。有效期 30 天，需保持项目授权。' : '此仓库不再只有一个项目，客户端访问已暂停。'));
      for (const client of data.clients) {
        const row = el('div', 'list-card');
        const revoke = el('button', 'danger-btn compact-btn', '撤销');
        revoke.onclick = () => { if (confirm('撤销 ' + client.name + '？原凭据将失效。')) void load({ remove: client.id }); };
        row.append(el('strong', '', client.name), el('p', 'small muted', client.member + ' · 到期 ' + new Date(client.expires_at).toLocaleDateString()), revoke);
        box.append(row);
      }
      if (!data.available) return;
      const form = el('form', 'local-client-form');
      const name = el('input');
      name.placeholder = '名称，如 baizhi';
      name.setAttribute('aria-label', '客户端名称');
      name.required = true;
      name.maxLength = 31;
      name.pattern = '[a-z][a-z0-9_\\-]{0,30}';
      name.title = '小写字母开头，可含数字、下划线和短横线';
      const add = el('button', 'primary compact-btn', '添加客户端');
      add.type = 'submit';
      form.append(name, add);
      form.onsubmit = e => { e.preventDefault(); void load({ name: name.value }); };
      box.append(form);
    } catch (error) {
      if (current()) message(error.message, true);
    } finally { box.removeAttribute('inert'); }
  }
  void load();
}

async function renderDrawer() {
  const drawer = $("drawer");
  const layout = document.querySelector(".stage-layout");
  const canOpenWithoutProject = authMode === "accounts" && ["projects", "account"].includes(drawerState?.mode);
  if (!drawerState || (!project && !canOpenWithoutProject)) {
    drawer.hidden = true;
    layout?.classList.remove("drawer-open");
    return;
  }
  drawer.hidden = false;
  layout?.classList.add("drawer-open");
  const body = $("drawer-body");
  const focusedStage = document.activeElement.closest('#stage-board [data-stage-id], #stage-board [data-history-id]')?.dataset;
  body.replaceChildren();

  if (authMode === "accounts" && drawerState.mode === "projects") {
    renderProjectsDrawer(body);
    return;
  }
  if (authMode === "accounts" && drawerState.mode === "members") {
    renderMembersDrawer(body);
    return;
  }
  if (authMode === "accounts" && drawerState.mode === "account") {
    renderAccountDrawer(body);
    return;
  }
  if (drawerState.mode === 'stage') {
    $('drawer-title').textContent = drawerState.title;
    const back = el('button', 'ghost stage-back', '← 返回工作详情');
    back.addEventListener('click', backToWork);
    body.append(back);
    renderRunDetail(body, drawerState.report, drawerState.stage);
    return;
  }
  if (drawerState.mode === "orchestration") {
    renderOrchestrationDrawer(body);
    return;
  }
  if (drawerState.mode === "onboarding") {
    if (authMode === "accounts") {
      renderAccountsOnboardingDrawer(body);
      return;
    }
    $("drawer-title").textContent = "MCP 接入信息";
    const sec = el("section", "drawer-section");
    sec.append(el("h3", "", "共享服务地址"));
    const mcpUrl = `${location.origin}/mcp`;
    const urlBox = el("div", "copy-box");
    urlBox.append(el("code", "", mcpUrl));
    const copyUrl = el("button", "secondary compact-btn", "复制");
    copyUrl.addEventListener("click", () => copyText(mcpUrl, "已复制 MCP 地址"));
    urlBox.append(copyUrl);
    sec.append(urlBox);
    if (folderSession) {
      const info = el('details', 'small muted');
      info.append(el('summary', '', '连接诊断'), el('p', '', '服务端授权范围（不是 Git 地址）：' + project.repo));
      const opening = drawerState, target = folderProject;
      const bridgeStatus = folderProject ? await api('/api/v1/local/projects/' + folderProject + '/bridge').catch(() => null) : null;
      if (opening !== drawerState || target !== folderProject || !project) return;
      const statusText = bridgeStatus?.client_loaded ? '客户端已加载桥接工具。' : bridgeStatus?.configured
        ? '桥接已配置，等待客户端加载工具。' : '客户端连接尚未核验。请在本机检查现有配置和工具列表。';
      sec.append(el('p', '', statusText), info);
    } else sec.append(el('p', 'small muted', '当前凭据绑定仓库：' + project.repo));

    const activeProj =
      project.projects.find((p) => p.id === selectedProject) ?? project.projects.find((p) => p.state === "active");
    if (activeProj) {
      sec.append(el("h3", "", `项目 ID（${activeProj.title}）`));
      const idBox = el("div", "copy-box");
      idBox.append(el("code", "", activeProj.id));
      const copyId = el("button", "secondary compact-btn", "复制");
      copyId.addEventListener("click", () => copyText(activeProj.id, "已复制项目 ID"));
      idBox.append(copyId);
      sec.append(idBox);
    }
    sec.append(
      el(
        "p",
        "small muted",
        folderProject
          ? "已有的 stdio 桥接无需重复配置。HTTP 客户端使用独立的 Authorization 请求头。"
          : "在编程客户端配置 MCP 地址和各自的 Agent 令牌。客户端通过 model_name 上报模型名，未上报时画板会注明。",
      ),
    );
    body.append(sec);
    if (folderSession?.manage_clients) {
      if (folderProject) renderLocalClients(sec, folderProject);
      else sec.append(el('p', 'small muted', '管理客户端：请先通过「打开文件夹」进入已授权的项目。'));
    }
    return;
  }

  if (drawerState.mode === "findings") {
    $("drawer-title").textContent = "共享知识与踩坑";
    const sec = el("section", "drawer-section");
    const controls = el("div", "filter-row");
    const select = document.createElement("select");
    select.id = "findings-change";
    const choices = new Map(project.changes.map((c) => [c.id, c.title]));
    for (const f of findingData?.findings ?? []) choices.set(f.change_id, f.change_title);
    for (const [val, label] of [
      ["all", selectedProject ? "当前项目 · 全部" : "全仓库 · 全部"],
      ...[...choices].map(([id, t]) => [id, `${t} · ${id.slice(0, 8)}`]),
    ]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = label;
      select.append(opt);
    }
    select.value = findingChange || "all";
    select.addEventListener("change", (e) => {
      findingChange = e.target.value;
      void refreshFindings();
    });
    const btnAll = el("button", `ghost compact-btn${findingFilter === "all" ? " active" : ""}`, "全部");
    const btnNeg = el("button", `ghost compact-btn${findingFilter === "negative" ? " active" : ""}`, "否定与踩坑");
    btnAll.addEventListener("click", () => {
      findingFilter = "all";
      renderDrawer();
    });
    btnNeg.addEventListener("click", () => {
      findingFilter = "negative";
      renderDrawer();
    });
    controls.append(select, btnAll, btnNeg);
    sec.append(controls);

    const list = el("div", "");
    list.id = "findings";
    const data = findingChange === "all" ? findingData : changeFindings;
    const findingError = data?.error;
    const findingsLoading = !data;
    list.dataset.state = findingsLoading ? "loading" : findingError ? "error" : "ready";
    const allItems = data?.findings ?? [];
    const visible = findingFilter === "negative" ? allItems.filter(isNegativeFinding) : allItems;
    if (visible.length) {
      for (const f of visible) list.append(buildFindingCard(f));
    } else {
      list.append(
        el(
          "p",
          "small muted",
          findingsLoading
            ? "正在读取…"
            : findingError
              ? `读取失败：${findingError}`
              : findingFilter === "negative"
                ? "当前范围暂无用户否定或失败尝试。"
                : findingChange === "all"
                  ? "当前范围尚无共享发现。"
                  : "这项工作尚未共享发现。",
        ),
      );
    }
    sec.append(list);
    body.append(sec);
    return;
  }

  if (drawerState.mode === "activity") {
    $("drawer-title").textContent = "协商、同步与动态";
    // Negotiations & Input gaps
    const gaps = project.decisions.filter((d) => d.status === "needs_input");
    if (gaps.length) {
      const sec = el("section", "drawer-section");
      sec.id = "input-gaps";
      sec.append(el("h3", "", "需回原对话澄清的边界"));
      for (const d of gaps) sec.append(buildDecisionCard(d));
      body.append(sec);
    }
    const negotiations = project.decisions.filter((d) => d.status !== "needs_input");
    if (negotiations.length) {
      const sec = el("section", "drawer-section");
      sec.id = "decisions";
      sec.append(el("h3", "", `工程协商 (${negotiations.length})`));
      for (const d of negotiations) sec.append(buildDecisionCard(d));
      body.append(sec);
    }

    // Runtime & sync status
    const rtSec = el("section", "drawer-section");
    rtSec.append(el("h3", "", "同步与执行器状态"));
    const r = project.reliability;
    rtSec.append(
      el(
        "p",
        "small muted",
        `${r?.pending_updates ?? 0} 条待处理更新。心跳仅反映连接在线，不代表正在改代码。`,
      ),
    );
    const rtList = el("div", "");
    rtList.id = "runtimes";
    for (const rt of r?.runtimes ?? []) {
      const session = project.sessions.find((s) => s.id === rt.session_id);
      const state = rt.unresponsive
        ? "心跳中断，执行状态未知"
        : ({ waiting: "等待工作", running: "正在执行", stopped: "已停止", error: "运行异常", budget_exhausted: "达到预算" })[
            rt.state
          ] ?? rt.state;
      rtList.append(el("p", `small${rt.unresponsive ? " blocked" : ""}`, `${modelLabel(session)} · ${session?.member ?? rt.session_id.slice(0, 8)} · ${state}（${rt.pending_updates} 条待确认）`));
    }
    if (!(r?.runtimes ?? []).length) rtList.append(el("p", "small muted", "当前无后台执行器，直接通过 HTTP MCP 协作。"));
    rtSec.append(rtList);

    const stopList = el("div", "");
    stopList.id = "stop-controls";
    const stops = (r?.stop_controls ?? []).filter(
      (s) =>
        project.goals.some((g) => g.id === s.aggregate_id && g.version === s.version) ||
        project.projects.some((p) => p.id === s.aggregate_id && p.version === s.version),
    );
    for (const s of stops) {
      const session = project.sessions.find((row) => row.id === s.session_id);
      const outcomeText =
        s.outcome === "stopped" ? "适配器报告已停止" : s.outcome === "superseded" ? "旧意图已被替代" : "执行停止尚未确认";
      stopList.append(el("p", `small${s.outcome === "stopped" ? " muted" : " blocked"}`, `停止同步 · ${modelLabel(session)} · ${s.session_id.slice(0, 8)}：${outcomeText}`));
    }
    rtSec.append(stopList);
    body.append(rtSec);

    // Recent events
    const evSec = el("section", "drawer-section");
    evSec.append(el("h3", "", "最近动态"));
    for (const e of project.events.slice(0, 15)) {
      const row = el("div", "event-row");
      row.append(document.createTextNode(`${e.data?.model_name ?? e.actor} ${eventLabels[e.action] ?? e.action}`));
      row.append(el("time", "", new Date(e.created_at).toLocaleString("zh-CN")));
      evSec.append(row);
    }
    if (!project.events.length) evSec.append(el("p", "small muted", "暂无动态。"));
    body.append(evSec);
    return;
  }

  // Node Inspector
  const node = nodeById.get(drawerState.nodeId);
  if (!node) {
    closeDrawer();
    return;
  }

  if (node.kind === "goal") {
    const g = node.ref;
    $("drawer-title").textContent = g.title;
    const sec = el("section", "drawer-section");
    const badges = el("div", "badge-row");
    badges.append(el("span", "badge", g.origin_source === "agent_report" ? `对话发起 · ${modelLabel(g)}` : g.model_name || g.created_by));
    badges.append(el("span", `badge ${g.progress}`, statusLabels[g.progress] ?? g.progress));
    sec.append(badges);
    if (g.origin_member) sec.append(el("p", "small muted", `发起成员：${g.origin_member}`));
    sec.append(el("p", "prewrap", g.objective));
    sec.append(el("h3", "", `验收条件（${g.acceptance.length} 项）`));
    const ul = el("ul", "criteria-list");
    for (const item of g.acceptance) ul.append(el("li", "small", item));
    sec.append(ul);
    body.append(sec);
    return;
  }

  if (node.kind === "hub") {
    const stat = node.ref;
    $("drawer-title").textContent = `热点文件 · ${stat.file}`;
    const sec = el("section", "drawer-section");
    const badges = el("div", "badge-row");
    badges.append(el("span", `badge ${stat.coordState === "coordinated" || stat.coordState === "reused" ? "ok" : "warn"}`, statusLabels[stat.coordState] ?? stat.coordState));
    badges.append(el("span", "badge", `${stat.changes.length} 项活跃工作`));
    sec.append(badges);
    sec.append(el("div", "scope-box", stat.file));
    sec.append(
      el(
        "p",
        "small muted",
        `待协调 ${stat.uncoordinatedCount} · 等待回应 ${stat.waitingCount} · 已分工 ${stat.coordinatedCount} · 已复用 ${stat.reusedCount}`,
      ),
    );
    sec.append(el("h3", "", "涉及工作（点击定位）"));
    for (const work of stat.changes) {
      const item = el("div", "relation-item");
      const rRow = el("div", "badge-row");
      const jumpBtn = el("button", "link-btn", work.title);
      jumpBtn.type = "button";
      jumpBtn.addEventListener("click", () => {
        const wNode = nodeById.get(`work:${work.id}`);
        if (wNode) revealNode(wNode);
        selectNode(`work:${work.id}`);
      });
      rRow.append(jumpBtn, el("span", `badge ${work.status}`, statusLabels[work.status] ?? work.status));
      item.append(rRow);
      item.append(el("p", "small muted", `${modelLabel(work)} · ${work.id.slice(0, 8)}`));
      sec.append(item);
    }
    body.append(sec);
    return;
  }

  if (node.kind === "pitfall") {
    $("drawer-title").textContent = "否定与踩坑详情";
    body.append(buildFindingCard(node.ref, true));
    return;
  }

  // Work node inspector
  const c = node.ref;
  const g = project.goals.find((item) => item.id === c.goal_id);
  const overlapFiles = new Set(computeCollisions(project.changes).map((o) => o.file));
  $("drawer-title").textContent = c.title;
  if (c.orchestration?.stages) {
    body.append(renderWorkStages(node));
    restoreStageFocus(focusedStage);
  }

  const headSec = el("section", "drawer-section");
  const badges = el("div", "badge-row");
  const statusKey = c.orchestration?.reconnecting ? 'reconnecting' : c.orchestration?.state ?? ((c.waiting_for_coordination ?? c.waiting_for_decision) ? "waiting" : c.status);
  if (!c.orchestration?.stages) badges.append(el("span", `badge ${statusKey}`, statusLabels[statusKey] ?? statusKey));
  const source = c.orchestration?.model_source;
  const prefix = source === 'last_verified' ? '最近确认 · ' : source === 'current_verified' ? '当前 · ' :
    !c.orchestration && c.model_name ? '客户端上报 · ' : '';
  badges.append(el("span", "badge", prefix + modelLabel(c)));
  if (c.orchestration?.model_phase) badges.append(el('span', 'badge', orchStateLabels[c.orchestration.model_phase] ?? c.orchestration.model_phase));
  if (!c.orchestration && c.lifecycle === "managed" && !c.claim && !["completed", "abandoned"].includes(c.status)) {
    badges.append(el("span", "badge", c.claim_state === "expired" ? "租约已过期" : "未认领"));
  }
  badges.append(el("span", "small muted", `${c.id.slice(0, 8)} · v${c.version}`));
  headSec.append(badges);
  headSec.append(el("p", "small muted", c.claim ? `负责成员：${c.claim.member} · 发起成员：${c.created_by}` : `发起成员：${c.created_by}`));
  if (g) headSec.append(el("p", "small muted", `所属目标：${g.title}`));
  headSec.append(el("p", "prewrap", c.summary));
  if (c.blocked_reasons?.length) {
    headSec.append(el("p", "small blocked", `等待原因：${c.blocked_reasons.map(reasonLabel).join("；")}`));
  }
  if (c.likely_scope?.length) {
    headSec.append(el("h3", "", "声明文件范围（Agent 上报）"));
    const scopeBox = el("div", "scope-box");
    c.likely_scope.forEach((p, idx) => {
      if (idx > 0) scopeBox.append(document.createTextNode(" · "));
      scopeBox.append(overlapFiles.has(p) ? el("span", "overlap-file", p) : document.createTextNode(p));
    });
    headSec.append(scopeBox);
  }
  body.append(headSec);

  // Relations touching this work
  const rels = (project.collaboration?.relations ?? []).filter((r) => {
    if (r.from_change_id !== c.id && r.to_change_id !== c.id) return false;
    if (r.relation !== "depends_on") return true;
    const source = project.changes.find((work) => work.id === r.from_change_id);
    return source?.dependencies?.some((d) => d.change_id === r.to_change_id);
  });
  if (rels.length) {
    const relSec = el("section", "drawer-section");
    relSec.append(el("h3", "", "工作关系与追溯"));
    for (const r of rels) {
      const peerId = r.from_change_id === c.id ? r.to_change_id : r.from_change_id;
      const item = el("div", "relation-item");
      const rRow = el("div", "badge-row");
      rRow.append(el("strong", "small", relationLabels[r.relation] ?? r.relation));
      rRow.append(el("span", `badge ${r.status}`, relationStatusLabels[r.status] ?? r.status));
      if (r.stale) {
        rRow.append(el("span", "badge warn", `已过时 (${(r.stale_reasons ?? []).join(",") || "stale"})`));
      }
      item.append(rRow);
      const peerRow = el("p", "small");
      peerRow.append(document.createTextNode("关联："));
      const peerBtn = el("button", "link-btn", workLabel(peerId));
      peerBtn.type = "button";
      peerBtn.addEventListener("click", () => {
        const pNode = nodeById.get(`work:${peerId}`);
        if (pNode) revealNode(pNode);
        selectNode(`work:${peerId}`);
      });
      peerRow.append(peerBtn);
      item.append(peerRow);
      item.append(el("p", "small muted", `${r.rationale}（${modelLabel(r)} · Agent 上报）`));
      if (r.evidence?.length) {
        item.append(
          el(
            "div",
            "scope-box",
            r.evidence.map((e) => [e.description, e.command, e.result, e.head_sha?.slice(0, 10)].filter(Boolean).join(" · ")).join(" | "),
          ),
        );
      }
      if (r.supersedes_id || r.superseded_by) {
        item.append(
          el(
            "p",
            "small muted",
            [
              r.supersedes_id ? `替代旧记录：${r.supersedes_id.slice(0, 8)}` : "",
              r.superseded_by ? `已被新记录替代：${r.superseded_by.slice(0, 8)}` : "",
            ]
              .filter(Boolean)
              .join(" · "),
          ),
        );
      }
      relSec.append(item);
    }
    body.append(relSec);
  }

  // Adopted / evaluated historical findings by this work
  const workUses = (project.collaboration?.feedback_uses ?? []).filter((u) => u.change_id === c.id);
  if (workUses.length) {
    const useSec = el("section", "drawer-section");
    useSec.append(el("h3", "", `反馈采用记录 (${workUses.length})`));
    for (const u of workUses) {
      const item = el("div", "relation-item");
      const uRow = el("div", "badge-row");
      uRow.append(el("span", `badge ${u.outcome === "adopted" ? "ok" : u.outcome === "refuted" ? "warn" : ""}`, outcomeLabels[u.outcome] ?? u.outcome));
      uRow.append(el("span", "small muted", `${modelLabel(u)} · Finding ${u.finding_id.slice(0, 8)}`));
      item.append(uRow);
      item.append(el("p", "small", u.rationale));
      useSec.append(item);
    }
    body.append(useSec);
  }

  // Verification evidence
  const verSec = el("section", "drawer-section");
  verSec.append(el("h3", "", "验证证据"));
  if (c.verification) {
    const v = c.verification;
    const vbox = el("div", "verification-box");
    vbox.append(el("strong", "small", v.result === "passed" ? "✓ 已报告验证通过（不代表独立 CI）" : "验证失败"));
    vbox.append(el("div", "scope-box", `${v.command} · ${v.head_sha.slice(0, 10)}`));
    const ul = document.createElement("ul");
    for (const cr of v.criteria) ul.append(el("li", "small", `${cr.passed ? "✓" : "×"} 条件 ${cr.index + 1}：${cr.evidence}`));
    vbox.append(ul);
    if (v.isolated_decisions?.length) {
      const det = document.createElement("details");
      det.append(el("summary", "small", `已报告的隔离证据 · ${v.isolated_decisions.length} 项`));
      for (const rec of v.isolated_decisions) {
        det.append(el("div", "scope-box", rec.decision_id), el("p", "small", `措施：${rec.mitigation}`), el("p", "small", `证据：${rec.evidence}`));
      }
      vbox.append(det);
    }
    verSec.append(vbox);
  } else {
    verSec.append(el("p", "small muted", "尚未报告验证结果。"));
  }
  if (c.pr_url) {
    const link = el("a", "small", "查看 Pull Request ↗");
    link.href = c.pr_url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    verSec.append(link);
  }
  body.append(verSec);

  // Decisions impacting this work
  const decisions = project.decisions.filter((d) => (d.required_change_ids ?? d.affected_change_ids ?? []).includes(c.id));
  if (decisions.length) {
    const decSec = el("section", "drawer-section");
    decSec.append(el("h3", "", "相关工程协商"));
    for (const d of decisions) decSec.append(buildDecisionCard(d));
    body.append(decSec);
  }

  // Findings attached to this work
  const workFindings = (findingData?.findings ?? []).filter((f) => f.change_id === c.id);
  if (workFindings.length) {
    const fSec = el("section", "drawer-section");
    fSec.append(el("h3", "", `共享知识与踩坑 (${workFindings.length})`));
    for (const f of workFindings) fSec.append(buildFindingCard(f));
    body.append(fSec);
  }
}

function renderAll() {
  if (drawerState?.mode === 'stage') {
    const view = drawerState;
    const run = project?.changes.find(c => c.id === view.workId && c.project_id === view.projectId && c.orchestration?.id === view.runId)?.orchestration;
    if (!run) closeDrawer();
    else if (run.revision !== view.revision || view.report.error) {
      view.revision = run.revision;
      void loadStage(view);
    }
  }
  renderTopbar();
  renderCanvasNav();
  renderCanvas();
  renderStatusBar();
  renderDrawer();
  // Refresh the run count with each new atlas snapshot, without fetching private details.
  if (drawerState?.mode !== "orchestration" || orchSubtab === "stats") void loadOrchestrationData({ listOnly: true });
  else if (!orchestrationRunsData) void loadOrchestrationData();
}

async function fetchFindingsData(params) {
  try {
    const prefix = folderProject ? '/api/v1/local/projects/' + folderProject : '/api/v1';
    const data = await api(prefix + '/findings?' + new URLSearchParams(params));
    if (!Array.isArray(data?.findings)) throw new Error("服务返回的发现数据无效");
    return data;
  } catch (error) {
    return { findings: [], error: error.message };
  }
}

// A work filter only changes the drawer. The graph always uses the project snapshot.
async function refreshFindings() {
  const request = ++findingRequest;
  changeFindings = null;
  renderDrawer();
  if (findingChange === "all") return;
  const data = await fetchFindingsData({ scope: "change", change_id: findingChange });
  if (request !== findingRequest) return;
  changeFindings = data;
  if (drawerState?.mode === "findings") renderDrawer();
}

async function selectProject(id, fromFolder = false) {
  $('admin-link').href = fromFolder ? '/admin?folder=' + encodeURIComponent(id) : '/admin';
  document.querySelector('.run-reply')?.remove();
  abortInflight();
  if (folderProject || fromFolder) {
    if (drawerState) closeDrawer();
    folderProject = fromFolder ? id : '';
    project = null;
    findingData = null;
    lastGraphSignature = '';
  }
  if (drawerState?.mode === 'stage') closeDrawer();
  selectedProject = id;
  setProjectHash(id);
  lastAtlasEtag = "";
  findingRequest++;
  findingChange = "all";
  findingFilter = "all";
  canvasSearchQuery = "";
  filterIdentity = "";
  filterModule = "";
  searchHighlightIds = new Set();
  if ($("canvas-search")) $("canvas-search").value = "";
  changeFindings = null;
  projectMembersData = null;
  projectCredentialsData = null;
  orchestrationRunsData = null;
  orchestrationDetailData = null;
  orchestrationStatsData = null;
  selectedOrchRunId = "";
  orchRequest++;
  if ($("orch-badge")) $("orch-badge").textContent = "0";
  if (issuedTokenBanner && issuedTokenBanner.projectId !== id) issuedTokenBanner = null;
  fittedOnce = false;
  movedByUser = false;
  if (drawerState?.mode === 'node') closeDrawer();
  document.querySelector(".stage-layout").hidden = true;
  await refresh();
}

async function fetchAtlasConditional(url, ifNoneMatch) {
  const generation = sessionGeneration;
  const headers = ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {};
  if (folderSession && url.startsWith('/api/v1/local/')) headers['X-CSRF-Token'] = folderSession.csrf_token;
  const response = await fetch(url, { credentials: "same-origin", headers, signal: activeAbortController?.signal });
  if (response.status === 304) {
    if (generation !== sessionGeneration) throw new Error("登录状态已更新");
    return { notModified: true, etag: response.headers.get("etag") ?? ifNoneMatch };
  }
  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};
  if (generation !== sessionGeneration) throw new Error("登录状态已更新");
  if (response.status === 401) clearSession();
  if (!response.ok) {
    const err = new Error(payload.error?.message ?? "暂时无法连接，请稍后重试");
    err.status = response.status;
    err.code = payload.error?.code;
    throw err;
  }
  return { notModified: false, data: payload.data, etag: response.headers.get("etag") ?? "" };
}

async function refreshAccounts(silent = false) {
  if (silent && (loading || document.activeElement?.closest("form") || $("manage-dialog").open)) return;
  const request = ++refreshRequest;
  const gen = sessionGeneration;
  const filter = findingRequest;
  loading = true;
  if (!silent) {
    abortInflight();
    activeAbortController = new AbortController();
  }
  try {
    if (!currentUser || !silent) {
      const [meRes, projRes, invRes] = await Promise.all([
        api("/api/v1/me"),
        api("/api/v1/projects"),
        api("/api/v1/me/invitations"),
      ]);
      if (request !== refreshRequest || gen !== sessionGeneration) return;
      currentUser = meRes.user;
      csrfToken = meRes.csrf_token;
      myProjects = projRes;
      myInvitations = invRes.invitations ?? [];
    } else {
      const [projRes, invRes] = await Promise.all([
        api("/api/v1/projects"),
        api("/api/v1/me/invitations"),
      ]);
      if (request !== refreshRequest || gen !== sessionGeneration) return;
      myProjects = projRes;
      myInvitations = invRes.invitations ?? [];
    }

    // Resolve selected project (deep-link hash or fallback to first accessible project)
    const hashId = readProjectHash();
    const accessibleIds = new Set(myProjects.projects.map((p) => p.id));
    if (selectedProject && !accessibleIds.has(selectedProject)) {
      if (drawerState?.mode === 'stage' || drawerState?.mode === 'orchestration') closeDrawer();
      orchestrationDetailData = orchestrationRunsData = orchestrationStatsData = null;
      orchRequest++;
      selectedProject = "";
      lastAtlasEtag = "";
      project = null;
      findingData = null;
      changeFindings = null;
      setProjectHash("");
      message("当前账号无权访问原项目，已回到你的可用项目列表。");
    }
    if (!selectedProject && hashId) {
      if (accessibleIds.has(hashId)) {
        selectedProject = hashId;
      } else {
        setProjectHash("");
        message("链接指向的项目不存在或无权访问，已为你展示当前可用项目。");
      }
    }
    if (!selectedProject && myProjects.projects.length) {
      const preferred = myProjects.projects.find((p) => p.state === "active") ?? myProjects.projects[0];
      selectedProject = preferred.id;
      setProjectHash(selectedProject);
    }

    if (!selectedProject) {
      project = null;
      findingData = { findings: [] };
      changeFindings = null;
      $("workspace").hidden = false;
      $("login-screen").hidden = true;
      document.querySelector(".stage-layout").hidden = false;
      $('connection').textContent = '';
      renderAll();
      return;
    }

    const atlasUrl = `/api/v1/atlas?project_id=${encodeURIComponent(selectedProject)}`;
    const scope = { scope: "project", project_id: selectedProject };
    const useEtag = silent && lastAtlasEtag && project && !findingData?.error ? lastAtlasEtag : "";
    let atlasResult;
    let findings;
    let filtered;
    if (useEtag) {
      atlasResult = await fetchAtlasConditional(atlasUrl, useEtag);
      if (request !== refreshRequest || gen !== sessionGeneration) return;
      if (atlasResult.notModified) {
        lastAtlasEtag = atlasResult.etag;
        $('connection').textContent = '';
        renderTopbar();
        return;
      }
      [findings, filtered] = await Promise.all([
        fetchFindingsData(scope),
        findingChange === "all" ? null : fetchFindingsData({ scope: "change", change_id: findingChange }),
      ]);
    } else {
      [atlasResult, findings, filtered] = await Promise.all([
        fetchAtlasConditional(atlasUrl, ""),
        fetchFindingsData(scope),
        findingChange === "all" ? null : fetchFindingsData({ scope: "change", change_id: findingChange }),
      ]);
    }
    if (request !== refreshRequest || gen !== sessionGeneration) return;
    lastAtlasEtag = atlasResult.etag;
    project = atlasResult.data;
    findingData = findings;
    if (filter === findingRequest) {
      findingRequest++;
      changeFindings = filtered;
    }
    $("workspace").hidden = false;
    $("login-screen").hidden = true;
    document.querySelector(".stage-layout").hidden = false;
    $('connection').textContent = findings.error ? '知识读取失败' : '';
    renderAll();
  } catch (error) {
    if (error.name === "AbortError" || request !== refreshRequest || gen !== sessionGeneration) return;
    if (error.status === 404 && selectedProject) {
      selectedProject = "";
      lastAtlasEtag = "";
      project = null;
      setProjectHash("");
      loading = false;
      await refreshAccounts(false);
      return;
    }
    if (error.status === 401) return;
    $("connection").textContent = "未连接";
    if (!silent) message(error.message, true);
  } finally {
    if (request === refreshRequest) loading = false;
  }
}

async function refresh(silent = false) {
  if (authMode === "accounts") return refreshAccounts(silent);
  if (silent && (loading || document.activeElement?.closest("form") || $("manage-dialog").open || $('folder-dialog').open)) return;
  const request = ++refreshRequest;
  const filter = findingRequest;
  loading = true;
  try {
    const atlasUrl = folderProject ? '/api/v1/local/projects/' + folderProject + '/atlas'
      : '/api/v1/atlas' + (selectedProject ? '?project_id=' + encodeURIComponent(selectedProject) : '');
    const scope = selectedProject ? { scope: "project", project_id: selectedProject } : { scope: "repo" };
    const useEtag = silent && lastAtlasEtag && project && !findingData?.error ? lastAtlasEtag : "";
    let atlasResult;
    let findings;
    let filtered;
    if (useEtag) {
      atlasResult = await fetchAtlasConditional(atlasUrl, useEtag);
      if (request !== refreshRequest) return;
      if (atlasResult.notModified) {
        lastAtlasEtag = atlasResult.etag;
        $('connection').textContent = '';
        return;
      }
      [findings, filtered] = await Promise.all([
        fetchFindingsData(scope),
        findingChange === "all" ? null : fetchFindingsData({ scope: "change", change_id: findingChange }),
      ]);
    } else {
      [atlasResult, findings, filtered] = await Promise.all([
        fetchAtlasConditional(atlasUrl, ""),
        fetchFindingsData(scope),
        findingChange === "all" ? null : fetchFindingsData({ scope: "change", change_id: findingChange }),
      ]);
    }
    // Logout, project switches and newer manual refreshes invalidate the entire snapshot.
    if (request !== refreshRequest) return;
    const atlas = atlasResult.data;
    lastAtlasEtag = atlasResult.etag;
    project = atlas;
    findingData = findings;
    if (filter === findingRequest) {
      findingRequest++;
      changeFindings = filtered;
    }
    $("workspace").hidden = false;
    $("login-screen").hidden = true;
    document.querySelector(".stage-layout").hidden = false;
    $('connection').textContent = findings.error ? '知识读取失败' : '';
    renderAll();
  } catch (error) {
    if (request !== refreshRequest) return;
    if (folderProject && (!project || [403, 404, 409].includes(error.status))) {
      message(error.message, true);
      return selectProject('');
    }
    if (project) {
      selectedProject = project.selected_project_id ?? "";
      document.querySelector(".stage-layout").hidden = false;
      renderAll();
    }
    $("connection").textContent = "未连接";
    if (!silent) message(error.message, true);
  } finally {
    if (request === refreshRequest) loading = false;
  }
}

function openProjectDialog(item) {
  $("manage-dialog").querySelector(".dialog-error")?.remove();
  managing = item ?? null;
  const form = $("manage-form");
  form.reset();
  delete form.dataset.fingerprint;
  delete form.dataset.requestId;
  $("manage-heading").textContent = item ? "编辑项目" : "新建私有项目";
  if (authMode === "accounts") {
    $("manage-fields").innerHTML = `
      <label for="manage-title">项目名称</label>
      <input id="manage-title" name="title" type="text" required maxlength="200" value="${escape(item?.title ?? "")}" placeholder="例如：核心服务重构" />
      <label for="manage-description">项目简介（可选）</label>
      <textarea id="manage-description" name="description" maxlength="2000" placeholder="说明协作范围">${escape(item?.description ?? "")}</textarea>
      <label for="manage-repo">绑定 Git 仓库（可选，绑定后才可签发 Agent 凭据）</label>
      <input id="manage-repo" name="repo" type="text" maxlength="300" value="${escape(item?.repo_normalized ?? "")}" placeholder="例如：github.com/org/repo 或 https://github.com/org/repo.git" />
      ${item ? `
        <label for="manage-state">状态</label>
        <select id="manage-state" name="state">
          <option value="active">启用</option>
          <option value="archived">归档</option>
        </select>
      ` : ""}
      <p class="small muted">不同项目可绑定同一个 Git 仓库且完全隔离。已有协作历史的项目不支持直接换仓。</p>
    `;
    if (item?.state && $("manage-state")) $("manage-state").value = item.state;
  } else {
    $("manage-fields").innerHTML = `
      <label for="manage-title">项目名称</label>
      <input id="manage-title" name="title" type="text" required maxlength="200" value="${escape(item?.title ?? "")}" placeholder="例如：核心服务重构" />
      <label for="manage-description">项目简介（可选）</label>
      <textarea id="manage-description" name="description" maxlength="2000" placeholder="说明协作范围">${escape(item?.description ?? "")}</textarea>
      <label for="manage-state">状态</label>
      <select id="manage-state" name="state">
        <option value="active">启用</option>
        <option value="archived">归档</option>
      </select>
      ${folderSession ? '' : '<p class="small muted">当前凭据绑定仓库：' + escape(project.repo) + '。</p>'}
    `;
    if (item?.state) $("manage-state").value = item.state;
  }
  $("manage-dialog").showModal();
}

// Canvas interactions: pure math AABB hit-testing + 120fps rAF 2D Canvas pan/zoom
const wrap = $("graph-wrap");
const tip = $("hover-tip");

function localPoint(e) {
  const r = wrap.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

wrap.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  if (e.target instanceof Element && e.target.closest("button, .empty-card")) return;
  const pt = localPoint(e);
  const hit = hitTestNode(currentGraph, tx, ty, zoom, pt.x, pt.y);
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, tx, ty, moved: false, nodeId: hit?.id ?? null };
  wrap.setPointerCapture(e.pointerId);
});

wrap.addEventListener("pointermove", (e) => {
  if (drag && e.pointerId === drag.id) {
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) > 3) {
      drag.moved = true;
      wrap.classList.add("dragging");
      wrap.classList.remove("hovering");
      if (hoveredNodeId) {
        hoveredNodeId = null;
        tip.hidden = true;
      }
    }
    if (drag.moved) {
      movedByUser = true;
      tx = drag.tx + dx;
      ty = drag.ty + dy;
      schedulePaint();
      return;
    }
  }
  const pt = localPoint(e);
  const hit = hitTestNode(currentGraph, tx, ty, zoom, pt.x, pt.y);
  const nodeId = hit?.id ?? null;
  if (!nodeId) {
    if (hoveredNodeId) {
      hoveredNodeId = null;
      wrap.classList.remove("hovering");
      tip.hidden = true;
      schedulePaint();
    }
    return;
  }
  if (nodeId !== hoveredNodeId) {
    hoveredNodeId = nodeId;
    wrap.classList.add("hovering");
    tip.replaceChildren(
      el("strong", "", hit.label),
      el("div", "tip-sub", `${hit.headerLeft} · ${statusLabels[hit.headerRight] ?? hit.headerRight}`),
      el("div", "tip-sub", hit.footer),
    );
    tip.hidden = false;
    schedulePaint();
  }
  tipX = Math.max(12, Math.min(innerWidth - 330, e.clientX + 14));
  tipY = Math.max(12, Math.min(innerHeight - 120, e.clientY + 14));
  if (!tipRaf) {
    tipRaf = requestAnimationFrame(() => {
      tipRaf = 0;
      tip.style.transform = `translate3d(${tipX}px, ${tipY}px, 0)`;
    });
  }
});

function endDrag(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const { moved, nodeId } = drag;
  drag = null;
  wrap.classList.remove("dragging");
  if (wrap.hasPointerCapture(e.pointerId)) wrap.releasePointerCapture(e.pointerId);
  if (!moved) {
    if (nodeId) selectNode(nodeId);
    else if (drawerState?.mode === "node") closeDrawer();
  }
}
wrap.addEventListener("pointerup", endDrag);
wrap.addEventListener("pointercancel", endDrag);
wrap.addEventListener("pointerleave", () => {
  if (hoveredNodeId) {
    hoveredNodeId = null;
    wrap.classList.remove("hovering");
    tip.hidden = true;
    schedulePaint();
  }
});
wrap.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const pt = localPoint(e);
    // Smooth proportional zoom (trackpad pinch + mouse wheel friendly)
    const clamped = Math.max(-180, Math.min(180, e.deltaY));
    const factor = Math.exp(-clamped * (e.ctrlKey ? 0.008 : 0.0022));
    zoomBy(factor, pt.x, pt.y);
  },
  { passive: false },
);
wrap.addEventListener("dblclick", () => fitCanvas());
wrap.addEventListener("keydown", (e) => {
  const step = e.shiftKey ? 140 : 60;
  switch (e.key) {
    case "ArrowLeft": tx -= step; movedByUser = true; schedulePaint(); break;
    case "ArrowRight": tx += step; movedByUser = true; schedulePaint(); break;
    case "ArrowUp": ty -= step; movedByUser = true; schedulePaint(); break;
    case "ArrowDown": ty += step; movedByUser = true; schedulePaint(); break;
    case "+": case "=": zoomBy(1.2, (cachedWrapW || wrap.clientWidth) / 2, (cachedWrapH || wrap.clientHeight) / 2); break;
    case "-": case "_": zoomBy(1 / 1.2, (cachedWrapW || wrap.clientWidth) / 2, (cachedWrapH || wrap.clientHeight) / 2); break;
    case "0": fitCanvas(); break;
    default: return;
  }
  e.preventDefault();
});

new ResizeObserver((entries) => {
  const entry = entries[0];
  if (entry) {
    cachedWrapW = Math.round(entry.contentRect.width);
    cachedWrapH = Math.round(entry.contentRect.height);
  }
  if (!movedByUser && currentGraph.placed.length) fitCanvas();
  else schedulePaint();
}).observe(wrap);

function toggleFull() {
  isFull = !isFull;
  document.querySelector(".stage-layout").classList.toggle("full", isFull);
  document.body.classList.toggle("fs-lock", isFull);
  $("zoom-full").textContent = isFull ? "退出全屏" : "全屏";
  $("zoom-full").setAttribute("aria-label", isFull ? "退出全屏" : "全屏画板");
  $("zoom-full").title = isFull ? "退出全屏" : "全屏画板";
  requestAnimationFrame(() => fitCanvas());
}

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (e.defaultPrevented || document.querySelector('dialog[open]')) return;
    if (drawerState?.mode === 'stage') backToWork();
    else if (isFull) toggleFull();
    else if (drawerState) closeDrawer();
  }
});

// UI controls wiring
$("zoom-in").addEventListener("click", () => zoomBy(1.2, wrap.clientWidth / 2, wrap.clientHeight / 2));
$("zoom-out").addEventListener("click", () => zoomBy(1 / 1.2, wrap.clientWidth / 2, wrap.clientHeight / 2));
$("zoom-fit").addEventListener("click", () => fitCanvas());
$("zoom-full").addEventListener("click", () => toggleFull());
$("drawer-close").addEventListener("click", () => closeDrawer());
$("refresh").addEventListener("click", () => refresh());
$("project-select").addEventListener("change", (e) => selectProject(e.target.value));
$('open-folder').addEventListener('click', () => { if (folderSession) folderPicker.show(folderSession); });
$("new-project").addEventListener("click", () => openProjectDialog());
$("edit-project").addEventListener("click", () => {
  const target = authMode === "accounts"
    ? activeProjectMeta()
    : project?.projects?.find((p) => p.id === selectedProject);
  if (target) openProjectDialog(target);
});
$("close-manage").addEventListener("click", () => $("manage-dialog").close());
$("canvas-search").addEventListener("input", (e) => {
  canvasSearchQuery = e.target.value;
  updateSearchHighlights(false);
});
$("canvas-search").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    updateSearchHighlights(true);
  }
});
$("filter-member").addEventListener("change", (e) => {
  filterIdentity = e.target.value;
  movedByUser = false;
  renderCanvas(true);
  if (drawerState?.mode === 'node') renderDrawer();
  renderStatusBar();
});
$("filter-module").addEventListener("change", (e) => {
  filterModule = e.target.value;
  movedByUser = false;
  renderCanvas(true);
  if (drawerState?.mode === 'node') renderDrawer();
  renderStatusBar();
});
$("clear-filters").addEventListener("click", () => {
  canvasSearchQuery = "";
  filterIdentity = "";
  filterModule = "";
  $("canvas-search").value = "";
  $("filter-member").value = "";
  $("filter-module").value = "";
  movedByUser = false;
  renderCanvas(true);
  if (drawerState?.mode === 'node') renderDrawer();
  renderStatusBar();
});
document.querySelectorAll("[data-drawer]").forEach((btn) =>
  btn.addEventListener("click", () => openDrawer({ mode: btn.dataset.drawer })),
);

// Accounts-mode auth tab switching
function switchAuthTab(tab) {
  document.querySelectorAll("[data-auth-tab]").forEach((btn) => {
    const active = btn.dataset.authTab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  $("account-login-form").hidden = tab !== "login";
  $("account-register-form").hidden = tab !== "register";
  $("account-reset-form").hidden = tab !== "reset";
}

document.querySelectorAll("[data-auth-tab]").forEach((btn) =>
  btn.addEventListener("click", () => switchAuthTab(btn.dataset.authTab)),
);

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  try {
    await api("/auth/login", { token: $("token").value });
    sessionGeneration++;
    await loadFolderSession();
    $("token").value = "";
    $("message").hidden = true;
    fittedOnce = false;
    movedByUser = false;
    await refresh();
  } catch (error) {
    message(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$("account-login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  try {
    const res = await api("/auth/login", {
      username: $("login-username").value.trim(),
      password: $("login-password").value,
    });
    sessionGeneration++;
    currentUser = res.user;
    csrfToken = res.csrf_token;
    $("login-password").value = "";
    $("message").hidden = true;
    fittedOnce = false;
    movedByUser = false;
    await refresh();
  } catch (error) {
    message(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$("account-register-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  try {
    const res = await api("/auth/register", {
      ticket: $("reg-ticket").value.trim(),
      username: $("reg-username").value.trim(),
      display_name: $("reg-display-name").value.trim(),
      password: $("reg-password").value,
    });
    sessionGeneration++;
    currentUser = res.user;
    csrfToken = res.csrf_token;
    $("reg-ticket").value = "";
    $("reg-password").value = "";
    $("message").hidden = true;
    fittedOnce = false;
    movedByUser = false;
    await refresh();
    message("账号创建成功，欢迎使用 Switchboard！");
  } catch (error) {
    message(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$("account-reset-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  try {
    await api("/auth/reset", {
      ticket: $("reset-ticket").value.trim(),
      new_password: $("reset-password").value,
    });
    $("reset-ticket").value = "";
    $("reset-password").value = "";
    switchAuthTab("login");
    message("密码已重置，旧会话和凭据已全部失效，请使用新密码登录。");
  } catch (error) {
    message(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$("logout").addEventListener("click", async () => {
  try {
    await api("/auth/logout", {});
    clearSession();
  } catch (error) {
    clearSession();
    message(error.message, true);
  }
});

$("manage-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const button = form.querySelector(".primary");
  const data = new FormData(form);
  button.disabled = true;
  try {
    if (authMode === "accounts") {
      const title = String(data.get("title") ?? "").trim();
      const description = String(data.get("description") ?? "").trim();
      const repoRaw = String(data.get("repo") ?? "").trim();
      if (!managing) {
        const created = await api("/api/v1/projects", {
          title,
          description,
          ...(repoRaw ? { repo: repoRaw } : {}),
        });
        $("manage-dialog").close();
        fittedOnce = false;
        movedByUser = false;
        await selectProject(created.project.id);
        message(repoRaw ? "私有项目已创建并绑定仓库，可前往「接入」签发 Agent 凭据。" : "私有项目已创建，请先绑定 Git 仓库再签发 Agent 凭据。");
      } else {
        let currentVersion = managing.version;
        if (title !== managing.title || description !== (managing.description ?? "")) {
          const updated = await api(
            `/api/v1/projects/${encodeURIComponent(managing.id)}`,
            { title, description, expected_version: currentVersion },
            "PATCH",
          );
          currentVersion = updated.project.version;
        }
        if (repoRaw && repoRaw !== (managing.repo_normalized ?? "")) {
          const bound = await api(`/api/v1/projects/${encodeURIComponent(managing.id)}/repository`, {
            repo: repoRaw,
            expected_version: currentVersion,
          });
          currentVersion = bound.project.version;
        }
        const nextState = String(data.get("state") ?? managing.state);
        if (nextState !== managing.state) {
          await api(`/api/v1/projects/${encodeURIComponent(managing.id)}/archive`, {
            state: nextState,
            expected_version: currentVersion,
          });
        }
        $("manage-dialog").close();
        fittedOnce = false;
        movedByUser = false;
        await refresh();
        message("项目设置已更新。");
      }
      return;
    }

    const input = {
      operation: managing ? "update" : "create",
      title: data.get("title"),
      description: data.get("description"),
      state: data.get("state"),
      ...(managing ? { project_id: managing.id, expected_version: managing.version } : {}),
    };
    const fingerprint = JSON.stringify(input);
    if (form.dataset.fingerprint !== fingerprint || !form.dataset.requestId) {
      form.dataset.requestId = newRequestId();
      form.dataset.fingerprint = fingerprint;
    }
    const saved = await api("/api/v1/tools/switchboard_manage_project", { ...input, request_id: form.dataset.requestId });
    $("manage-dialog").close();
    fittedOnce = false;
    movedByUser = false;
    if (!managing && saved?.project?.id) await selectProject(saved.project.id);
    else await refresh();
    message(managing ? "项目已更新。" : "项目已创建，可直接回 Agent 对话开工。");
  } catch (error) {
    message(error.message, true);
  } finally {
    button.disabled = false;
  }
});

async function boot() {
  try {
    const res = await fetch("/auth/mode", { credentials: "same-origin" });
    if (res.ok) {
      const payload = await res.json();
      if (payload?.data?.auth_mode === "accounts") authMode = "accounts";
      foldersEnabled = payload?.data?.solo_workspace === true;
      adminEnabled = payload?.data?.management_console === true;
      decisionCards = payload?.data?.decision_cards === true;
    }
  } catch { /* fall back to local */ }
  applyAuthModeUi();
  await loadFolderSession();
  await refresh(true);
}

void boot();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && project) {
    void refresh(true);
    if (drawerState?.mode === 'stage') void loadStage(drawerState);
    if (drawerState?.mode === 'orchestration') void loadOrchestrationData({ quiet: true });
  }
});
setInterval(() => {
  if ((project || (authMode === "accounts" && currentUser)) && !document.hidden) void refresh(true);
}, 10000);
