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

const labels = {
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
  planned: "待开始",
  active: "进行中",
  waiting_for_decision: "协商中",
  coordinating: "协商中",
  negotiating: "协商中",
  agent_resolved: "Agent 已达成一致",
  deferred: "待隔离处理",
  needs_input: "需澄清边界",
  human_resolved: "历史人工结果",
  reported_completed: "已报告完成",
  waiting: "协商中",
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

const dispositionLabels = {
  rejected: "已否定",
  failed: "尝试失败",
  retracted: "原作者已撤回",
  superseded: "已被替代",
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
  retest: "待重新验证",
  refuted: "已反驳",
};

let selectedProject = "";
let workView = "list";
let managing = null;
let refreshQueued = false;
let project;
let filter = "all";
let findingFilter = "all";
let findingChange = "all";
let findingData;
let findingError = "";
let findingsLoading = false;
let findingRequest = 0;
let loading = false;
let messageTimer;

function textNode(parent, tag, text, className = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = typeof text === "string" ? text : JSON.stringify(text ?? "", null, 2);
  parent.append(node);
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

function riskLabel(code) {
  return (
    {
      responsibility_expired: "执行责任已过期",
      executor_unresponsive: "执行器心跳中断，运行结果未知",
      coordination_pending: "协商尚未解决",
      execution_stop_unknown: "尚未收到停止反馈",
      replan_required: "验收条件变化，需重新同步",
    }[code] ?? reasonLabel(code)
  );
}

function computeCollisions() {
  const active = (project?.changes ?? []).filter((c) => !["completed", "abandoned"].includes(c.status));
  const byFile = new Map();
  for (const c of active) {
    for (const file of c.likely_scope ?? []) {
      const list = byFile.get(file) ?? [];
      list.push(c);
      byFile.set(file, list);
    }
  }
  const overlaps = [];
  for (const [file, list] of byFile) {
    if (list.length >= 2) overlaps.push({ file, changes: list });
  }
  return overlaps;
}

function isNegativeFinding(f) {
  return f.kind === "user_feedback" || f.kind === "failed_attempt" || Boolean(f.feedback);
}

function findingCard(finding) {
  const card = document.createElement("article");
  card.className = `finding${isNegativeFinding(finding) ? " finding-negative" : ""}`;
  const head = document.createElement("div");
  head.className = "finding-head";

  const kind = document.createElement("span");
  kind.className = `badge${finding.kind === "user_feedback" || finding.kind === "failed_attempt" ? " negative" : ""}`;
  kind.textContent = findingLabels[finding.kind] ?? finding.kind;
  head.append(kind);

  if (finding.feedback?.disposition) {
    const disp = document.createElement("span");
    disp.className = "badge waiting";
    disp.textContent = dispositionLabels[finding.feedback.disposition] ?? finding.feedback.disposition;
    head.append(disp);
  }

  const confidence = document.createElement("span");
  confidence.textContent = finding.feedback
    ? basisLabels[finding.feedback.basis] ?? "Agent 上报"
    : `置信度 ${Math.round(finding.confidence * 100)}% · Agent 上报`;
  const time = document.createElement("time");
  time.dateTime = new Date(finding.created_at).toISOString();
  time.textContent = new Date(finding.created_at).toLocaleString("zh-CN");
  head.append(confidence, time);

  const content = document.createElement("p");
  content.className = "finding-content";
  content.textContent = finding.content;

  if (finding.content.length > 320) {
    const expanded = document.createElement("details");
    expanded.className = "finding-long";
    const preview = document.createElement("summary");
    preview.textContent = `${finding.content.slice(0, 160)}… 展开全文`;
    expanded.append(preview, content);
    card.append(head, expanded);
  } else {
    card.append(head, content);
  }

  if (finding.feedback || finding.conditions) {
    const meta = document.createElement("div");
    meta.className = "finding-meta";
    const reasonText = finding.feedback
      ? finding.feedback.reason ?? "未提供原因"
      : finding.detail ?? null;
    if (reasonText) textNode(meta, "p", `原因：${reasonText}`, "small");
    const condText = finding.feedback?.conditions ?? finding.conditions;
    if (condText) textNode(meta, "p", `适用条件：${condText}`, "small muted");
    if (finding.feedback?.head_sha) textNode(meta, "p", `版本：${finding.feedback.head_sha.slice(0, 10)}`, "small muted");
    card.append(meta);
  }

  if (finding.evidence?.length) {
    const ev = document.createElement("div");
    ev.className = "scope";
    ev.textContent = finding.evidence
      .map((e) => [e.description, e.command, e.result, e.head_sha?.slice(0, 10)].filter(Boolean).join(" · "))
      .join(" | ");
    card.append(ev);
  }

  if (finding.amended_by?.length) {
    textNode(card, "p", `已有 ${finding.amended_by.length} 条反驳或替代记录（不代表永久禁令）`, "small muted");
  }
  if (finding.uses?.length) {
    const useSummary = finding.uses
      .map((u) => `${u.member}：${outcomeLabels[u.outcome] ?? u.outcome}（${u.rationale}）`)
      .join("；");
    textNode(card, "p", `采用记录：${useSummary}`, "small");
  }

  const source = document.createElement("div");
  source.className = "finding-source";
  const title = document.createElement("strong");
  title.textContent = finding.change_title;
  const member = document.createElement("span");
  member.textContent = `${finding.member} · ${finding.agent_type}`;
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "来源标识";
  const ids = document.createElement("dl");
  for (const [label, value] of [
    ["Finding", finding.id],
    ["Change", finding.change_id],
    ["Session", finding.session_id],
  ]) {
    const term = document.createElement("dt");
    term.textContent = label;
    const definition = document.createElement("dd");
    definition.textContent = value;
    ids.append(term, definition);
  }
  details.append(summary, ids);
  source.append(title, member, details);
  card.append(source);
  return card;
}

function renderFindings() {
  const allFindings = findingData?.findings ?? [];
  const select = $("findings-change");
  const previousTitle = select.selectedOptions[0]?.textContent;
  const choices = new Map(project.changes.map((c) => [c.id, c.title]));
  for (const f of allFindings) choices.set(f.change_id, f.change_title);
  if (findingChange && findingChange !== "all" && !choices.has(findingChange)) {
    choices.set(findingChange, previousTitle ?? findingChange);
  }
  select.replaceChildren();
  const allLabel = selectedProject ? "当前项目 · 全部发现" : "全仓库 · 最近发现";
  for (const [value, label] of [
    ["all", allLabel],
    ...[...choices].map(([id, title]) => [id, `${title} · ${id.slice(0, 8)}`]),
  ]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    select.append(option);
  }
  select.value = findingChange || "all";

  const visible = findingFilter === "negative" ? allFindings.filter(isNegativeFinding) : allFindings;
  $("finding-count").textContent = String(visible.length);
  $("findings-note").textContent = findingData
    ? `按时间从新到旧展示${findingData.truncated ? `最近 ${findingData.limit} 条` : "全部记录"}。内容与来源均由 Agent 上报，请结合适用条件核实。`
    : "正在同步知识记录…";
  $("findings").dataset.state = findingsLoading ? "loading" : findingError ? "error" : findingData ? "ready" : "idle";
  $("findings").replaceChildren(...visible.map(findingCard));

  if (!visible.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = findingsLoading
      ? "正在读取发现…"
      : findingError
        ? `发现读取失败：${findingError}。可点击刷新重试。`
        : findingFilter === "negative"
          ? "当前范围暂无用户否定或失败尝试记录。"
          : findingChange === "all"
            ? "当前范围尚无共享发现。Agent 踩坑或收到你的否定反馈后会自动记录到这里。"
            : "这项工作尚未共享发现。";
    $("findings").append(empty);
  }
  renderMetrics();
}

async function refreshFindings() {
  const request = ++findingRequest;
  findingData = undefined;
  findingError = "";
  findingsLoading = true;
  renderFindings();
  const params =
    findingChange && findingChange !== "all"
      ? { scope: "change", change_id: findingChange }
      : selectedProject
        ? { scope: "project", project_id: selectedProject }
        : { scope: "repo" };
  try {
    const data = await api(`/api/v1/findings?${new URLSearchParams(params)}`);
    if (request !== findingRequest) return;
    if (!Array.isArray(data?.findings)) throw new Error("服务返回的发现数据无效");
    findingData = data;
  } catch (error) {
    if (request !== findingRequest) return;
    findingError = error.message;
  } finally {
    if (request === findingRequest && project) {
      findingsLoading = false;
      renderFindings();
    }
  }
}

function message(text, error = false) {
  const dialog = document.querySelector("dialog[open]");
  if (error && dialog) {
    let notice = dialog.querySelector(".dialog-error");
    if (!notice) {
      notice = document.createElement("p");
      notice.className = "dialog-error error";
      notice.setAttribute("role", "alert");
      dialog.prepend(notice);
    }
    notice.textContent = text;
    return;
  }
  $("message").textContent = text;
  $("message").className = error ? "error" : "";
  $("message").hidden = false;
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => {
    $("message").hidden = true;
  }, 4500);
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
    project = undefined;
    selectedProject = "";
    findingChange = "all";
    findingData = undefined;
    findingRequest++;
    $("board").hidden = true;
    $("login-panel").hidden = false;
    $("logout").hidden = true;
  }
  if (!response.ok) throw new Error(payload.error?.message ?? "暂时无法连接，请稍后重试");
  return payload.data;
}

