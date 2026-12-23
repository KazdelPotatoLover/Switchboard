// Pure layout engine for the Switchboard multi-agent collaboration canvas.
// Deterministic left-to-right layered DAG layout, hotspot file hub aggregation
// (linear O(N) edges instead of O(N^2)), alert grading aligned with B1 relations,
// bounded edge/label geometry, CJK-aware line wrapping, zero DOM dependencies.

export const NODE_W = 280;
export const NODE_BASE_H = 88;
export const TITLE_LINE_HEIGHT = 18;
export const X_GAP = 128;
export const Y_GAP = 42;
const LABEL_CHARS = 32;
const LABEL_LINES = 3;
const HUB_THRESHOLD = 3;

// Both the canvas and the admin inbox display the same sanitized decisions.
const replyLabels = new Map([
  ['evidence', '先核查并补齐证据，再按原标准复验'], ['minimal', '保留原目标，采用最小可逆改动'],
  ['revise', '先修订方案并复核，不扩大写入范围'], ['clarify', '先列出仍缺少的业务信息，暂不修改'],
  ['defer', '保留当前候选，暂缓处理'],
]);

export function replyChoices(last, reason) {
  const a = last?.status === 'completed' && last.artifact_summary?.verdict === 'needs_input' ? last.artifact_summary : {};
  const kinds = Array.isArray(a.decision_kinds) ? [...new Set(a.decision_kinds.filter(k => replyLabels.has(k)))] : [];
  let choices = Array.isArray(a.decision_options) ? a.decision_options.filter(o => replyLabels.has(o?.kind) &&
    typeof o.label === 'string' && typeof o.impact === 'string').slice(0, 4) : [];
  if (!choices.length) choices = kinds.slice(0, 4).map(kind => ({ kind, label: replyLabels.get(kind) }));
  const suggested = choices.length >= 2;
  if (!suggested) choices = [/证据|补证|evidence/i.test(reason) ? 'evidence' : 'clarify', 'defer']
    .map(kind => ({ kind, label: replyLabels.get(kind) }));
  return { choices, suggested };
}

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

