import {
  buildCollaborationGraph,
  computeCollisions,
  extractModulePrefix,
  fitGraph,
  isNegativeFinding,
  layoutCollaborationGraph,
  modelLabel,
} from "/graph.js";
import { hitTestNode, renderCanvasFrame } from "/canvas-renderer.js";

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

function clearSession() {
  sessionGeneration++;
  refreshRequest++;
  findingRequest++;
  loading = false;
  project = null;
  selectedProject = "";
  lastAtlasEtag = "";
  drawerState = null;
  lastGraphSignature = "";
  hoveredNodeId = null;
  canvasSearchQuery = "";
  filterIdentity = "";
  filterModule = "";
  searchHighlightIds = new Set();
  lastBuiltFileStats = [];
  if ($("canvas-search")) $("canvas-search").value = "";
  findingChange = "all";
  findingFilter = "all";
  findingData = null;
  changeFindings = null;
  if (isFull) toggleFull();
  $("manage-dialog").close();
  $("drawer-body").replaceChildren();
  $("workspace").hidden = true;
  $("login-screen").hidden = false;
}

async function api(path, body) {
  const generation = sessionGeneration;
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : {},
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json();
  if (generation !== sessionGeneration) throw new Error("登录状态已更新");
  if (response.status === 401) clearSession();
  if (!response.ok) throw new Error(payload.error?.message ?? "暂时无法连接，请稍后重试");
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
    selectedId: drawerState?.mode === "node" ? drawerState.nodeId : null,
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
    sel: drawerState?.mode === "node" ? drawerState.nodeId : "",
    g: (atlas?.goals ?? []).map((g) => `${g.id}:${g.model_name}:${g.version}:${g.progress}:${g.plan_state}`),
    c: (atlas?.changes ?? []).map((c) => `${c.id}:${c.model_name}:${c.version}:${c.status}:${c.claim?.member ?? ""}:${c.claim_state ?? ""}:${c.waiting_for_coordination ? 1 : 0}:${(c.likely_scope ?? []).join(",")}`),
    r: (atlas?.collaboration?.relations ?? []).map((r) => `${r.id}:${r.status}:${r.stale ? 1 : 0}`),
    blockers: (atlas?.changes ?? []).map((c) => c.blocked_reasons),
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
  paintImmediate();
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

  const models = [...new Set(project.changes.map(modelLabel))].sort();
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

function renderCanvas(force = false) {
  const sig = graphSignature(project, findingData?.findings ?? []);
  if (!force && sig === lastGraphSignature) {
    schedulePaint();
    return;
  }
  lastGraphSignature = sig;
  const built = buildCollaborationGraph(project, findingData?.findings ?? [], {
    filterModel: filterIdentity.startsWith("model:") ? filterIdentity.slice(6) : "",
    filterMember: filterIdentity.startsWith("member:") ? filterIdentity.slice(7) : "",
    filterModule,
    selectedNodeId: drawerState?.mode === "node" ? drawerState.nodeId : null,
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
  if (!project.projects.length || !currentGraph.placed.length) {
    emptyBox.hidden = false;
    emptyBox.replaceChildren();
    const card = el("div", "empty-card");
    if (!project.projects.length) {
      card.append(el("h2", "", "先建一个协作项目"));
      card.append(el("p", "", `当前凭据绑定仓库 ${project.repo}。新建项目后，回到编程对话即可开工。`));
      const btn = el("button", "primary", "＋ 新建项目");
      btn.addEventListener("click", () => openProjectDialog());
      card.append(btn);
    } else {
      const activeProj =
        project.projects.find((p) => p.id === selectedProject) ?? project.projects.find((p) => p.state === "active");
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
      const guideBtn = el("button", "secondary compact-btn", "查看 MCP 接入地址");
      guideBtn.addEventListener("click", () => openDrawer({ mode: "onboarding" }));
      card.append(guideBtn);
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
  select.replaceChildren();
  for (const [value, label] of [
    ["", "全部项目"],
    ...project.projects.map((p) => [p.id, `${p.title}${p.state === "archived" ? " · 已归档" : ""}`]),
  ]) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    select.append(opt);
  }
  select.value = selectedProject;
  $("edit-project").disabled = !project.projects.some((p) => p.id === selectedProject);
  $("findings-badge").textContent = String((findingData?.findings ?? []).length);

  const r = project.reliability;
  const hasRuntimeAlert =
    (r?.runtimes ?? []).some((rt) => rt.unresponsive) ||
    (r?.pending_updates ?? 0) > 0 ||
    (r?.stop_controls ?? []).some(
      (s) =>
        (project.goals.some((g) => g.id === s.aggregate_id && g.version === s.version) ||
          project.projects.some((p) => p.id === s.aggregate_id && p.version === s.version)) &&
        s.outcome !== "stopped" &&
        s.outcome !== "superseded",
    ) ||
    project.decisions.some((d) => d.status === "needs_input");
  $("runtime-alert-dot").hidden = !hasRuntimeAlert;

  document.querySelectorAll("[data-drawer]").forEach((btn) => {
    btn.classList.toggle("active", drawerState?.mode === btn.dataset.drawer);
  });
}

function selectNode(nodeId) {
  drawerState = { mode: "node", nodeId };
  renderTopbar();
  renderCanvas();
  renderDrawer();
}

function openDrawer(next) {
  if (drawerState && drawerState.mode === next.mode && next.mode !== "node") {
    closeDrawer();
    return;
  }
  drawerState = next;
  renderTopbar();
  schedulePaint();
  renderDrawer();
}

function closeDrawer() {
  const wasNode = drawerState?.mode === "node";
  drawerState = null;
  renderTopbar();
  if (wasNode) renderCanvas();
  else schedulePaint();
  $("drawer").hidden = true;
  document.querySelector(".stage-layout")?.classList.remove("drawer-open");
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
    card.append(el("p", "input-note", "涉及需求边界或信息缺失，请回到对应 Agent 对话澄清。"));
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

function renderDrawer() {
  const drawer = $("drawer");
  const layout = document.querySelector(".stage-layout");
  if (!drawerState || !project) {
    drawer.hidden = true;
    layout?.classList.remove("drawer-open");
    return;
  }
  drawer.hidden = false;
  layout?.classList.add("drawer-open");
  const body = $("drawer-body");
  body.replaceChildren();

  if (drawerState.mode === "onboarding") {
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
    sec.append(el("p", "small muted", `当前凭据绑定仓库：${project.repo}`));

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
        "在编程客户端配置 MCP 地址和各自的 Agent 令牌。客户端通过 model_name 上报模型名，未上报时画板会注明。",
      ),
    );
    body.append(sec);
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

  const headSec = el("section", "drawer-section");
  const badges = el("div", "badge-row");
  const statusKey = c.waiting_for_coordination ?? c.waiting_for_decision ? "waiting" : c.status;
  badges.append(el("span", `badge ${statusKey}`, statusLabels[statusKey] ?? statusKey));
  badges.append(el("span", "badge", modelLabel(c)));
  if (c.lifecycle === "managed" && !c.claim && !["completed", "abandoned"].includes(c.status)) {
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
  renderTopbar();
  renderCanvasNav();
  renderCanvas();
  renderStatusBar();
  renderDrawer();
}

async function fetchFindingsData(params) {
  try {
    const data = await api(`/api/v1/findings?${new URLSearchParams(params)}`);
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

async function selectProject(id) {
  selectedProject = id;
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
  fittedOnce = false;
  movedByUser = false;
  if (drawerState?.mode === "node") drawerState = null;
  document.querySelector(".stage-layout").hidden = true;
  await refresh();
}

async function fetchAtlasConditional(url, ifNoneMatch) {
  const generation = sessionGeneration;
  const headers = ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {};
  const response = await fetch(url, { credentials: "same-origin", headers });
  if (response.status === 304) {
    if (generation !== sessionGeneration) throw new Error("登录状态已更新");
    return { notModified: true, etag: response.headers.get("etag") ?? ifNoneMatch };
  }
  const payload = await response.json();
  if (generation !== sessionGeneration) throw new Error("登录状态已更新");
  if (response.status === 401) clearSession();
  if (!response.ok) throw new Error(payload.error?.message ?? "暂时无法连接，请稍后重试");
  return { notModified: false, data: payload.data, etag: response.headers.get("etag") ?? "" };
}

async function refresh(silent = false) {
  if (silent && (loading || document.activeElement?.closest("form") || $("manage-dialog").open)) return;
  const request = ++refreshRequest;
  const filter = findingRequest;
  loading = true;
  try {
    const atlasUrl = "/api/v1/atlas" + (selectedProject ? `?project_id=${encodeURIComponent(selectedProject)}` : "");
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
        $("connection").textContent = "已连接";
        $("connection-dot").className = "dot online";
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
    $("connection").textContent = findings.error ? "知识读取失败" : "已连接";
    $("connection-dot").className = findings.error ? "dot offline" : "dot online";
    renderAll();
  } catch (error) {
    if (request !== refreshRequest) return;
    if (project) {
      selectedProject = project.selected_project_id ?? "";
      document.querySelector(".stage-layout").hidden = false;
      renderAll();
    }
    $("connection").textContent = "未连接";
    $("connection-dot").className = "dot offline";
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
  $("manage-heading").textContent = item ? "编辑项目" : "新建项目";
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
    <p class="small muted">当前凭据绑定仓库：${escape(project.repo)}。</p>
  `;
  if (item?.state) $("manage-state").value = item.state;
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
    if (isFull) toggleFull();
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
$("new-project").addEventListener("click", () => openProjectDialog());
$("edit-project").addEventListener("click", () =>
  openProjectDialog(project.projects.find((p) => p.id === selectedProject)),
);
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
  renderStatusBar();
});
$("filter-module").addEventListener("change", (e) => {
  filterModule = e.target.value;
  movedByUser = false;
  renderCanvas(true);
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
  renderStatusBar();
});
document.querySelectorAll("[data-drawer]").forEach((btn) =>
  btn.addEventListener("click", () => openDrawer({ mode: btn.dataset.drawer })),
);

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  try {
    await api("/auth/login", { token: $("token").value });
    sessionGeneration++;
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

$("logout").addEventListener("click", async () => {
  try {
    await api("/auth/logout", {});
    clearSession();
  } catch (error) {
    message(error.message, true);
  }
});

$("manage-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const button = form.querySelector(".primary");
  const data = new FormData(form);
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
  button.disabled = true;
  try {
    const saved = await api("/api/v1/tools/preflight_manage_project", { ...input, request_id: form.dataset.requestId });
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

void refresh(true);
setInterval(() => {
  if (project && !document.hidden) void refresh(true);
}, 10000);