function badge(state, customLabel) {
  return `<span class="badge ${escape(state)}">${escape(customLabel ?? labels[state] ?? state)}</span>`;
}

function renderMetrics() {
  if (!project) return;
  const overlaps = computeCollisions();
  const negativeCount = (findingData?.findings ?? []).filter(isNegativeFinding).length;
  $("metrics").innerHTML = [
    ["进行中工作", project.summary.active_changes, ""],
    ["范围重叠", overlaps.length, overlaps.length > 0 ? "attention" : ""],
    ["否定与踩坑", negativeCount, negativeCount > 0 ? "negative-metric" : ""],
    ["已报告完成", project.summary.completed_changes, ""],
  ]
    .map(([label, value, cls]) => `<div class="metric ${cls}"><span>${label}</span><strong>${value}</strong></div>`)
    .join("");
}

function renderCollisions() {
  const overlaps = computeCollisions();
  const box = $("collisions");
  if (!overlaps.length) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.innerHTML = `<strong>范围重叠提示（${overlaps.length} 处声明路径重叠，建议检查分工）</strong><ul>${overlaps
    .map(
      (o) =>
        `<li><code>${escape(o.file)}</code>：${o.changes
          .map((c) => `${escape(c.claim?.member ?? c.created_by)}（${escape(c.title)}）`)
          .join(" / ")}</li>`,
    )
    .join("")}</ul>`;
}