export function extractModulePrefix(path) {
  const normalized = String(path ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  const idx = normalized.lastIndexOf('/');
  return idx > 0 ? normalized.slice(0, idx) : '(root)';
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

function pairKeyOf(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export function classifyOverlapCoordination(aId, bId, freshRelations, openDecisionPairs) {
  const key = pairKeyOf(aId, bId);
  const rels = freshRelations.filter((r) => pairKeyOf(r.from_change_id, r.to_change_id) === key);
  if (rels.some((r) => r.relation === 'reuses')) return 'reused';
  if (
    rels.some(
      (r) =>
        (r.relation === 'collaborates' && r.status === 'confirmed') ||
        r.relation === 'intentional_parallel' ||
        r.relation === 'related_but_distinct' ||
        r.relation === 'not_related',
    )
  ) {
    return 'coordinated';
  }
  if (
    rels.some((r) => (r.relation === 'collaborates' || r.relation === 'same_work') && r.status === 'proposed') ||
    openDecisionPairs.has(key)
  ) {
    return 'waiting_reply';
  }
  return 'uncoordinated';
}

const COORD_STATE_META = {
  uncoordinated: { icon: '⚠', label: '尚未协调', deescalated: false },
  waiting_reply: { icon: '⏳', label: '等待回应', deescalated: false },
  coordinated: { icon: '✓', label: '已分工', deescalated: true },
  reused: { icon: '↺', label: '已复用', deescalated: true },
};

function shortScope(scope, uncoordOverlapSet, coordOverlapSet) {
  if (!scope?.length) return '未声明文件范围';
  const first = scope[0].split('/').slice(-2).join('/');
  const suffix = scope.length > 1 ? ` +${scope.length - 1}` : '';
  const hitUncoord = scope.some((p) => uncoordOverlapSet.has(p));
  const hitCoord = !hitUncoord && scope.some((p) => coordOverlapSet.has(p));
  return `${hitUncoord ? '⚠ ' : hitCoord ? '✓ ' : ''}${first}${suffix}`;
}

function shortFileName(file) {
  const parts = String(file).split('/');
  return parts.length > 2 ? parts.slice(-2).join('/') : file;
}

// Render only recognized facts. Never infer a proposal from a generic implementing step.
export function orchestrationNotice(run) {
  if (!run) return null;
  if (run.state === 'finalizing') return '等待同步';
  if (run.state === 'waiting_input' && [run.notice,run.waiting_reason].includes('缺少隔离能力')) return '能力不支持';
  if (run.state === 'code_review' && run.notice === '正在补证') return '正在补证';
  if (run.state === 'waiting_input' && run.latest_audit_verdict === 'missing_evidence') return '审计待补证';
  if (run.current_step?.phase === 'testing' && run.current_step.status === 'completed' &&
      run.current_step.overall_passed === true && run.candidate_sha && run.current_step.candidate_sha === run.candidate_sha) return '本地测试通过';
  if (run.state === 'implementing') {
    if (run.proposal_stage === 'awaiting_proposal') return '等待模型返回提案';
    if (run.proposal_stage === 'proposal_validated') return '提案已校验';
    if (run.proposal_stage === 'applying_offline') return '离线应用中';
  }
  return null;
}

export function modelLabel(record) {
  if (record?.orchestration?.model_source === 'unconfirmed') return '模型待确认';
  return record?.model_name?.trim() || '模型未上报';
}

export function boardModels(change) {
  const names = change.orchestration?.participants?.map(p => p.model);
  return names?.length ? names : [modelLabel(change)];
}

export function modelColor(provider, name, dark = false) {
  let hash = 0;
  for (const char of provider + ':' + name) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  const hue = hash % 360;
  // Greens and yellows have higher perceived luminance than blue at equal HSL lightness.
  const bright = hue >= 42 && hue <= 190;
  const lightTone = bright ? '58% 21%' : '54% 30%';
  const darkTone = bright ? '57% 72%' : '79% 83%';
  return 'hsl(' + hue + ' ' + (dark ? darkTone : lightTone) + ')';
}

export function buildCollaborationGraph(atlas, findings = [], options = {}) {
  const allGoals = atlas?.goals ?? [];
  const allChanges = atlas?.changes ?? [];
  const allRelations = atlas?.collaboration?.relations ?? [];
  const feedbackUses = atlas?.collaboration?.feedback_uses ?? [];
  const decisions = atlas?.decisions ?? [];

  const filterMember = options?.filterMember || '';
  const filterModel = options?.filterModel || '';
  const filterModule = options?.filterModule || '';
  const selectedNodeId = options?.selectedNodeId || null;

  // Optional member/module filtering: keep matching works plus their direct dependency neighbors.
  let changes = allChanges;
  if (filterMember || filterModel || filterModule) {
    const directMatch = new Set();
    for (const c of allChanges) {
      const owner = c.claim?.member ?? c.created_by;
      const memberOk = !filterMember || owner === filterMember || c.created_by === filterMember;
      const moduleOk =
        !filterModule || (c.likely_scope ?? []).some((p) => extractModulePrefix(p) === filterModule);
      if (memberOk && moduleOk && (!filterModel || boardModels(c).includes(filterModel))) directMatch.add(c.id);
    }
    const keep = new Set(directMatch);
    const matchedRuns = new Set(allChanges.filter(c => directMatch.has(c.id) && c.orchestration?.id)
      .map(c => c.project_id + ':' + c.orchestration.id));
    for (const c of allChanges) {
      if (filterModel && c.orchestration?.id && matchedRuns.has(c.project_id + ':' + c.orchestration.id)) keep.add(c.id);
      if (directMatch.has(c.id)) {
        for (const d of c.dependencies ?? []) keep.add(d.change_id);
      } else if ((c.dependencies ?? []).some((d) => directMatch.has(d.change_id))) {
        keep.add(c.id);
      }
    }
    changes = allChanges.filter((c) => keep.has(c.id));
  }

  const visibleGoalIds = new Set(changes.map((c) => c.goal_id));
  const goals = filterMember || filterModel || filterModule ? allGoals.filter((g) => visibleGoalIds.has(g.id)) : allGoals;
  const freshRelations = allRelations.filter((r) => !r.stale);

  const openDecisionPairs = new Set();
  for (const d of decisions) {
    if (!['negotiating', 'deferred'].includes(d.status)) continue;
    const req = d.required_change_ids ?? d.affected_change_ids ?? [];
    for (let i = 0; i < req.length; i++) {
      for (let j = i + 1; j < req.length; j++) {
        openDecisionPairs.add(pairKeyOf(req[i], req[j]));
      }
    }
  }

  const collisions = computeCollisions(changes);

  // Classify every overlapping pair and file so coordinated overlaps downgrade loud alerts
  // while preserving the objective overlap fact.
  const pairFiles = new Map();
  const fileStats = new Map();
  const workHasUncoordOverlap = new Set();
  const workHasAnyOverlap = new Set();
  const uncoordOverlapFiles = new Set();
  const coordOverlapFiles = new Set();

  for (const { file, changes: list } of collisions) {
    let uncoordinatedCount = 0;
    let waitingCount = 0;
    let coordinatedCount = 0;
    let reusedCount = 0;
    for (let i = 0; i < list.length; i++) {
      workHasAnyOverlap.add(list[i].id);
      for (let j = i + 1; j < list.length; j++) {
        const aId = list[i].id;
        const bId = list[j].id;
        const state = classifyOverlapCoordination(aId, bId, freshRelations, openDecisionPairs);
        if (state === 'uncoordinated') {
          uncoordinatedCount++;
          workHasUncoordOverlap.add(aId);
          workHasUncoordOverlap.add(bId);
        } else if (state === 'waiting_reply') {
          waitingCount++;
          workHasUncoordOverlap.add(aId);
          workHasUncoordOverlap.add(bId);
        } else if (state === 'reused') {
          reusedCount++;
        } else {
          coordinatedCount++;
        }
        const pk = pairKeyOf(aId, bId);
        const arr = pairFiles.get(pk) ?? [];
        arr.push(file);
        pairFiles.set(pk, arr);
      }
    }
    const worstState =
      uncoordinatedCount > 0
        ? 'uncoordinated'
        : waitingCount > 0
          ? 'waiting_reply'
          : reusedCount > 0 && coordinatedCount === 0
            ? 'reused'
            : 'coordinated';
    if (worstState === 'uncoordinated' || worstState === 'waiting_reply') uncoordOverlapFiles.add(file);
    else coordOverlapFiles.add(file);
    fileStats.set(file, {
      file,
      changes: list,
      uncoordinatedCount,
      waitingCount,
      coordinatedCount,
      reusedCount,
      coordState: worstState,
    });
  }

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

  // 1. Goal nodes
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
    const origin = g.origin_source === 'agent_report' ? `对话 · ${modelLabel(g)}` : g.model_name || g.created_by;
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
    const hasUncoordOverlap = workHasUncoordOverlap.has(c.id) && !['completed', 'abandoned'].includes(c.status);
    const hasAnyOverlap = workHasAnyOverlap.has(c.id) && !['completed', 'abandoned'].includes(c.status);
    const tone =
      c.status === 'completed'
        ? 'ok'
        : c.status === 'abandoned'
          ? 'muted'
          : waiting || blocked || hasUncoordOverlap
            ? 'warn'
            : c.status === 'verifying'
              ? 'violet'
              : 'active';
    let claimHint = modelLabel(c);
    if (c.orchestration?.model_source === 'last_verified') claimHint = '最近 · ' + claimHint;
    const run = c.orchestration;
    const stages = (run?.stages ?? []).map((s, i) => ({
      ...s, id: ['stage', c.id, run.id, encodeURIComponent(s.subtask_id), s.phase].join(':'),
      relation: s.phase === 'repairing' ? 'repair' : i ? 'sequence' : 'start',
    }));
    if (stages.length) claimHint = run.verified_model_count + ' 个模型 · ' + stages.length + ' 个阶段';
    if (!c.orchestration && c.lifecycle === 'managed' && !['completed', 'abandoned'].includes(c.status)) {
      if (c.claim) claimHint += ' 负责';
      else claimHint += c.claim_state === 'expired' ? ' · 租约过期' : ' · 未认领';
    }
    nodes.set(id, {
      id,
      entityId: c.id,
      kind: 'work',
      stages,
      tone,
      dashed: c.status === 'abandoned',
      hasOverlap: hasUncoordOverlap,
      hasCoordinatedOverlap: hasAnyOverlap && !hasUncoordOverlap,
      headerLeft: claimHint,
      headerRight: c.orchestration?.reconnecting ? 'reconnecting' : orchestrationNotice(c.orchestration) ?? c.orchestration?.notice ?? c.orchestration?.state ?? (waiting ? 'waiting' : blocked ? 'blocked' : c.status),
      label: c.title,
      footer: shortScope(c.likely_scope, uncoordOverlapFiles, coordOverlapFiles),
      lines: wrapLines(c.title),
      ref: c,
    });
  }

  // Connect Goal -> root works & real dependencies (always visible)
  for (const c of changes) {
    const deps = (c.dependencies ?? []).map((d) => d.change_id).filter((id) => changeSet.has(id) && id !== c.id);
    for (const depId of deps) {
      addEdge(`work:${depId}`, `work:${c.id}`, 'depends_on', '依赖');
    }
    if (deps.length === 0 && nodes.has(`goal:${c.goal_id}`)) {
      addEdge(`goal:${c.goal_id}`, `work:${c.id}`, 'goal_work', '');
    }
  }

  // 3. Explicit fresh peer relations
  const symmetricSeen = new Set();
  for (const r of freshRelations) {
    if (!changeSet.has(r.from_change_id) || !changeSet.has(r.to_change_id)) continue;
    if (r.relation === 'depends_on') continue;
    if (r.relation === 'not_related') continue;
    const pairKey =
      r.relation === 'collaborates' || r.relation === 'same_work'
        ? `${r.relation}:${pairKeyOf(r.from_change_id, r.to_change_id)}`
        : `${r.relation}:${r.from_change_id}->${r.to_change_id}`;
    if (symmetricSeen.has(pairKey)) continue;
    symmetricSeen.add(pairKey);
    const labelMap = {
      collaborates: r.status === 'confirmed' ? '✓ 已分工' : '⏳ 等待回应',
      same_work: r.status === 'confirmed' ? '⚠ 同一工作' : '⏳ 疑似重复',
      reuses: '↺ 已复用',
      intentional_parallel: '✓ 并行分工',
      related_but_distinct: '✓ 已区分',
    };
    addEdge(`work:${r.from_change_id}`, `work:${r.to_change_id}`, `rel_${r.relation}`, labelMap[r.relation] ?? r.relation, {
      status: r.status,
      relation: r,
    });
  }

  // 4. Auto-detected file scope overlaps:
  //    - Hotspot files (>= HUB_THRESHOLD works): aggregate via a file hub node -> O(N) edges!
  //    - 2-work files: direct overlap edge with graded alert semantics.
  //    - When a work node connected to a hub is selected, expand direct peer edges for ONLY that work.
  const hubbedFiles = new Set();
  for (const { file, changes: list } of collisions) {
    if (list.length < HUB_THRESHOLD) continue;
    hubbedFiles.add(file);
    const stat = fileStats.get(file);
    const meta = COORD_STATE_META[stat.coordState] ?? COORD_STATE_META.uncoordinated;
    const hubId = `hub:${file}`;
    const shortName = shortFileName(file);
    const footerText =
      stat.uncoordinatedCount > 0 || stat.waitingCount > 0
        ? `${list.length} 项工作 · ${stat.uncoordinatedCount + stat.waitingCount} 处待协调`
        : `${list.length} 项工作 · ${meta.label}`;
    nodes.set(hubId, {
      id: hubId,
      entityId: file,
      kind: 'hub',
      tone: meta.deescalated ? 'muted' : 'warn',
      dashed: meta.deescalated,
      hasOverlap: !meta.deescalated,
      headerLeft: '共享热点文件',
      headerRight: stat.coordState,
      label: shortName,
      footer: footerText,
      lines: wrapLines(shortName),
      ref: stat,
    });

    for (const c of list) {
      // Determine this work's worst coordination state with peers on this hotspot file
      let workState = 'coordinated';
      let sawReused = false;
      for (const other of list) {
        if (other.id === c.id) continue;
        const s = classifyOverlapCoordination(c.id, other.id, freshRelations, openDecisionPairs);
        if (s === 'uncoordinated') {
          workState = 'uncoordinated';
          break;
        }
        if (s === 'waiting_reply') workState = 'waiting_reply';
        if (s === 'reused') sawReused = true;
      }
      if (workState === 'coordinated' && sawReused && list.length === 2) workState = 'reused';
      const wMeta = COORD_STATE_META[workState] ?? COORD_STATE_META.uncoordinated;
      addEdge(`work:${c.id}`, hubId, 'overlap', `${wMeta.icon} ${wMeta.label}`, {
        files: [file],
        aggregated: true,
        coordState: workState,
        deescalated: wMeta.deescalated,
      });
    }
  }

  // Pairwise overlap edges for non-hubbed files (<= 2 works)
  const directPairFiles = new Map();
  for (const { file, changes: list } of collisions) {
    if (hubbedFiles.has(file)) continue;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const pk = pairKeyOf(list[i].id, list[j].id);
        const arr = directPairFiles.get(pk) ?? [];
        arr.push(file);
        directPairFiles.set(pk, arr);
      }
    }
  }
  for (const [pk, files] of directPairFiles) {
    const [a, b] = pk.split('|');
    const state = classifyOverlapCoordination(a, b, freshRelations, openDecisionPairs);
    const meta = COORD_STATE_META[state] ?? COORD_STATE_META.uncoordinated;
    const short = files[0].split('/').pop();
    const fileLabel = files.length > 1 ? `${short} +${files.length - 1}` : short;
    addEdge(`work:${a}`, `work:${b}`, 'overlap', `${meta.icon} ${meta.label} · ${fileLabel}`, {
      files,
      aggregated: false,
      coordState: state,
      deescalated: meta.deescalated,
    });
  }

  // Expand direct overlap links for a selected work node (at most N-1 edges, bounded)
  if (selectedNodeId && selectedNodeId.startsWith('work:')) {
    const selChangeId = selectedNodeId.slice(5);
    if (changeSet.has(selChangeId)) {
      const peerExpanded = new Map();
      for (const { file, changes: list } of collisions) {
        if (!hubbedFiles.has(file)) continue;
        if (!list.some((c) => c.id === selChangeId)) continue;
        for (const peer of list) {
          if (peer.id === selChangeId) continue;
          const arr = peerExpanded.get(peer.id) ?? [];
          arr.push(file);
          peerExpanded.set(peer.id, arr);
        }
      }
      let expandedCount = 0;
      for (const [peerId, files] of peerExpanded) {
        if (expandedCount >= 12) break;
        const state = classifyOverlapCoordination(selChangeId, peerId, freshRelations, openDecisionPairs);
        const meta = COORD_STATE_META[state] ?? COORD_STATE_META.uncoordinated;
        addEdge(`work:${selChangeId}`, `work:${peerId}`, 'overlap_detail', `${meta.icon} ${meta.label}`, {
          files,
          coordState: state,
          deescalated: meta.deescalated,
        });
        expandedCount++;
      }
    }
  }

  // 5. Open negotiating decisions connecting affected works
  for (const d of decisions) {
    if (!['negotiating', 'deferred'].includes(d.status)) continue;
    const req = (d.required_change_ids ?? d.affected_change_ids ?? []).filter((id) => changeSet.has(id));
    for (let i = 0; i + 1 < req.length; i++) {
      addEdge(`work:${req[i]}`, `work:${req[i + 1]}`, 'negotiating', d.status === 'deferred' ? '待隔离' : '⏳ 协商中', {
        decision: d,
      });
    }
  }

  // 6. Negative knowledge / Pitfall nodes (user rejections & failed attempts)
  const negativeFindings = (findings ?? []).filter((f) => isNegativeFinding(f) && changeSet.has(f.change_id));
  for (const f of negativeFindings.slice(0, 12)) {
    const id = `pitfall:${f.id}`;
    const basis = f.feedback?.basis ?? (f.kind === 'user_feedback' ? 'user_feedback' : 'test_failure');
    const headerLeft = basis === 'user_feedback' ? `用户否定 · ${modelLabel(f)}` : basis === 'test_failure' ? `失败尝试 · ${modelLabel(f)}` : `待核实 · ${modelLabel(f)}`;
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
      const outcomeLabel = { adopted: '✓ 已采用', not_applicable: '不适用', retest: '待复验', refuted: '已反驳' }[u.outcome] ?? u.outcome;
      addEdge(id, `work:${u.change_id}`, 'feedback_use', outcomeLabel, { outcome: u.outcome, use: u });
    }
  }

  return {
    nodes: [...nodes.values()],
    edges,
    collisions,
    fileStats: [...fileStats.values()],
    changeById,
  };
}

