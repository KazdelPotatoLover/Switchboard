// Pure layout engine for the Preflight multi-agent collaboration canvas.
// Inspired by feysh-bb's layered DAG layout: deterministic columns left-to-right,
// CJK-aware line wrapping, smooth Bézier edges, zero DOM dependencies.

export const NODE_W = 280;
export const NODE_BASE_H = 88;
export const TITLE_LINE_HEIGHT = 18;
export const X_GAP = 128;
export const Y_GAP = 42;
const LABEL_CHARS = 32;
const LABEL_LINES = 3;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const charWidth = (c) => (/^[MWmw@%]$/.test(c) ? 1.8 : /^[A-Z]$/.test(c) ? 1.35 : /^[\x20-\x7e]$/.test(c) ? 1.05 : 2);
const textWidth = (s) => [...graphemes.segment(s)].reduce((sum, { segment }) => sum + charWidth(segment), 0);
const wrapCache = new Map();

export function wrapLines(text, chars = LABEL_CHARS, maxLines = LABEL_LINES) {
  const raw = String(text ?? '');
  const key = `${chars}:${maxLines}:${raw}`;
  const cached = wrapCache.get(key);
  if (cached) return cached;
  const words = raw.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (textWidth(next) <= chars) {
      cur = next;
      continue;
    }
    if (cur) lines.push(cur);
    cur = '';
    let width = 0;
    for (const { segment } of graphemes.segment(w)) {
      const size = charWidth(segment);
      if (cur && width + size > chars) {
        lines.push(cur);
        cur = '';
        width = 0;
      }
      cur += segment;
      width += size;
    }
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    const last = [...graphemes.segment(lines[maxLines - 1])].map(({ segment }) => segment);
    while (last.length && textWidth(last.join('') + '…') > chars) last.pop();
    lines[maxLines - 1] = last.join('') + '…';
  }
  const result = lines.length ? lines : ['(未命名)'];
  if (wrapCache.size > 500) wrapCache.clear();
  wrapCache.set(key, result);
  return result;
}