function workCard(c, overlapFiles) {
  const v = c.verification;
  const rawRelations = (project.collaboration?.relations ?? []).filter(
    (r) => r.from_change_id === c.id || r.to_change_id === c.id,
  );
  const seenRel = new Set();
  const relations = rawRelations.filter((r) => {
    const peerId = r.from_change_id === c.id ? r.to_change_id : r.from_change_id;
    const key = `${r.relation}:${peerId}:${r.status}`;
    if (seenRel.has(key)) return false;
    seenRel.add(key);
    return true;
  });
  const ownerLine =
    c.lifecycle === "managed"
      ? `执行责任：${c.claim?.member ?? (c.claim_state === "expired" ? "租约已过期" : "尚未认领")}${
          c.claim ? ` · 至 ${new Date(c.claim.expires_at).toLocaleTimeString("zh-CN")}` : ""
        }`
      : `发起成员：${c.created_by}`;

  const scopeHtml = c.likely_scope.length
    ? `<div class="scope">${c.likely_scope
        .map((p) =>
          overlapFiles.has(p) ? `<span class="overlap-file" title="与同伴声明范围重叠">${escape(p)}</span>` : escape(p),
        )
        .join(" · ")}</div>`
    : "";

  const relChips = relations.length
    ? `<div class="rel-chips">${relations
        .slice(0, 4)
        .map((r) => {
          const peerId = r.from_change_id === c.id ? r.to_change_id : r.from_change_id;
          return `<span class="badge rel-${escape(r.status)}">${escape(relationLabels[r.relation] ?? r.relation)} · ${escape(
            relationStatusLabels[r.status] ?? r.status,
          )} → ${escape(workLabel(peerId))}</span>`;
        })
        .join("")}</div>`
    : "";

  const blockedHtml = c.blocked_reasons?.length
    ? `<p class="small blocked">等待：${c.blocked_reasons.map(reasonLabel).map(escape).join("；")}</p>`
    : "";

  const depsHtml = c.dependencies?.length
    ? `<p class="small muted">依赖：${c.dependencies
        .map((d) => `${escape(d.title)}（${escape(labels[d.status] ?? d.status)}）`)
        .join("；")}</p>`
    : "";

  return `<article class="work">
    <div class="work-title">
      <span>${escape(c.title)}</span>
      ${badge(c.waiting_for_coordination ?? c.waiting_for_decision ? "waiting" : c.status)}
    </div>
    <div class="work-meta">
      <span>${escape(ownerLine)}</span>
      ${c.branch ? `<span>${escape(c.branch)}</span>` : ""}
      <span>${escape(c.id.slice(0, 8))} · v${c.version}</span>
    </div>
    ${blockedHtml}
    ${depsHtml}
    ${scopeHtml}
    ${relChips}
    <details>
      <summary>进展与验证证据</summary>
      <p>${escape(c.summary)}</p>
      ${
        v
          ? `<div class="verification"><strong>${v.result === "passed" ? "✓ 已报告验证通过" : "验证失败"}</strong>
              <div class="scope">${escape(v.command)} · ${escape(v.head_sha.slice(0, 10))}</div>
              <ul>${v.criteria
                .map((r) => `<li>${r.passed ? "✓" : "×"} 条件 ${r.index + 1}：${escape(r.evidence)}</li>`)
                .join("")}</ul>
              ${
                v.isolated_decisions?.length
                  ? `<details><summary>已报告的隔离证据 · ${v.isolated_decisions.length} 项</summary>${v.isolated_decisions
                      .map(
                        (record) =>
                          `<div class="scope">${escape(record.decision_id)}</div><p>措施：${escape(
                            record.mitigation,
                          )}</p><p>证据：${escape(record.evidence)}</p>`,
                      )
                      .join("")}</details>`
                  : ""
              }
            </div>`
          : '<p class="muted">尚未报告验证结果。</p>'
      }
      ${c.pr_url ? `<a href="${escape(c.pr_url)}" target="_blank" rel="noopener noreferrer">查看 Pull Request ↗</a>` : ""}
    </details>
  </article>`;
}