export function layoutCollaborationGraph({ nodes, edges }) {
  const sized = nodes.map((n) => {
    const lines = n.lines?.length ? n.lines : wrapLines(n.label);
    return { ...n, lines, height: NODE_BASE_H + (lines.length - 1) * TITLE_LINE_HEIGHT };
  });

  // Topological column assignment:
  // col 1 = goals (or root works when no separate goal node),
  // col N+1 = downstream works, pitfalls, and hotspot file hubs.
  const hasGoals = sized.some((n) => n.kind === 'goal');
  const rootCol = hasGoals ? 2 : 1;
  const depParents = new Map(sized.map((n) => [n.id, []]));
  for (const e of edges) {
    if (
      e.kind === 'depends_on' ||
      e.kind === 'goal_work' ||
      e.kind === 'pitfall_link' ||
      (e.kind === 'overlap' && e.aggregated)
    ) {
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
  const kindRank = { goal: 0, work: 1, hub: 2, pitfall: 3 };
  for (const list of layers.values()) {
    list.sort((a, b) => (kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9) || a.id.localeCompare(b.id));
  }

  const layerHeight = (list) => list.reduce((sum, n) => sum + n.height, 0) + Math.max(0, list.length - 1) * Y_GAP;
  const tallest = Math.max(0, ...[...layers.values()].map(layerHeight));
  const padX = 48;
  const padY = 42;
  const pos = new Map();

  for (const [col, list] of [...layers.entries()].sort((a, b) => a[0] - b[0])) {
    let y = padY + (tallest - layerHeight(list)) / 2;
    const x = padX + (col - 1) * (NODE_W + X_GAP);
    for (const n of list) {
      pos.set(n.id, { x, y, height: n.height, col });
      y += n.height + Y_GAP;
    }
  }

  // Route edges with endpoints strictly attached to actual card edges and bounded lanes.
  const sameColCount = new Map();
  const rawPlacedEdges = edges
    .map((e) => {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (!a || !b) return null;
      if (a.col === b.col) {
        const upper = a.y <= b.y ? a : b;
        const lower = a.y <= b.y ? b : a;
        const slot = sameColCount.get(a.col) ?? 0;
        sameColCount.set(a.col, slot + 1);
        const onRight = slot % 2 === 0;
        const lane = Math.min(3, Math.floor(slot / 2));
        const bulge = 28 + lane * 18;
        const x1 = onRight ? upper.x + NODE_W : upper.x;
        const y1 = upper.y + upper.height / 2;
        const x2 = onRight ? lower.x + NODE_W : lower.x;
        const y2 = lower.y + lower.height / 2;
        const cx = onRight ? x1 + bulge : x1 - bulge;
        const midY = (y1 + y2) / 2;
        return {
          ...e,
          x1,
          y1,
          c1x: cx,
          c1y: y1,
          c2x: cx,
          c2y: y2,
          x2,
          y2,
          labelX: onRight ? x1 + bulge * 0.78 : x1 - bulge * 0.78,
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
        x1,
        y1,
        c1x,
        c1y: y1,
        c2x,
        c2y: y2,
        x2,
        y2,
        labelX: (x1 + x2) / 2,
        labelY: (y1 + y2) / 2 + labelShift,
      };
    })
    .filter(Boolean);

  // Compute exact bounding box covering ALL nodes, endpoints, Bézier control points, and edge labels.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pos.values()) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x + NODE_W > maxX) maxX = p.x + NODE_W;
    if (p.y + p.height > maxY) maxY = p.y + p.height;
  }
  for (const e of rawPlacedEdges) {
    const labelHalfW = e.label ? Math.max(24, textWidth(e.label) * 3.4 + 12) : 0;
    const labelHalfH = e.label ? 12 : 0;
    minX = Math.min(minX, e.x1, e.x2, e.c1x, e.c2x, e.labelX - labelHalfW);
    maxX = Math.max(maxX, e.x1, e.x2, e.c1x, e.c2x, e.labelX + labelHalfW);
    minY = Math.min(minY, e.y1, e.y2, e.c1y, e.c2y, e.labelY - labelHalfH);
    maxY = Math.max(maxY, e.y1, e.y2, e.c1y, e.c2y, e.labelY + labelHalfH);
  }

  const shiftX = Number.isFinite(minX) && minX < padX ? padX - minX : 0;
  const shiftY = Number.isFinite(minY) && minY < padY ? padY - minY : 0;

  const placedNodes = sized.map((n) => {
    const p = pos.get(n.id);
    return { ...n, ...p, x: p.x + shiftX, y: p.y + shiftY };
  });

  const placedEdges = rawPlacedEdges.map((e) => {
    const x1 = e.x1 + shiftX;
    const y1 = e.y1 + shiftY;
    const c1x = e.c1x + shiftX;
    const c1y = e.c1y + shiftY;
    const c2x = e.c2x + shiftX;
    const c2y = e.c2y + shiftY;
    const x2 = e.x2 + shiftX;
    const y2 = e.y2 + shiftY;
    const labelX = e.labelX + shiftX;
    const labelY = e.labelY + shiftY;
    return {
      ...e,
      x1,
      y1,
      c1x,
      c1y,
      c2x,
      c2y,
      x2,
      y2,
      labelX,
      labelY,
      path: `M${x1},${y1} C${c1x},${c1y} ${c2x},${c2y} ${x2},${y2}`,
    };
  });

  const width = Number.isFinite(maxX) ? Math.max(400, Math.ceil(maxX + shiftX + padX)) : 400;
  const height = Number.isFinite(maxY) ? Math.max(260, Math.ceil(maxY + shiftY + padY)) : 260;

  return {
    placed: placedNodes,
    edges: placedEdges,
    width,
    height,
    nodeW: NODE_W,
  };
}

/** Fit the entire layout, reserving space for the canvas controls. */
export function fitGraph(graph, width, height) {
  const zoom = Math.min(1, Math.max(1, width - 48) / graph.width, Math.max(1, height - 96) / graph.height);
  return { zoom, tx: (width - graph.width * zoom) / 2, ty: (height - graph.height * zoom) / 2 };
}
