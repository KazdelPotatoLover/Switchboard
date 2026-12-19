import {
  TITLE_LINE_HEIGHT,
  buildCollaborationGraph,
  computeCollisions,
  isNegativeFinding,
  layoutCollaborationGraph,
} from "/graph.js";

const SVG_NS = "http://www.w3.org/2000/svg";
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
let findingError = "";
let findingsLoading = false;
let findingRequest = 0;
let loading = false;
let refreshQueued = false;
let managing = null;
let messageTimer;

// Drawer state: null | { mode: 'node', nodeId } | { mode: 'findings' | 'activity' | 'onboarding' }
let drawerState = null;

// Canvas viewport state (mirrors feysh-bb DagGraph pan/zoom behavior)
const MIN_Z = 0.25;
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
let transformRaf = 0;
let lastZoomPct = "";
let hoveredNodeId = null;
let tipRaf = 0;
let tipX = 0;
let tipY = 0;

function clampZ(z) {
  return Math.max(MIN_Z, Math.min(MAX_Z, z));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  return node;
}

function workLabel(id) {
  const change = project?.changes?.find((c) => c.id === id);
  return change ? `${change.title} · ${id.slice(0, 8)}` : id.slice(0, 8);
}

function reasonLabel(reason) {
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

async function api(path, body) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : {},
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json();
  if (response.status === 401) {
    project = null;
    selectedProject = "";
    drawerState = null;
    lastGraphSignature = "";
    hoveredNodeId = null;
    findingChange = "all";
    findingData = null;
    findingRequest++;
    $("workspace").hidden = true;
    $("login-screen").hidden = false;
  }
  if (!response.ok) throw new Error(payload.error?.message ?? "暂时无法连接，请稍后重试");
  return payload.data;
}