function renderTaskBoard(overlapFiles) {
  $("goals").hidden = workView === "board";
  $("task-board").hidden = workView !== "board";
  if (workView !== "board") {
    $("task-board").replaceChildren();
    return;
  }
  const tasks = project.changes;
  if (!tasks.length) {
    $("task-board").innerHTML =
      '<div class="empty">暂无工作记录。在你的 Antigravity / Codex / dsh 对话中直接提需求，Agent 会自动登记并同步到这里。</div>';
    return;
  }
  const columns = [
    ["blocked", "等待/阻塞"],
    ["probable", "准备中"],
    ["implementing", "进行中"],
    ["verifying", "验证中"],
    ["completed", "已报告完成"],
    ["abandoned", "已放弃"],
  ];
  $("task-board").innerHTML = columns
    .map(([state, title]) => {
      const items = tasks.filter(
        (c) => (c.blocked_reasons?.length && !["completed", "abandoned"].includes(c.status) ? "blocked" : c.status) === state,
      );
      return `<section class="task-column"><h3>${title} · ${items.length}</h3>${
        items
          .map(
            (c) =>
              `<p class="small muted">${escape(project.goals.find((g) => g.id === c.goal_id)?.title ?? "")}</p>${workCard(
                c,
                overlapFiles,
              )}`,
          )
          .join("") || '<p class="muted small">无</p>'
      }</section>`;
    })
    .join("");
}

