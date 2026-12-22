// High-FPS HiDPI HTML5 2D Canvas renderer & O(N) AABB hit-tester for Switchboard.
// Zero SVG DOM overhead, zero browser hit-test lag during high-frequency drag/zoom,
// with viewport culling and world-locked panning dot grid.

import { TITLE_LINE_HEIGHT, modelColor } from "/graph.js";

const FONT_UI = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif';
const FONT_MONO = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

const TONES = {
  goal: { fill: "#ffffff", stroke: "#344054", headLeft: "#344054", headRight: "#667085" },
  active: { fill: "#eff4ff", stroke: "#2563c9", headLeft: "#1d4ed8", headRight: "#2563c9" },
  violet: { fill: "#f1edfc", stroke: "#6d4bc9", headLeft: "#5b21b6", headRight: "#6d4bc9" },
  ok: { fill: "#ecfdf3", stroke: "#12b76a", headLeft: "#027a48", headRight: "#027a48" },
  warn: { fill: "#fff9e6", stroke: "#d99a00", headLeft: "#7a4d00", headRight: "#7a4d00" },
  bad: { fill: "#fef3f2", stroke: "#f04438", headLeft: "#b42318", headRight: "#b42318" },
  muted: { fill: "#f2f4f7", stroke: "#98a2b3", headLeft: "#475467", headRight: "#667085" },
};

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, r);
  } else {
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }
}

function edgeStyle(e) {
  if (e.kind === "goal_work") return { stroke: "#cbd5e1", width: 1.5, dash: [5, 4], arrow: true };
  if (e.kind === "depends_on") return { stroke: "#475467", width: 2, dash: [], arrow: true };
  if (e.kind === "overlap" || e.kind === "overlap_detail") {
    if (e.deescalated) {
      return { stroke: "#64748b", width: 1.4, dash: [4, 4], arrow: false, pillFill: "#f8fafc", pillStroke: "#cbd5e1" };
    }
    return {
      stroke: "#d99a00",
      width: e.kind === "overlap_detail" ? 2.4 : 2.1,
      dash: [6, 4],
      arrow: false,
      pillFill: "#fff9e6",
      pillStroke: "#f6d36b",
    };
  }
  if (e.kind === "negotiating") return { stroke: "#d99a00", width: 1.8, dash: [3, 3], arrow: false, pillFill: "#fff9e6", pillStroke: "#f6d36b" };
  if (e.kind === "pitfall_link") return { stroke: "#f04438", width: 1.6, dash: [4, 3], arrow: true, pillFill: "#fef3f2", pillStroke: "#fecdca" };
  if (e.kind === "feedback_use") {
    return e.outcome === "refuted"
      ? { stroke: "#6d4bc9", width: 1.8, dash: [4, 3], arrow: true }
      : { stroke: "#12b76a", width: 1.8, dash: [], arrow: true };
  }
  if (e.kind.startsWith("rel_")) {
    return { stroke: "#166e55", width: 1.8, dash: e.status === "proposed" ? [5, 4] : [], arrow: true };
  }
  return { stroke: "#98a2b3", width: 1.5, dash: [], arrow: true };
}

function drawArrowhead(ctx, x, y, dx, dy, color) {
  const len = Math.hypot(dx, dy);
  if (len < 0.001) return;
  const ux = dx / len;
  const uy = dy / len;
  const size = 7;
  const backX = x - ux * size;
  const backY = y - uy * size;
  const perpX = -uy * (size * 0.55);
  const perpY = ux * (size * 0.55);
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(backX + perpX, backY + perpY);
  ctx.lineTo(backX - perpX, backY - perpY);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

function drawDotGrid(ctx, viewW, viewH, tx, ty, zoom) {
  let step = 24 * zoom;
  while (step < 14) step *= 2;
  while (step > 64) step /= 2;
  const startX = ((tx % step) + step) % step;
  const startY = ((ty % step) + step) % step;
  const radius = zoom < 0.5 ? 0.9 : 1.15;
  ctx.fillStyle = "#cfd8e3";
  ctx.beginPath();
  for (let x = startX; x < viewW; x += step) {
    for (let y = startY; y < viewH; y += step) {
      ctx.moveTo(x + radius, y);
      ctx.arc(x, y, radius, 0, Math.PI * 2);
    }
  }
  ctx.fill();
}

export function hitTestNode(graph, tx, ty, zoom, screenX, screenY) {
  const nodes = graph?.placed;
  if (!nodes?.length) return null;
  const wx = (screenX - tx) / zoom;
  const wy = (screenY - ty) / zoom;
  const w = graph.nodeW;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    if (wx >= n.x && wx <= n.x + w && wy >= n.y && wy <= n.y + n.height) return n;
  }
  return null;
}