function flushTransform() {
  transformRaf = 0;
  const canvas = $("graph-canvas");
  canvas.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${zoom})`;
  const pct = `${Math.round(zoom * 100)}%`;
  if (pct !== lastZoomPct) {
    lastZoomPct = pct;
    $("zoom-level").textContent = pct;
  }
}

function scheduleTransform() {
  if (!transformRaf) transformRaf = requestAnimationFrame(flushTransform);
}

function applyTransformImmediate() {
  if (transformRaf) {
    cancelAnimationFrame(transformRaf);
    transformRaf = 0;
  }
  flushTransform();
}

function graphSignature(atlas, findings) {
  const neg = (findings ?? []).filter(isNegativeFinding).map((f) => `${f.id}:${f.kind}:${f.feedback?.disposition ?? ""}`);
  return JSON.stringify({
    p: atlas?.projects?.length ?? 0,
    sp: selectedProject,
    g: (atlas?.goals ?? []).map((g) => `${g.id}:${g.version}:${g.progress}:${g.plan_state}`),
    c: (atlas?.changes ?? []).map((c) => `${c.id}:${c.version}:${c.status}:${c.claim?.member ?? ""}:${c.claim_state ?? ""}:${c.waiting_for_coordination ? 1 : 0}:${(c.likely_scope ?? []).join(",")}`),
    r: (atlas?.collaboration?.relations ?? []).map((r) => `${r.id}:${r.status}`),
    u: (atlas?.collaboration?.feedback_uses ?? []).map((u) => `${u.id}:${u.outcome}`),
    d: (atlas?.decisions ?? []).map((d) => `${d.id}:${d.version}:${d.status}`),
    f: neg,
  });
}

function syncSelectionClass() {
  const selectedId = drawerState?.mode === "node" ? drawerState.nodeId : null;
  const prev = $("flow-svg").querySelector("g.node.selected");
  if (prev && prev.dataset.nodeId !== selectedId) prev.classList.remove("selected");
  if (selectedId) {
    const next = $("flow-svg").querySelector(`g.node[data-node-id="${CSS.escape(selectedId)}"]`);
    if (next) next.classList.add("selected");
  }
}

function fitCanvas() {
  const wrap = $("graph-wrap");
  if (!wrap || !currentGraph.placed.length) return;
  const pad = 48;
  const w = Math.max(wrap.clientWidth, 320);
  const h = Math.max(wrap.clientHeight, 260);
  const z = clampZ(Math.min(1, (w - pad) / currentGraph.width, (h - pad - 48) / currentGraph.height));
  zoom = z;
  tx = Math.max(16, (w - currentGraph.width * z) / 2);
  ty = Math.max(24, (h - currentGraph.height * z) / 2);
  movedByUser = false;
  applyTransformImmediate();
}

function zoomBy(factor, cx, cy) {
  movedByUser = true;
  const nz = clampZ(zoom * factor);
  const px = (cx - tx) / zoom;
  const py = (cy - ty) / zoom;
  zoom = nz;
  tx = cx - px * nz;
  ty = cy - py * nz;
  scheduleTransform();
}

function revealNode(node) {
  const wrap = $("graph-wrap");
  if (!wrap || !node) return;
  const w = wrap.clientWidth;
  const h = wrap.clientHeight;
  const left = tx + node.x * zoom;
  const top = ty + node.y * zoom;
  const nw = currentGraph.nodeW * zoom;
  const nh = node.height * zoom;
  if (left < 24 || left + nw > w - 24 || top < 48 || top + nh > h - 48) {
    tx = (w - nw) / 2 - node.x * zoom;
    ty = (h - nh) / 2 - node.y * zoom;
    movedByUser = true;
    scheduleTransform();
  }
}

function renderSvgCanvas(force = false) {
  const sig = graphSignature(project, findingData?.findings ?? []);
  if (!force && sig === lastGraphSignature) {
    syncSelectionClass();
    return;
  }
  lastGraphSignature = sig;
  const built = buildCollaborationGraph(project, findingData?.findings ?? []);
  currentGraph = layoutCollaborationGraph(built);
  nodeById = new Map(currentGraph.placed.map((n) => [n.id, n]));
  const canvas = $("graph-canvas");
  canvas.style.width = `${currentGraph.width}px`;
  canvas.style.height = `${currentGraph.height}px`;
  const svg = $("flow-svg");
  svg.replaceChildren();
  svg.setAttribute("width", String(currentGraph.width));
  svg.setAttribute("height", String(currentGraph.height));
  svg.setAttribute("viewBox", `0 0 ${currentGraph.width} ${currentGraph.height}`);

  // Empty states over subtle grid
  const emptyBox = $("empty-canvas");
  if (!project.projects.length || !currentGraph.placed.length) {
    emptyBox.hidden = false;
    emptyBox.replaceChildren();
    const card = el("div", "empty-card");
    if (!project.projects.length) {
      card.append(el("h2", "", "先建一个协作项目"));
      card.append(el("p", "", `当前凭据绑定仓库 ${project.repo}。新建项目后，直接回到 Antigravity / Codex / dsh 对话开工即可。`));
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
          "不需要在网页填目标或设 ready。直接在你的 Antigravity、Codex 或 dsh 对话里提需求，工作流和碰撞提醒会自动长在这里。",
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
    return;
  }
  emptyBox.hidden = true;

  // Arrow markers
  const defs = svgEl("defs");
  for (const [id, cls] of [
    ["arrow-default", "arrowhead"],
    ["arrow-warn", "arrowhead-warn"],
    ["arrow-bad", "arrowhead-bad"],
    ["arrow-ok", "arrowhead-ok"],
    ["arrow-brand", "arrowhead-brand"],
  ]) {
    const marker = svgEl("marker", {
      id,
      viewBox: "0 0 10 10",
      refX: 9,
      refY: 5,
      markerWidth: 5,
      markerHeight: 5,
      orient: "auto",
    });
    marker.append(svgEl("path", { class: cls, d: "M0 0L10 5L0 10z" }));
    defs.append(marker);
  }
  svg.append(defs);

  // Edges
  const edgeGroup = svgEl("g", { class: "edges-layer" });
  for (const e of currentGraph.edges) {
    const cls = ["edge", e.kind, e.status === "proposed" ? "proposed" : "", e.outcome === "refuted" ? "refuted" : ""]
      .filter(Boolean)
      .join(" ");
    const markerId =
      e.kind === "overlap" || e.kind === "negotiating"
        ? "arrow-warn"
        : e.kind === "pitfall_link"
          ? "arrow-bad"
          : e.kind === "feedback_use"
            ? "arrow-ok"
            : e.kind.startsWith("rel_")
              ? "arrow-brand"
              : "arrow-default";
    const path = svgEl("path", {
      class: cls,
      d: e.path,
      ...(e.kind !== "overlap" && e.kind !== "negotiating" ? { "marker-end": `url(#${markerId})` } : {}),
    });
    edgeGroup.append(path);

    if (e.label) {
      const estW = Math.max(44, e.label.length * 10 + 14);
      const pillCls = `edge-label-bg${e.kind === "overlap" ? " overlap" : e.kind === "pitfall_link" ? " bad" : ""}`;
      edgeGroup.append(
        svgEl("rect", {
          class: pillCls,
          x: e.labelX - estW / 2,
          y: e.labelY - 9,
          width: estW,
          height: 18,
          rx: 9,
        }),
      );
      const labelNode = svgEl("text", {
        class: "edge-label-text",
        x: e.labelX,
        y: e.labelY + 3.5,
        "text-anchor": "middle",
      });
      labelNode.textContent = e.label;
      edgeGroup.append(labelNode);
    }
  }
  svg.append(edgeGroup);

  // Nodes
  const selectedId = drawerState?.mode === "node" ? drawerState.nodeId : null;
  const nodeGroup = svgEl("g", { class: "nodes-layer" });
  for (const n of currentGraph.placed) {
    const g = svgEl("g", {
      class: [
        "node",
        `kind-${n.kind}`,
        `tone-${n.tone}`,
        n.dashed ? "dashed" : "",
        n.hasOverlap ? "has-overlap" : "",
        n.id === selectedId ? "selected" : "",
      ]
        .filter(Boolean)
        .join(" "),
      "data-node-id": n.id,
      role: "button",
      tabindex: "0",
      "aria-label": `${n.headerLeft}: ${n.label}`,
      transform: `translate(${n.x},${n.y})`,
    });

    g.append(svgEl("rect", { width: currentGraph.nodeW, height: n.height }));

    const hl = svgEl("text", { class: "node-head-left", x: 14, y: 21 });
    hl.textContent = n.headerLeft.length > 20 ? `${n.headerLeft.slice(0, 19)}…` : n.headerLeft;
    g.append(hl);

    const hr = svgEl("text", { class: "node-head-right", x: currentGraph.nodeW - 14, y: 21, "text-anchor": "end" });
    hr.textContent = statusLabels[n.headerRight] ?? n.headerRight;
    g.append(hr);

    const title = svgEl("text", { class: "node-title", x: 14, y: 44 });
    n.lines.forEach((line, i) => {
      const tspan = svgEl("tspan", { x: 14, y: 44 + i * TITLE_LINE_HEIGHT });
      tspan.textContent = line;
      title.append(tspan);
    });
    g.append(title);

    g.append(
      svgEl("line", {
        class: "node-divider",
        x1: 14,
        x2: currentGraph.nodeW - 14,
        y1: n.height - 28,
        y2: n.height - 28,
      }),
    );
    const footer = svgEl("text", { class: "node-footer", x: 14, y: n.height - 10 });
    footer.textContent = n.footer.length > 34 ? `${n.footer.slice(0, 33)}…` : n.footer;
    g.append(footer);

    g.addEventListener("focus", () => revealNode(n));
    g.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        selectNode(n.id);
      }
    });
    nodeGroup.append(g);
  }
  svg.append(nodeGroup);

  if (!fittedOnce || !movedByUser) {
    fitCanvas();
    fittedOnce = true;
  } else {
    applyTransformImmediate();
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
  const negCount = (findingData?.findings ?? []).filter(isNegativeFinding).length;
  const negotiating = project.summary.negotiating_decisions ?? 0;

  bar.append(el("span", "status-chip", `进行中 ${project.summary.active_changes} · 完成 ${project.summary.completed_changes}`));
  if (collisions.length) {
    const chip = el("button", "status-chip warn", `⚠ ${collisions.length} 处范围重叠：${collisions[0].file}`);
    chip.type = "button";
    chip.addEventListener("click", () => {
      const firstChange = collisions[0]?.changes?.[0];
      if (firstChange) selectNode(`work:${firstChange.id}`);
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
  syncSelectionClass();
  renderDrawer();
}

function openDrawer(next) {
  if (drawerState && drawerState.mode === next.mode && next.mode !== "node") {
    closeDrawer();
    return;
  }
  drawerState = next;
  renderTopbar();
  syncSelectionClass();
  renderDrawer();
}

function closeDrawer() {
  drawerState = null;
  renderTopbar();
  syncSelectionClass();
  $("drawer").hidden = true;
}

async function copyText(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    message(successMsg);
  } catch {
    message(text);
  }
}

function buildFindingCard(finding) {
  const card = el("article", `finding-card${isNegativeFinding(finding) ? " negative" : ""}`);
  const row = el("div", "badge-row");
  row.append(el("span", `badge${isNegativeFinding(finding) ? " bad" : ""}`, findingLabels[finding.kind] ?? finding.kind));
  if (finding.feedback?.disposition) {
    row.append(el("span", "badge warn", statusLabels[finding.feedback.disposition] ?? finding.feedback.disposition));
  }
  const sourceText = finding.feedback
    ? basisLabels[finding.feedback.basis] ?? "Agent 上报"
    : `置信度 ${Math.round(finding.confidence * 100)}% · Agent 上报`;
  row.append(el("span", "small muted", sourceText));
  card.append(row);

  const content = el("p", "finding-content", finding.content);
  card.append(content);

  if (finding.feedback || finding.conditions) {
    const reasonText = finding.feedback ? finding.feedback.reason ?? "未提供原因" : finding.detail;
    if (reasonText) card.append(el("p", "small", `原因：${reasonText}`));
    const cond = finding.feedback?.conditions ?? finding.conditions;
    if (cond) card.append(el("p", "small muted", `适用条件：${cond}`));
    if (finding.feedback?.head_sha) card.append(el("p", "small muted", `版本：${finding.feedback.head_sha.slice(0, 10)}`));
  }
  if (finding.evidence?.length) {
    card.append(
      el(
        "div",
        "scope-box",
        finding.evidence.map((e) => [e.description, e.command, e.result, e.head_sha?.slice(0, 10)].filter(Boolean).join(" · ")).join(" | "),
      ),
    );
  }
  if (finding.amended_by?.length) {
    card.append(el("p", "small muted", `已有 ${finding.amended_by.length} 条反驳或替代记录（不构成全项目永久禁令）`));
  }
  if (finding.uses?.length) {
    card.append(
      el(
        "p",
        "small",
        `采用记录：${finding.uses.map((u) => `${u.member}：${outcomeLabels[u.outcome] ?? u.outcome}（${u.rationale}）`).join("；")}`,
      ),
    );
  }

  const meta = el("div", "finding-source");
  meta.append(el("strong", "", finding.change_title));
  meta.append(el("span", "", `${finding.member} · ${finding.agent_type}`));
  meta.append(el("time", "", new Date(finding.created_at).toLocaleString("zh-CN")));
  const details = document.createElement("details");
  details.append(el("summary", "", "来源标识"));
  const dl = document.createElement("dl");
  for (const [k, v] of [
    ["Finding", finding.id],
    ["Change", finding.change_id],
    ["Session", finding.session_id],
  ]) {
    dl.append(el("dt", "", k), el("dd", "", v));
  }
  details.append(dl);
  meta.append(details);
  card.append(meta);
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
    card.append(el("p", "small", `已答复：${reviews.map((r) => `${r.member}（${r.stance === "accept" ? "同意" : "异议"}）`).join("；")}`));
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
    box.append(el("h4", "", `${r.member} · ${r.stance === "accept" ? "同意" : "异议"}${opt ? ` · ${opt.label}` : ""}`));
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
  if (!drawerState || !project) {
    drawer.hidden = true;
    return;
  }
  drawer.hidden = false;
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
        "把 MCP 地址与各自 Agent Token 配给 Antigravity / Codex / dsh 后，日常只需直接在原对话里提需求与反馈，无需回网页填表。",
      ),
    );
    body.append(sec);
    return;
  }

  if (drawerState.mode === "findings") {
    $("drawer-title").textContent = "共享知识与踩坑";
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
    body.append(controls);

    const list = el("div", "");
    list.id = "findings";
    list.dataset.state = findingsLoading ? "loading" : findingError ? "error" : findingData ? "ready" : "idle";
    const allItems = findingData?.findings ?? [];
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
    body.append(list);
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
      const member = project.sessions.find((s) => s.id === rt.session_id)?.member ?? rt.session_id.slice(0, 8);
      const state = rt.unresponsive
        ? "心跳中断，执行状态未知"
        : ({ waiting: "等待工作", running: "正在执行", stopped: "已停止", error: "运行异常", budget_exhausted: "达到预算" })[
            rt.state
          ] ?? rt.state;
      rtList.append(el("p", `small${rt.unresponsive ? " blocked" : ""}`, `${member} · ${state}（${rt.pending_updates} 条待确认）`));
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
      const member = project.sessions.find((row) => row.id === s.session_id)?.member ?? s.session_id.slice(0, 8);
      const outcomeText =
        s.outcome === "stopped" ? "适配器报告已停止" : s.outcome === "superseded" ? "旧意图已被替代" : "执行停止尚未确认";
      stopList.append(el("p", `small${s.outcome === "stopped" ? " muted" : " blocked"}`, `停止同步 · ${member}：${outcomeText}`));
    }
    rtSec.append(stopList);
    body.append(rtSec);

    // Recent events
    const evSec = el("section", "drawer-section");
    evSec.append(el("h3", "", "最近动态"));
    for (const e of project.events.slice(0, 15)) {
      const row = el("div", "event-row");
      row.append(document.createTextNode(`${e.actor} ${eventLabels[e.action] ?? e.action}`));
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
    badges.append(el("span", "badge", g.origin_source === "agent_report" ? `对话发起 · ${g.origin_member ?? g.created_by}` : g.created_by));
    badges.append(el("span", `badge ${g.progress}`, statusLabels[g.progress] ?? g.progress));
    sec.append(badges);
    sec.append(el("p", "prewrap", g.objective));
    sec.append(el("h3", "", `验收条件（${g.acceptance.length} 项）`));
    const ul = el("ul", "criteria-list");
    for (const item of g.acceptance) ul.append(el("li", "small", item));
    sec.append(ul);
    body.append(sec);
    return;
  }

  if (node.kind === "pitfall") {
    $("drawer-title").textContent = "否定与踩坑详情";
    body.append(buildFindingCard(node.ref));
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
  badges.append(
    el(
      "span",
      "badge",
      c.lifecycle === "managed"
        ? `执行责任：${c.claim?.member ?? (c.claim_state === "expired" ? "租约已过期" : "未认领")}`
        : `发起：${c.created_by}`,
    ),
  );
  badges.append(el("span", "small muted", `${c.id.slice(0, 8)} · v${c.version}`));
  headSec.append(badges);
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
  const rels = (project.collaboration?.relations ?? []).filter((r) => r.from_change_id === c.id || r.to_change_id === c.id);
  if (rels.length) {
    const relSec = el("section", "drawer-section");
    relSec.append(el("h3", "", "工作关系"));
    for (const r of rels) {
      const peerId = r.from_change_id === c.id ? r.to_change_id : r.from_change_id;
      const item = el("div", "relation-item");
      const rRow = el("div", "badge-row");
      rRow.append(el("strong", "small", relationLabels[r.relation] ?? r.relation));
      rRow.append(el("span", `badge ${r.status}`, relationStatusLabels[r.status] ?? r.status));
      item.append(rRow);
      item.append(el("p", "small", `关联：${workLabel(peerId)}`));
      item.append(el("p", "small muted", `${r.rationale}（${r.member} · Agent 上报）`));
      relSec.append(item);
    }
    body.append(relSec);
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
  renderStatusBar();
  renderSvgCanvas();
  renderDrawer();
}

async function fetchFindingsData() {
  const request = ++findingRequest;
  findingError = "";
  findingsLoading = true;
  const params =
    findingChange && findingChange !== "all"
      ? { scope: "change", change_id: findingChange }
      : selectedProject
        ? { scope: "project", project_id: selectedProject }
        : { scope: "repo" };
  try {
    const data = await api(`/api/v1/findings?${new URLSearchParams(params)}`);
    if (request !== findingRequest) return false;
    if (!Array.isArray(data?.findings)) throw new Error("服务返回的发现数据无效");
    findingData = data;
    return true;
  } catch (error) {
    if (request !== findingRequest) return false;
    findingError = error.message;
    return true;
  } finally {
    if (request === findingRequest) findingsLoading = false;
  }
}

async function refreshFindings() {
  if (drawerState?.mode === "findings") renderDrawer();
  const updated = await fetchFindingsData();
  if (updated && project) renderAll();
}

async function refresh(silent = false) {
  if (loading) {
    if (!silent) refreshQueued = true;
    return;
  }
  if (silent && (document.activeElement?.closest("form") || $("manage-dialog").open)) return;
  loading = true;
  try {
    const atlasUrl = "/api/v1/atlas" + (selectedProject ? `?project_id=${encodeURIComponent(selectedProject)}` : "");
    const [atlas] = await Promise.all([api(atlasUrl), fetchFindingsData()]);
    project = atlas;
    $("workspace").hidden = false;
    $("login-screen").hidden = true;
    $("connection").textContent = "已连接";
    $("connection-dot").className = "dot online";
    renderAll();
  } catch (error) {
    $("connection").textContent = "未连接";
    $("connection-dot").className = "dot offline";
    if (!silent) message(error.message, true);
  } finally {
    loading = false;
    if (refreshQueued) {
      refreshQueued = false;
      await refresh();
    }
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

// Canvas interactions: drag to pan, click node to inspect, wheel to zoom, hover tooltip, keyboard shortcuts
const wrap = $("graph-wrap");
const tip = $("hover-tip");

wrap.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  if (e.target instanceof Element && e.target.closest("button")) return;
  const nodeEl = e.target instanceof Element ? e.target.closest(".node") : null;
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, tx, ty, moved: false, nodeId: nodeEl?.dataset.nodeId ?? null };
  wrap.setPointerCapture(e.pointerId);
});