function renderGoals() {
  const overlapFiles = new Set(computeCollisions().map((o) => o.file));
  if (!project.projects.length) {
    $("goals").hidden = false;
    $("task-board").hidden = true;
    $("goals").innerHTML =
      '<div class="empty">还没有项目。点击上方「＋ 新建项目」建立共享空间，之后直接回到自己的 Agent 对话即可。</div>';
    return;
  }
  if (!project.goals.length) {
    $("goals").hidden = workView === "board";
    $("task-board").hidden = workView !== "board";
    const guidance =
      '<div class="empty">暂无工作记录。直接在 Antigravity、Codex 或 dsh 对话里提需求，已接入的 Agent 会自动登记工作并同步到这里，无需在网页手填目标。</div>';
    $("goals").innerHTML = guidance;
    $("task-board").innerHTML = guidance;
    return;
  }
  renderTaskBoard(overlapFiles);
  $("goals").innerHTML =
    project.goals
      .map((goal) => {
        const all = project.changes.filter((c) => c.goal_id === goal.id);
        const work = all.filter(
          (c) =>
            filter === "all" ||
            (filter === "waiting"
              ? c.waiting_for_coordination ?? c.waiting_for_decision
              : filter === "completed"
                ? c.status === "completed"
                : !["completed", "abandoned"].includes(c.status) &&
                  !(c.waiting_for_coordination ?? c.waiting_for_decision)),
        );
        if (filter !== "all" && !work.length) return "";
        const originTag =
          goal.origin_source === "agent_report"
            ? `<span class="badge origin">对话发起 · ${escape(goal.origin_member ?? goal.created_by)}</span>`
            : `<span class="badge">${escape(goal.created_by)}</span>`;
        return `<article class="goal-card">
          <div class="goal-head">
            <div class="section-heading">
              <h3>${escape(goal.title)}</h3>
              <div class="goal-badges">${originTag}${badge(goal.progress)}</div>
            </div>
            <p>${escape(goal.objective)}</p>
            ${
              goal.risks?.length
                ? `<p class="small blocked">关注：${[...new Set(goal.risks.map((r) => riskLabel(r.code)))]
                    .map(escape)
                    .join("；")}</p>`
                : ""
            }
            <details class="goal-criteria-toggle">
              <summary class="small muted">验收条件（${goal.acceptance.length} 项） · ${all.length} 项工作 · ${escape(
          goal.id.slice(0, 8),
        )}</summary>
              <ul class="criteria">${goal.acceptance.map((a) => `<li>${escape(a)}</li>`).join("")}</ul>
            </details>
          </div>
          ${
            work.length
              ? work.map((c) => workCard(c, overlapFiles)).join("")
              : '<div class="work muted small">尚无登记中的工作记录。</div>'
          }
        </article>`;
      })
      .join("") || '<div class="empty">当前筛选条件下没有工作记录，切换上方筛选查看全部。</div>';
}

function renderRelations() {
  const relations = project.collaboration?.relations ?? [];
  const panel = $("relations-panel");
  if (!relations.length) {
    panel.hidden = true;
    $("relations").replaceChildren();
    return;
  }
  panel.hidden = false;
  $("relation-count").textContent = String(relations.length);
  $("relations").replaceChildren(
    ...relations.map((r) => {
      const card = document.createElement("article");
      card.className = "relation-card";
      const head = textNode(card, "div", "", "section-heading");
      textNode(head, "strong", relationLabels[r.relation] ?? r.relation, "small");
      textNode(head, "span", relationStatusLabels[r.status] ?? r.status, `badge rel-${r.status}`);
      textNode(card, "p", `${workLabel(r.from_change_id)} → ${workLabel(r.to_change_id)}`, "small");
      textNode(card, "p", r.rationale, "small muted");
      textNode(card, "p", `记录者：${r.member} · Agent 上报`, "small muted");
      return card;
    }),
  );
}