function fitHeader(ctx, label, width) {
  if (ctx.measureText(label).width <= width) return label;
  const chars = Array.from(label);
  let lo = 0, hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(chars.slice(0, mid).join("") + "…").width <= width) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join("") + "…";
}

export function renderCanvasFrame(canvas, state) {
  const { graph, tx, ty, zoom, selectedId, hoveredId, highlightIds, statusLabels, viewW, viewH } = state;
  if (!canvas || viewW <= 0 || viewH <= 0) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const targetW = Math.round(viewW * dpr);
  const targetH = Math.round(viewH * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#f8fafc";
  ctx.fillRect(0, 0, viewW, viewH);

  drawDotGrid(ctx, viewW, viewH, tx, ty, zoom);

  if (!graph?.placed?.length) return;

  // Viewport bounds in world space for culling
  const pad = 120;
  const visLeft = (-tx - pad) / zoom;
  const visTop = (-ty - pad) / zoom;
  const visRight = (viewW - tx + pad) / zoom;
  const visBottom = (viewH - ty + pad) / zoom;

  ctx.save();
  ctx.translate(tx, ty);
  ctx.scale(zoom, zoom);

  // 1. Edges
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const e of graph.edges) {
    const minX = Math.min(e.x1, e.x2, e.c1x, e.c2x);
    const maxX = Math.max(e.x1, e.x2, e.c1x, e.c2x);
    const minY = Math.min(e.y1, e.y2, e.c1y, e.c2y);
    const maxY = Math.max(e.y1, e.y2, e.c1y, e.c2y);
    if (maxX < visLeft || minX > visRight || maxY < visTop || minY > visBottom) continue;

    const st = edgeStyle(e);
    ctx.beginPath();
    ctx.moveTo(e.x1, e.y1);
    ctx.bezierCurveTo(e.c1x, e.c1y, e.c2x, e.c2y, e.x2, e.y2);
    ctx.strokeStyle = st.stroke;
    ctx.lineWidth = st.width;
    ctx.setLineDash(st.dash);
    ctx.stroke();
    ctx.setLineDash([]);

    if (st.arrow) {
      let dx = e.x2 - e.c2x;
      let dy = e.y2 - e.c2y;
      if (Math.hypot(dx, dy) < 0.01) {
        dx = e.x2 - e.x1;
        dy = e.y2 - e.y1;
      }
      drawArrowhead(ctx, e.x2, e.y2, dx, dy, st.stroke);
    }

    if (e.label && zoom >= 0.45) {
      ctx.font = `500 10px ${FONT_UI}`;
      const textW = ctx.measureText(e.label).width;
      const pillW = Math.max(42, textW + 14);
      const pillH = 18;
      drawRoundedRect(ctx, e.labelX - pillW / 2, e.labelY - pillH / 2, pillW, pillH, 9);
      ctx.fillStyle = st.pillFill ?? "rgba(255, 255, 255, 0.96)";
      ctx.fill();
      ctx.strokeStyle = st.pillStroke ?? "#e4e7ec";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = "#344054";
      ctx.fillText(e.label, e.labelX, e.labelY + 0.5);
    }
  }

  // 2. Nodes
  const nodeW = graph.nodeW;
  const hasSearchHighlight = highlightIds && highlightIds.size > 0;
  for (const n of graph.placed) {
    if (n.x + nodeW < visLeft || n.x > visRight || n.y + n.height < visTop || n.y > visBottom) continue;
    const tone = TONES[n.tone] ?? TONES.goal;
    const selected = n.id === selectedId;
    const hovered = n.id === hoveredId;
    const matched = hasSearchHighlight && highlightIds.has(n.id);
    const dimmed = hasSearchHighlight && !matched && !selected;

    if (dimmed) ctx.globalAlpha = 0.35;

    // Selection or search-match halo ring (pure vector stroke, 0 filter cost!)
    if (selected || matched) {
      drawRoundedRect(ctx, n.x - 3, n.y - 3, nodeW + 6, n.height + 6, 13);
      ctx.strokeStyle = selected ? "rgba(22, 110, 85, 0.34)" : "rgba(37, 99, 201, 0.32)";
      ctx.lineWidth = 3;
      ctx.stroke();
    }

    drawRoundedRect(ctx, n.x, n.y, nodeW, n.height, n.kind === "hub" ? 16 : 10);
    ctx.fillStyle = tone.fill;
    ctx.fill();
    ctx.strokeStyle = selected ? "#166e55" : matched ? "#2563c9" : tone.stroke;
    ctx.lineWidth = selected ? 2.4 : hovered || matched ? 2 : 1.5;
    if (n.dashed) ctx.setLineDash([6, 4]);
    ctx.stroke();
    ctx.setLineDash([]);

    // Text omitted at extreme zoom-out for crispness + speed
    if (zoom < 0.28) {
      ctx.globalAlpha = 1;
      continue;
    }

    ctx.textBaseline = "alphabetic";
    // Reserve the measured status width so full model IDs fit when space permits.
    ctx.textAlign = "right";
    ctx.font = `600 10.5px ${FONT_UI}`;
    ctx.fillStyle = tone.headRight;
    const status = statusLabels[n.headerRight] ?? n.headerRight;
    const available = nodeW - 38 - ctx.measureText(status).width;
    ctx.fillText(status, n.x + nodeW - 14, n.y + 21);

    ctx.textAlign = "left";
    ctx.font = `600 11px ${FONT_UI}`;
    ctx.fillStyle = tone.headLeft;
    const label = n.kind === "hub" ? `◈ ${n.headerLeft}` : n.headerLeft;
    ctx.fillText(fitHeader(ctx, label, available), n.x + 14, n.y + 21);

    // Title lines
    ctx.textAlign = "left";
    ctx.font = `600 13px ${FONT_UI}`;
    ctx.fillStyle = "#101828";
    for (let i = 0; i < n.lines.length; i++) {
      ctx.fillText(n.lines[i], n.x + 14, n.y + 44 + i * TITLE_LINE_HEIGHT);
    }

    // Divider
    ctx.beginPath();
    ctx.moveTo(n.x + 14, n.y + n.height - 28);
    ctx.lineTo(n.x + nodeW - 14, n.y + n.height - 28);
    ctx.strokeStyle = "rgba(208, 213, 221, 0.7)";
    ctx.lineWidth = 1;
    ctx.stroke();

    // Footer
    ctx.font = n.hasOverlap ? `600 11px ${FONT_MONO}` : `400 11px ${FONT_MONO}`;
    ctx.fillStyle = n.hasOverlap ? "#7a4d00" : "#667085";
    const participants = n.ref?.orchestration?.participants ?? [];
    if (participants.length) {
      let x = n.x + 14;
      for (const p of participants.slice(0, 3)) {
        ctx.fillStyle = modelColor(p.provider_id, p.model);
        const width = (nodeW - 28) / Math.min(3, participants.length);
        ctx.fillText(fitHeader(ctx, p.model, width - 6), x, n.y + n.height - 10);
        x += width;
      }
    } else {
      ctx.fillText(fitHeader(ctx, n.footer, nodeW - 28), n.x + 14, n.y + n.height - 10);
    }
    ctx.globalAlpha = 1;
  }

  ctx.restore();
}