wrap.addEventListener("pointermove", (e) => {
  if (drag && e.pointerId === drag.id) {
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) > 4) {
      drag.moved = true;
      wrap.classList.add("dragging");
      if (hoveredNodeId) {
        hoveredNodeId = null;
        tip.hidden = true;
      }
    }
    if (drag.moved) {
      movedByUser = true;
      tx = drag.tx + dx;
      ty = drag.ty + dy;
      scheduleTransform();
      return;
    }
  }
  const nodeEl = e.target instanceof Element ? e.target.closest(".node") : null;
  const nodeId = nodeEl?.dataset.nodeId ?? null;
  if (!nodeId) {
    if (hoveredNodeId) {
      hoveredNodeId = null;
      tip.hidden = true;
    }
    return;
  }
  if (nodeId !== hoveredNodeId) {
    const node = nodeById.get(nodeId);
    if (!node) {
      hoveredNodeId = null;
      tip.hidden = true;
      return;
    }
    hoveredNodeId = nodeId;
    tip.replaceChildren(
      el("strong", "", node.label),
      el("div", "tip-sub", `${node.headerLeft} · ${statusLabels[node.headerRight] ?? node.headerRight}`),
      el("div", "tip-sub", node.footer),
    );
    tip.hidden = false;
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
  hoveredNodeId = null;
  tip.hidden = true;
});
wrap.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const r = wrap.getBoundingClientRect();
    zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - r.left, e.clientY - r.top);
  },
  { passive: false },
);
wrap.addEventListener("dblclick", () => fitCanvas());
wrap.addEventListener("keydown", (e) => {
  const step = e.shiftKey ? 140 : 60;
  switch (e.key) {
    case "ArrowLeft": tx -= step; movedByUser = true; scheduleTransform(); break;
    case "ArrowRight": tx += step; movedByUser = true; scheduleTransform(); break;
    case "ArrowUp": ty -= step; movedByUser = true; scheduleTransform(); break;
    case "ArrowDown": ty += step; movedByUser = true; scheduleTransform(); break;
    case "+": case "=": zoomBy(1.2, wrap.clientWidth / 2, wrap.clientHeight / 2); break;
    case "-": case "_": zoomBy(1 / 1.2, wrap.clientWidth / 2, wrap.clientHeight / 2); break;
    case "0": fitCanvas(); break;
    default: return;
  }
  e.preventDefault();
});