function coordinationCard(decision) {
  const card = document.createElement("article");
  card.className = "decision coordination-card";
  card.dataset.decision = decision.id;
  card.dataset.status = decision.status;
  const head = textNode(card, "div", "", "section-heading");
  textNode(head, "h3", decision.question);
  textNode(head, "span", labels[decision.status] ?? "待协商", "badge");
  const reviews = decision.current_reviews ?? [];
  const missing = decision.missing_change_ids ?? [];
  const required = decision.required_change_ids ?? decision.affected_change_ids ?? [];
  textNode(card, "p", `第 ${decision.review_round ?? 1}/${decision.round_limit ?? 3} 轮 · ${reviews.length}/${required.length} 项已答复`, "coordination-progress");
  if (decision.round_deadline_at) textNode(card, "p", `本轮截止：${new Date(decision.round_deadline_at).toLocaleString("zh-CN")}`, "small muted");
  if (reviews.length) textNode(card, "p", `已答复：${reviews.map((r) => `${r.member}（${r.stance === "accept" ? "同意" : "异议"}）`).join("；")}`, "coordination-answered");
  if (missing.length) textNode(card, "p", `待答复：${missing.map(workLabel).join("；")}`, "coordination-missing");
  if (decision.status === "deferred") {
    textNode(
      card,
      "p",
      decision.deferred_reason === "unanswered_timeout"
        ? "本轮等待答复已超时。保留未答复项与证据，隔离争议范围后继续推进。"
        : "已达到协商轮次上限。建议隔离受影响工作、保留分歧与证据，按各自边界继续推进。",
      "isolation-note",
    );
  }
  if (decision.status === "needs_input") {
    textNode(card, "p", "涉及需求边界或信息缺失，请在对应 Agent 对话中澄清；普通技术分歧由 Agent 自行协商。", "input-note");
  }
  if (["agent_resolved", "human_resolved"].includes(decision.status)) {
    const chosen = decision.options.find((o) => o.id === decision.option_id);
    textNode(
      card,
      "div",
      `${decision.status === "agent_resolved" ? "✓ Agent 已达成一致" : "历史人工结果"}${chosen ? `：${chosen.label}` : ""}`,
      "resolved-note",
    );
  }
  if (decision.resolution) textNode(card, "p", decision.resolution, "coordination-resolution");
  const details = document.createElement("details");
  details.className = "coordination-evidence";
  textNode(details, "summary", "查看选项与本轮报告证据");
  textNode(details, "p", decision.context, "context");
  for (const option of decision.options) {
    const item = textNode(details, "div", "", "coordination-option");
    textNode(item, "strong", `${option.label}${option.label === decision.recommendation ? " · 提案建议" : ""}`);
    textNode(item, "p", option.description);
    if (option.pros?.length) textNode(item, "p", `收益：${option.pros.join("；")}`);
    if (option.cons?.length) textNode(item, "p", `取舍：${option.cons.join("；")}`);
  }
  function appendReview(parent, review) {
    const report = textNode(parent, "section", "", "coordination-review");
    const round = review.review_round ?? review.round;
    if (round) textNode(report, "p", `第 ${round} 轮`, "small muted");
    const option = decision.options.find((o) => o.id === review.option_id);
    textNode(report, "h4", `${review.member} · ${review.stance === "accept" ? "同意" : "提出异议"}${option ? ` · ${option.label}` : ""}`);
    textNode(report, "p", workLabel(review.change_id), "small muted");
    textNode(report, "p", review.rationale);
    for (const [key, label] of [
      ["goal_alignment", "目标一致性"],
      ["constraints_check", "约束核查"],
      ["verification", "验证证据"],
    ]) {
      textNode(report, "strong", label);
      textNode(report, "p", review.evidence?.[key], "review-evidence-text");
    }
  }
  for (const review of reviews) appendReview(details, review);
  if (!reviews.length) textNode(details, "p", "本轮尚无 Agent 答复。", "muted");
  if (decision.review_history?.length) {
    const history = document.createElement("details");
    history.className = "coordination-history";
    textNode(history, "summary", "查看历史轮次答复");
    for (const review of decision.review_history) appendReview(history, review);
    details.append(history);
  }
  card.append(details);
  return card;
}

function renderCoordination() {
  const gaps = project.decisions.filter((d) => d.status === "needs_input");
  const items = project.decisions.filter((d) => d.status !== "needs_input");
  $("decision-count").textContent = String(items.filter((d) => d.status === "negotiating").length);
  $("coordination-summary").textContent = items.length
    ? `已达成 ${project.summary.resolved_decisions ?? 0} · 隔离建议 ${project.summary.deferred_decisions ?? 0}`
    : "无待协商事项，各 Agent 可正常推进。";
  $("decisions").replaceChildren(...items.map(coordinationCard));
  $("input-gaps-panel").hidden = gaps.length === 0;
  $("input-gaps").replaceChildren(...gaps.map(coordinationCard));
}