export function computeCollisions(changes) {
  const active = (changes ?? []).filter((c) => !['completed', 'abandoned'].includes(c.status));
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

export function isNegativeFinding(f) {
  return f.kind === 'user_feedback' || f.kind === 'failed_attempt' || Boolean(f.feedback);
}

function shortScope(scope, overlapSet) {
  if (!scope?.length) return '未声明文件范围';
  const first = scope[0].split('/').slice(-2).join('/');
  const suffix = scope.length > 1 ? ` +${scope.length - 1}` : '';
  const hit = scope.some((p) => overlapSet.has(p));
  return `${hit ? '⚠ ' : ''}${first}${suffix}`;
}

export function buildCollaborationGraph(atlas, findings = []) {
  const goals = atlas?.goals ?? [];
  const changes = atlas?.changes ?? [];
  const relations = atlas?.collaboration?.relations ?? [];
  const feedbackUses = atlas?.collaboration?.feedback_uses ?? [];
  const decisions = atlas?.decisions ?? [];
  const collisions = computeCollisions(changes);
  const overlapFiles = new Set(collisions.map((o) => o.file));

  const nodes = new Map();
  const edges = [];
  const edgeKeys = new Set();

  const addEdge = (from, to, kind, label = '', meta = {}) => {
    if (!from || !to || from === to) return;
    const key = `${kind}:${from}->${to}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ id: key, from, to, kind, label, ...meta });
  };

  // 1. Goal nodes: only show a separate Goal node when it fans out (>=2 works),
  // has 0 works yet, or has a distinct title from its single work. Single-work
  // conversation goals stay collapsed into their Work node to keep the canvas crisp.
  const worksByGoal = new Map();
  for (const c of changes) {
    const list = worksByGoal.get(c.goal_id) ?? [];
    list.push(c);
    worksByGoal.set(c.goal_id, list);
  }
  for (const g of goals) {
    const children = worksByGoal.get(g.id) ?? [];
    if (g.origin_source === 'agent_report' && children.length === 1 && children[0].title === g.title) {
      continue;
    }
    const id = `goal:${g.id}`;
    const origin = g.origin_source === 'agent_report' ? `对话 · ${g.origin_member ?? g.created_by}` : g.created_by;
    const status = g.progress ?? g.plan_state ?? 'ready';
    nodes.set(id, {
      id,
      entityId: g.id,
      kind: 'goal',
      tone: ['paused', 'cancelled', 'archived'].includes(g.plan_state)
        ? 'muted'
        : status === 'reported_completed'
          ? 'ok'
          : status === 'coordinating'
            ? 'warn'
            : 'goal',
      dashed: ['paused', 'cancelled', 'archived'].includes(g.plan_state),
      headerLeft: origin,
      headerRight: status,
      label: g.title,
      footer: `${g.acceptance?.length ?? 0} 项验收 · ${g.task_count ?? 0} 项工作`,
      lines: wrapLines(g.title),
      ref: g,
    });
  }

  // 2. Work / Change nodes
  const changeSet = new Set(changes.map((c) => c.id));
  const changeById = new Map(changes.map((c) => [c.id, c]));
  for (const c of changes) {
    const id = `work:${c.id}`;
    const waiting = Boolean(c.waiting_for_coordination ?? c.waiting_for_decision);
    const blocked = Boolean(c.blocked_reasons?.length) && !['completed', 'abandoned'].includes(c.status);
    const hasOverlap = (c.likely_scope ?? []).some((p) => overlapFiles.has(p)) && !['completed', 'abandoned'].includes(c.status);
    const tone =
      c.status === 'completed'
        ? 'ok'
        : c.status === 'abandoned'
          ? 'muted'
          : waiting || blocked || hasOverlap
            ? 'warn'
            : c.status === 'verifying'
              ? 'violet'
              : 'active';
    const owner = c.claim?.member ?? c.created_by;
    const claimHint =
      c.lifecycle === 'managed'
        ? c.claim
          ? `${owner} 负责`
          : c.claim_state === 'expired'
            ? `${owner} · 租约过期`
            : `${owner} · 未认领`
        : owner;
    nodes.set(id, {
      id,
      entityId: c.id,
      kind: 'work',
      tone,
      dashed: c.status === 'abandoned',
      hasOverlap,
      headerLeft: claimHint,
      headerRight: waiting ? 'waiting' : blocked ? 'blocked' : c.status,
      label: c.title,
      footer: shortScope(c.likely_scope, overlapFiles),
      lines: wrapLines(c.title),
      ref: c,
    });
  }

  // Connect Goal -> root works (works with no dependencies inside current change set)
  for (const c of changes) {
    const deps = (c.dependencies ?? []).map((d) => d.change_id).filter((id) => changeSet.has(id) && id !== c.id);
    for (const depId of deps) {
      addEdge(`work:${depId}`, `work:${c.id}`, 'depends_on', '依赖');
    }
    if (deps.length === 0 && nodes.has(`goal:${c.goal_id}`)) {
      addEdge(`goal:${c.goal_id}`, `work:${c.id}`, 'goal_work', '');
    }
  }

  // 3. Explicit peer relations (deduplicate symmetric confirmed/proposed pairs cleanly)
  const symmetricSeen = new Set();
  for (const r of relations) {
    if (!changeSet.has(r.from_change_id) || !changeSet.has(r.to_change_id)) continue;
    if (r.relation === 'depends_on') {
      addEdge(`work:${r.to_change_id}`, `work:${r.from_change_id}`, 'depends_on', '依赖');
      continue;
    }
    if (r.relation === 'not_related') continue;
    const pairKey =
      r.relation === 'collaborates' || r.relation === 'same_work'
        ? `${r.relation}:${[r.from_change_id, r.to_change_id].sort().join('|')}`
        : `${r.relation}:${r.from_change_id}->${r.to_change_id}`;
    if (symmetricSeen.has(pairKey)) continue;
    symmetricSeen.add(pairKey);
    const labelMap = {
      collaborates: r.status === 'confirmed' ? '协作分工' : '拟协作',
      same_work: r.status === 'confirmed' ? '同一工作' : '疑似重复',
      reuses: '复用结果',
      intentional_parallel: '并行分工',
      related_but_distinct: '相关已区分',
    };
    addEdge(`work:${r.from_change_id}`, `work:${r.to_change_id}`, `rel_${r.relation}`, labelMap[r.relation] ?? r.relation, {
      status: r.status,
      relation: r,
    });
  }

  // 4. Auto-detected file scope overlaps between active works
  const overlapPairFiles = new Map();
  for (const { file, changes: list } of collisions) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const pair = [list[i].id, list[j].id].sort().join('|');
        const arr = overlapPairFiles.get(pair) ?? [];
        arr.push(file);
        overlapPairFiles.set(pair, arr);
      }
    }
  }
  for (const [pair, files] of overlapPairFiles) {
    const [a, b] = pair.split('|');
    const short = files[0].split('/').pop();
    const label = files.length > 1 ? `范围重叠: ${short} +${files.length - 1}` : `范围重叠: ${short}`;
    addEdge(`work:${a}`, `work:${b}`, 'overlap', label, { files });
  }

  // 5. Open negotiating decisions connecting affected works
  for (const d of decisions) {
    if (!['negotiating', 'deferred'].includes(d.status)) continue;
    const req = (d.required_change_ids ?? d.affected_change_ids ?? []).filter((id) => changeSet.has(id));
    for (let i = 0; i + 1 < req.length; i++) {
      addEdge(`work:${req[i]}`, `work:${req[i + 1]}`, 'negotiating', d.status === 'deferred' ? '待隔离' : '协商中', {
        decision: d,
      });
    }
  }

  // 6. Negative knowledge / Pitfall nodes (user rejections & failed attempts)
  const negativeFindings = (findings ?? []).filter((f) => isNegativeFinding(f) && changeSet.has(f.change_id));
  for (const f of negativeFindings.slice(0, 12)) {
    const id = `pitfall:${f.id}`;
    const basis = f.feedback?.basis ?? (f.kind === 'user_feedback' ? 'user_feedback' : 'test_failure');
    const headerLeft = basis === 'user_feedback' ? `用户否定 · ${f.member}` : basis === 'test_failure' ? `失败尝试 · ${f.member}` : `待核实 · ${f.member}`;
    const disposition = f.feedback?.disposition ?? 'failed';
    nodes.set(id, {
      id,
      entityId: f.id,
      kind: 'pitfall',
      tone: 'bad',
      dashed: true,
      parentWorkId: `work:${f.change_id}`,
      headerLeft,
      headerRight: disposition,
      label: f.content,
      footer: f.feedback?.conditions ?? f.conditions ?? '未提供适用条件',
      lines: wrapLines(f.content),
      ref: f,
    });
    addEdge(`work:${f.change_id}`, id, 'pitfall_link', '踩坑/否定');

    for (const u of feedbackUses.filter((item) => item.finding_id === f.id && changeSet.has(item.change_id) && item.change_id !== f.change_id)) {
      const outcomeLabel = { adopted: '已采用', not_applicable: '不适用', retest: '复验', refuted: '已反驳' }[u.outcome] ?? u.outcome;
      addEdge(id, `work:${u.change_id}`, 'feedback_use', outcomeLabel, { outcome: u.outcome, use: u });
    }
  }

  return {
    nodes: [...nodes.values()],
    edges,
    collisions,
    changeById,
  };
}

export function layoutCollaborationGraph({ nodes, edges }) {
  const sized = nodes.map((n) => {
    const lines = n.lines?.length ? n.lines : wrapLines(n.label);
    return { ...n, lines, height: NODE_BASE_H + (lines.length - 1) * TITLE_LINE_HEIGHT };
  });

  // Topological column assignment:
  // col 1 = goals (or root works when no separate goal node), col N+1 = downstream works & pitfalls.
  const hasGoals = sized.some((n) => n.kind === 'goal');
  const rootCol = hasGoals ? 2 : 1;
  const depParents = new Map(sized.map((n) => [n.id, []]));
  for (const e of edges) {
    if (e.kind === 'depends_on' || e.kind === 'goal_work' || e.kind === 'pitfall_link') {
      const list = depParents.get(e.to);
      if (list) list.push(e.from);
    }
  }
  const byId = new Map(sized.map((n) => [n.id, n]));
  const memo = new Map();
  const stack = new Set();

  const colOf = (id) => {
    if (memo.has(id)) return memo.get(id);
    const node = byId.get(id);
    if (!node) return 1;
    if (node.kind === 'goal') {
      memo.set(id, 1);
      return 1;
    }
    if (stack.has(id)) return rootCol;
    stack.add(id);
    const parents = depParents.get(id) ?? [];
    let col = rootCol;
    if (parents.length) {
      let best = 0;
      for (const parentId of parents) best = Math.max(best, colOf(parentId));
      col = best + 1;
    }
    stack.delete(id);
    memo.set(id, col);
    return col;
  };
  for (const n of sized) colOf(n.id);

  const layers = new Map();
  for (const n of sized) {
    const c = memo.get(n.id) ?? 1;
    if (!layers.has(c)) layers.set(c, []);
    layers.get(c).push(n);
  }
  // Stable ordering within each column: work before pitfall, then by id.
  const kindRank = { goal: 0, work: 1, pitfall: 2 };
  for (const list of layers.values()) {
    list.sort((a, b) => (kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9) || a.id.localeCompare(b.id));
  }

  const layerHeight = (list) => list.reduce((sum, n) => sum + n.height, 0) + Math.max(0, list.length - 1) * Y_GAP;
  const tallest = Math.max(0, ...[...layers.values()].map(layerHeight));
  const padX = 36;
  const padY = 36;
  const pos = new Map();

  for (const [col, list] of [...layers.entries()].sort((a, b) => a[0] - b[0])) {
    let y = padY + (tallest - layerHeight(list)) / 2;
    const x = padX + (col - 1) * (NODE_W + X_GAP);
    for (const n of list) {
      pos.set(n.id, { x, y, height: n.height, col });
      y += n.height + Y_GAP;
    }
  }

  let width = 0;
  let height = 0;
  for (const p of pos.values()) {
    width = Math.max(width, p.x + NODE_W);
    height = Math.max(height, p.y + p.height);
  }
  width += padX + 48;
  height += padY + 24;

  // Compute smooth Bézier paths + midpoint label positions.
  let sameColPairIdx = 0;
  const placedEdges = edges
    .map((e) => {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (!a || !b) return null;
      if (a.col === b.col) {
        // Same-column peer edge (e.g. overlap / collaborates / negotiating):
        // connect cleanly between the upper bottom & lower top if adjacent, with horizontal offset per edge so labels never collide!
        const upper = a.y <= b.y ? a : b;
        const lower = a.y <= b.y ? b : a;
        const slot = sameColPairIdx++;
        const xOff = (slot === 0 ? -52 : 52 + (slot - 1) * 44);
        const x1 = upper.x + NODE_W / 2 + xOff;
        const y1 = upper.y + upper.height;
        const x2 = lower.x + NODE_W / 2 + xOff;
        const y2 = lower.y;
        const midY = (y1 + y2) / 2;
        return {
          ...e,
          path: `M${x1},${y1} C${x1},${midY} ${x2},${midY} ${x2},${y2}`,
          labelX: (x1 + x2) / 2,
          labelY: midY,
        };
      }
      const forward = a.col < b.col;
      const x1 = forward ? a.x + NODE_W : a.x;
      const y1 = a.y + a.height / 2;
      const x2 = forward ? b.x : b.x + NODE_W;
      const y2 = b.y + b.height / 2;
      const dx = Math.max(42, Math.abs(x2 - x1) * 0.48);
      const c1x = forward ? x1 + dx : x1 - dx;
      const c2x = forward ? x2 - dx : x2 + dx;
      const labelShift = e.kind === 'feedback_use' ? 12 : -10;
      return {
        ...e,
        path: `M${x1},${y1} C${c1x},${y1} ${c2x},${y2} ${x2},${y2}`,
        labelX: (x1 + x2) / 2,
        labelY: (y1 + y2) / 2 + labelShift,
      };
    })
    .filter(Boolean);

  return {
    placed: sized.map((n) => ({ ...n, ...pos.get(n.id) })),
    edges: placedEdges,
    width: Math.max(width, 400),
    height: Math.max(height, 260),
    nodeW: NODE_W,
  };
}