new ResizeObserver(() => {
  if (!movedByUser && currentGraph.placed.length) fitCanvas();
}).observe(wrap);

function toggleFull() {
  isFull = !isFull;
  wrap.classList.toggle("full", isFull);
  document.body.classList.toggle("fs-lock", isFull);
  $("zoom-full").textContent = isFull ? "退出全屏" : "全屏";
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
$("project-select").addEventListener("change", async (e) => {
  selectedProject = e.target.value;
  findingChange = "all";
  fittedOnce = false;
  movedByUser = false;
  if (drawerState?.mode === "node") drawerState = null;
  await refresh();
});
$("new-project").addEventListener("click", () => openProjectDialog());
$("edit-project").addEventListener("click", () =>
  openProjectDialog(project.projects.find((p) => p.id === selectedProject)),
);
$("close-manage").addEventListener("click", () => $("manage-dialog").close());
document.querySelectorAll("[data-drawer]").forEach((btn) =>
  btn.addEventListener("click", () => openDrawer({ mode: btn.dataset.drawer })),
);

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  try {
    await api("/auth/login", { token: $("token").value });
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
    project = null;
    selectedProject = "";
    drawerState = null;
    lastGraphSignature = "";
    hoveredNodeId = null;
    findingChange = "all";
    findingRequest++;
    findingData = null;
    $("workspace").hidden = true;
    $("login-screen").hidden = false;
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
    if (!managing && saved?.project?.id) selectedProject = saved.project.id;
    $("manage-dialog").close();
    fittedOnce = false;
    movedByUser = false;
    await refresh();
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