function renderReliability() {
  const r = project.reliability;
  const runtimes = r?.runtimes ?? [];
  const pending = r?.pending_updates ?? 0;
  const unresponsive = runtimes.some((rt) => rt.unresponsive);
  const currentStops =
    r?.stop_controls?.filter(
      (s) =>
        project.goals.some((g) => g.id === s.aggregate_id && g.version === s.version) ||
        project.projects.some((p) => p.id === s.aggregate_id && p.version === s.version),
    ) ?? [];
  const unackedStop = currentStops.some((s) => s.outcome !== "stopped" && s.outcome !== "superseded");
  const needsAttention = unresponsive || unackedStop || pending > 0;

  $("runtime-badge").textContent = unresponsive
    ? "心跳中断"
    : unackedStop
      ? "停止待确认"
      : pending > 0
        ? `${pending} 条待同步`
        : runtimes.length
          ? `${runtimes.length} 个在线`
          : "直接 MCP";
  $("runtime-badge").className = `badge${needsAttention ? " waiting" : ""}`;
  if (needsAttention) $("runtime-details").open = true;

  $("runtime-summary").textContent = r
    ? `${pending} 条更新待处理 · 最早未确认：${r.oldest_unacked_at ? new Date(r.oldest_unacked_at).toLocaleString("zh-CN") : "无"}。心跳仅反映连接在线，不代表正在改代码。`
    : "当前使用直接 HTTP MCP 接入，无后台执行器。";

  $("runtimes").innerHTML =
    runtimes
      .map((runtime) => {
        const member = project.sessions.find((s) => s.id === runtime.session_id)?.member ?? runtime.session_id.slice(0, 8);
        const state = runtime.unresponsive
          ? "心跳中断，执行状态未知"
          : ({ waiting: "等待工作", running: "正在执行", stopped: "已停止", error: "运行异常", budget_exhausted: "已达到预算" })[
              runtime.state
            ] ?? runtime.state;
        return `<article class="runtime-item"><strong>${escape(member)} · ${escape(state)}</strong><span>${
          runtime.pending_updates
        } 条待确认 · ${escape(new Date(runtime.heartbeat_at).toLocaleTimeString("zh-CN"))}</span></article>`;
      })
      .join("") || '<p class="small muted">无受控自动执行器会话。普通对话客户端通过 HTTP MCP 直接读写。</p>';

  $("stop-controls").innerHTML = currentStops
    .map(
      (s) =>
        `<p class="small ${s.outcome === "stopped" ? "muted" : "blocked"}">停止同步 · ${escape(
          project.sessions.find((row) => row.id === s.session_id)?.member ?? s.session_id.slice(0, 8),
        )}：${
          s.outcome === "stopped" ? "适配器报告已停止" : s.outcome === "superseded" ? "旧意图已被替代" : "执行停止尚未确认"
        }${s.observed_at ? ` · ${escape(new Date(s.observed_at).toLocaleTimeString("zh-CN"))}` : ""}</p>`,
    )
    .join("");
}

function options(select, pairs, value = "") {
  select.replaceChildren();
  for (const [id, title] of pairs) {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = title;
    select.append(option);
  }
  select.value = value;
}

function renderProjectBar() {
  options(
    $("project-select"),
    [["", "全部项目"], ...project.projects.map((p) => [p.id, `${p.title}${p.state === "archived" ? " · 已归档" : ""}`])],
    selectedProject,
  );
  const p = project.projects.find((item) => item.id === selectedProject);
  $("edit-project").disabled = !p;
  $("repo").textContent = `仓库 ${project.repo}`;
  if (p?.description) {
    $("project-description").textContent = p.description;
    $("project-description").hidden = false;
  } else {
    $("project-description").hidden = true;
  }

  const mcpUrl = `${location.origin}/mcp`;
  const activeProject = p ?? project.projects.find((item) => item.state === "active");
  const body = $("onboarding-body");
  body.replaceChildren();
  textNode(body, "p", `MCP 地址：${mcpUrl}（当前凭据绑定仓库：${project.repo}）`, "small");
  if (activeProject) {
    const row = document.createElement("div");
    row.className = "copy-row";
    const code = document.createElement("code");
    code.textContent = `project_id=${activeProject.id}`;
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "secondary small-btn";
    copyBtn.textContent = "复制项目 ID";
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(activeProject.id);
        message("已复制项目 ID，可填入 Agent 规则。");
      } catch {
        message(`项目 ID：${activeProject.id}`);
      }
    });
    row.append(code, copyBtn);
    body.append(row);
  } else {
    textNode(body, "p", "先点击「＋ 新建项目」生成项目 ID，再填入各 App 的协作规则。", "small muted");
  }
  textNode(body, "p", "日常无需在网页建目标或设 ready，直接在 Antigravity / Codex / dsh 中说话即可。", "small muted");
}

function render() {
  renderProjectBar();
  renderMetrics();
  renderCollisions();
  renderGoals();
  renderRelations();
  renderCoordination();
  renderReliability();
  renderFindings();
  $("events").innerHTML =
    project.events
      .slice(0, 12)
      .map(
        (e) =>
          `<div class="event">${escape(e.actor)} ${escape(eventLabels[e.action] ?? e.action)}<time>${new Date(
            e.created_at,
          ).toLocaleString("zh-CN")}</time></div>`,
      )
      .join("") || '<p class="muted small">协作动态会在这里出现。</p>';
  $("updated").textContent = `更新于 ${new Date().toLocaleTimeString("zh-CN")}`;
}

async function refresh(silent = false) {
  if (loading) {
    if (!silent) refreshQueued = true;
    return;
  }
  if (silent && (document.activeElement?.closest("form") || $("manage-dialog").open)) return;
  loading = true;
  try {
    project = await api("/api/v1/atlas" + (selectedProject ? `?project_id=${encodeURIComponent(selectedProject)}` : ""));
    $("board").hidden = false;
    $("login-panel").hidden = true;
    $("logout").hidden = false;
    $("connection").textContent = "已连接";
    $("connection-dot").className = "dot online";
    render();
    await refreshFindings();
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
    <textarea id="manage-description" name="description" maxlength="2000" placeholder="说明协作范围或注意事项">${escape(item?.description ?? "")}</textarea>
    <label for="manage-state">状态</label>
    <select id="manage-state" name="state">
      <option value="active">启用</option>
      <option value="archived">归档</option>
    </select>
    <p class="small muted">当前凭据绑定仓库：${escape(project.repo)}。创建后直接回你的 Agent 对话开工，无需配置规划名单。</p>
  `;
  if (item?.state) $("manage-state").value = item.state;
  $("manage-dialog").showModal();
}

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  try {
    await api("/auth/login", { token: $("token").value });
    $("token").value = "";
    $("message").hidden = true;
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
    project = undefined;
    selectedProject = "";
    findingChange = "all";
    findingRequest++;
    findingData = undefined;
    findingError = "";
    $("board").hidden = true;
    $("login-panel").hidden = false;
    $("logout").hidden = true;
    $("connection").textContent = "已退出";
    $("connection-dot").className = "dot";
  } catch (error) {
    message(error.message, true);
  }
});

$("refresh").addEventListener("click", () => refresh());
$("project-select").addEventListener("change", async (e) => {
  selectedProject = e.target.value;
  findingChange = "all";
  await refresh();
});
$("work-view").addEventListener("change", (e) => {
  workView = e.target.value;
  renderGoals();
});
$("findings-change").addEventListener("change", (event) => {
  findingChange = event.target.value;
  void refreshFindings();
});
$("new-project").addEventListener("click", () => openProjectDialog());
$("edit-project").addEventListener("click", () =>
  openProjectDialog(project.projects.find((p) => p.id === selectedProject)),
);
$("close-manage").addEventListener("click", () => $("manage-dialog").close());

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
    await refresh();
    message(managing ? "项目设置已更新。" : "项目已创建，可展开“MCP 接入信息”复制项目 ID。");
  } catch (error) {
    message(error.message, true);
  } finally {
    button.disabled = false;
  }
});

document.querySelectorAll("[data-filter]").forEach((button) =>
  button.addEventListener("click", () => {
    filter = button.dataset.filter;
    document.querySelectorAll("[data-filter]").forEach((b) => b.classList.toggle("active", b === button));
    renderGoals();
  }),
);

document.querySelectorAll("[data-finding-filter]").forEach((button) =>
  button.addEventListener("click", () => {
    findingFilter = button.dataset.findingFilter;
    document.querySelectorAll("[data-finding-filter]").forEach((b) => b.classList.toggle("active", b === button));
    renderFindings();
  }),
);

void refresh(true);
setInterval(() => {
  if (project && !document.hidden) void refresh(true);
}, 10000);
