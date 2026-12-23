// High-FPS HiDPI HTML5 2D Canvas renderer & O(N) AABB hit-tester for Switchboard.
// Zero SVG DOM overhead, zero browser hit-test lag during high-frequency drag/zoom,
// with viewport culling and world-locked panning dot grid.

import { TITLE_LINE_HEIGHT, modelColor } from "/graph.js";

const FONT_UI = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif';
const FONT_MONO = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

// Shared by both browser entry points, including servers with the original static routes.
const paths = {
  system: 'M3 4h18v13H3z M12 17v4 M8 21h8',
  light: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0 M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  dark: 'M20.7 14.5A9 9 0 0 1 9.5 3.3a9 9 0 1 0 11.2 11.2Z',
  board: 'M3 4h18v16H3z M9 4v16m6-16v16 M5.5 8h1m5 3h1m5-3h1',
  overview: 'M3 3h7v8H3z M14 3h7v5h-7z M3 15h7v6H3z M14 12h7v9h-7z',
  project: 'M2.5 6q0-2 2-2H10l2 3h7.5q2 0 2 2v9q0 2-2 2h-15q-2 0-2-2z M3 10h18',
  goal: 'M5 3h10l4 4v14H5z M14 3v5h5 M9 12h6m-6 4h4',
  task: 'M20 12v7q0 2-2 2H5q-2 0-2-2V6q0-2 2-2h10 M8 11l4 4 9-10',
  inbox: 'M2 13l4-9h12l4 9v7H2z M2 13h6l2 3h4l2-3h6',
  run: 'M2 12h5l3-9 4 18 3-9h5',
  audit: 'M3 11a9 9 0 1 1 2 7 M3 5v6h6 M12 7v5l3 2',
  trash: 'M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7m4-7v7',
  refresh: 'M20 4v6h-6 M4 20v-6h6 M20 10a8.3 8.3 0 0 0-15-3 M4 14a8.3 8.3 0 0 0 15 3',
  members: 'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M2 20a7 6 0 0 1 14 0 M17 5a4 4 0 0 1 0 7 M18 15q4 1 4 5',
  connect: 'M8 3v5m8-5v5M5 8h14v2a7 7 0 0 1-14 0zM12 17v4',
  exit: 'M10 4H4v16h6 M10 12h11m-4-4 4 4-4 4',
  menu: 'M3 6h18M3 12h18M3 18h18',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M12 11v5m0-9v.5',
};

export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'glyph');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}

function initNavigation() {
  const menu = document.getElementById('menu');
  const rail = document.getElementById(menu.getAttribute('aria-controls'));
  function toggle(open) {
    rail.classList.toggle('open', open);
    menu.setAttribute('aria-expanded', String(open));
    if (open) (rail.querySelector('button[aria-current=page]') ?? rail.querySelector('.brand')).focus();
  }
  menu.onclick = () => toggle(!rail.classList.contains('open'));
  matchMedia('(max-width: 980px)').addEventListener('change', () => toggle(false));
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && rail.classList.contains('open')) {
      e.preventDefault();
      toggle(false);
      menu.focus();
    }
  });
  document.addEventListener('click', e => {
    if (!rail.classList.contains('open') || menu.contains(e.target)) return;
    if (!rail.contains(e.target)) toggle(false);
    else if (e.target.closest('button,a')) {
      toggle(false);
      if (rail.contains(document.activeElement)) menu.focus();
    }
  });
}

export function initAppearance(onChange) {
  initNavigation();
  const key = 'switchboard.theme';
  const system = matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  let preference = 'system';
  const controls = [];
  function apply(value) {
    preference = value === 'dark' || value === 'light' ? value : 'system';
    const theme = preference === 'system' ? (system.matches ? 'dark' : 'light') : preference;
    for (const b of controls) b.setAttribute('aria-pressed', String(preference === b.dataset.themeChoice));
    if (root.dataset.theme === theme) return;
    root.dataset.theme = theme;
    palette = null;
    onChange?.(theme === 'dark');
  }
  for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon));
  for (const group of document.querySelectorAll('.theme-picker')) {
    for (const [mode, label] of [['system','跟随系统'], ['light','亮色'], ['dark','暗色']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.title = label;
      b.setAttribute('aria-label', label);
      b.dataset.themeChoice = mode;
      b.append(icon(mode));
      b.onclick = () => {
        apply(mode);
        try { localStorage.setItem(key, mode); } catch { /* 私密浏览仍可在当前页切换。 */ }
      };
      controls.push(b);
      group.append(b);
    }
  }
  function restore() {
    let value;
    try { value = localStorage.getItem(key); } catch { value = preference; }
    apply(value);
  }
  restore();
  system.addEventListener('change', () => apply(preference));
  window.addEventListener('storage', e => { if (!e.key || e.key === key) restore(); });
  window.addEventListener('pageshow', e => { if (e.persisted) restore(); });
}

// Resolve CSS once per theme, never in the node/edge loops or during panning.
let palette;
function readPalette() {
  const css = getComputedStyle(document.documentElement);
  const get = name => css.getPropertyValue('--' + name).trim();
  const tone = (bg, line, left, right = left) => ({fill:get(bg), stroke:get(line), headLeft:get(left), headRight:get(right)});
  return {
    dark: document.documentElement.dataset.theme === 'dark',
    canvas:get('canvas'), grid:get('grid-dot'), panel:get('panel'), line:get('line'), divider:get('divider'),
    text:get('text'), body:get('text-2'), muted:get('muted'), edge:get('edge'), brand:get('brand'), halo:get('halo'),
    tones: {
      goal: tone('goal-bg','goal','text-2','muted'), active: tone('node-active','active-line','info'),
      violet: tone('violet-bg','violet','violet'), ok: tone('ok-bg','ok','ok-text'),
      warn: tone('warn-bg','warn','warn-text'), bad: tone('bad-bg','bad','bad-text'),
      muted: tone('panel-alt','edge','text-2','muted'),
    },
  };
}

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

function edgeStyle(e, p) {
  const { warn, bad, ok, violet } = p.tones;
  if (e.kind === "goal_work") return { stroke: p.edge, width: 1.5, dash: [5, 4], arrow: true };
  if (e.kind === "depends_on") return { stroke: p.body, width: 2, dash: [], arrow: true };
  if (e.kind === "overlap" || e.kind === "overlap_detail") {
    if (e.deescalated) {
      return { stroke: p.muted, width: 1.4, dash: [4, 4], arrow: false, pillStroke: p.edge };
    }
    return {
      stroke: warn.stroke,
      width: e.kind === "overlap_detail" ? 2.4 : 2.1,
      dash: [6, 4],
      arrow: false,
      pillFill: warn.fill,
      pillStroke: warn.stroke,
    };
  }
  if (e.kind === "negotiating") return { stroke: warn.stroke, width: 1.8, dash: [3, 3], arrow: false, pillFill: warn.fill, pillStroke: warn.stroke };
  if (e.kind === "pitfall_link") return { stroke: bad.stroke, width: 1.6, dash: [4, 3], arrow: true, pillFill: bad.fill, pillStroke: bad.stroke };
  if (e.kind === "feedback_use") {
    return e.outcome === "refuted"
      ? { stroke: violet.stroke, width: 1.8, dash: [4, 3], arrow: true }
      : { stroke: ok.stroke, width: 1.8, dash: [], arrow: true };
  }
  if (e.kind.startsWith("rel_")) {
    return { stroke: p.brand, width: 1.8, dash: e.status === "proposed" ? [5, 4] : [], arrow: true };
  }
  return { stroke: p.edge, width: 1.5, dash: [], arrow: true };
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

function drawDotGrid(ctx, viewW, viewH, tx, ty, zoom, color) {
  let step = 24 * zoom;
  while (step < 14) step *= 2;
  while (step > 64) step /= 2;
  const startX = ((tx % step) + step) % step;
  const startY = ((ty % step) + step) % step;
  const radius = zoom < 0.5 ? 0.9 : 1.15;
  ctx.fillStyle = color;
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
  const colors = palette ??= readPalette();
  ctx.fillStyle = colors.canvas;
  ctx.fillRect(0, 0, viewW, viewH);

  drawDotGrid(ctx, viewW, viewH, tx, ty, zoom, colors.grid);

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

    const st = edgeStyle(e, colors);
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
      ctx.fillStyle = st.pillFill ?? colors.panel;
      ctx.fill();
      ctx.strokeStyle = st.pillStroke ?? colors.line;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = colors.body;
      ctx.fillText(e.label, e.labelX, e.labelY + 0.5);
    }
  }

  // 2. Nodes
  const nodeW = graph.nodeW;
  const hasSearchHighlight = highlightIds && highlightIds.size > 0;
  for (const n of graph.placed) {
    if (n.x + nodeW < visLeft || n.x > visRight || n.y + n.height < visTop || n.y > visBottom) continue;
    const tone = colors.tones[n.tone] ?? colors.tones.goal;
    const selected = n.id === selectedId;
    const hovered = n.id === hoveredId;
    const matched = hasSearchHighlight && highlightIds.has(n.id);
    const dimmed = hasSearchHighlight && !matched && !selected;

    if (dimmed) ctx.globalAlpha = 0.35;

    // Selection or search-match halo ring (pure vector stroke, 0 filter cost!)
    if (selected || matched) {
      drawRoundedRect(ctx, n.x - 3, n.y - 3, nodeW + 6, n.height + 6, 13);
      ctx.strokeStyle = colors.halo;
      ctx.lineWidth = 3;
      ctx.stroke();
    }

    drawRoundedRect(ctx, n.x, n.y, nodeW, n.height, n.kind === "hub" ? 12 : 7);
    ctx.fillStyle = tone.fill;
    ctx.fill();
    ctx.strokeStyle = selected ? colors.brand : matched ? colors.tones.active.headLeft : tone.stroke;
    ctx.lineWidth = selected ? 2.4 : hovered || matched ? 2 : 1.2;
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
    ctx.fillStyle = colors.text;
    for (let i = 0; i < n.lines.length; i++) {
      ctx.fillText(n.lines[i], n.x + 14, n.y + 44 + i * TITLE_LINE_HEIGHT);
    }

    // Divider
    ctx.beginPath();
    ctx.moveTo(n.x + 14, n.y + n.height - 28);
    ctx.lineTo(n.x + nodeW - 14, n.y + n.height - 28);
    ctx.strokeStyle = colors.divider;
    ctx.lineWidth = 1;
    ctx.stroke();

    // Footer
    ctx.font = n.hasOverlap ? `600 11px ${FONT_MONO}` : `400 11px ${FONT_MONO}`;
    ctx.fillStyle = n.hasOverlap ? colors.tones.warn.headLeft : colors.body;
    const participants = n.ref?.orchestration?.participants ?? [];
    if (participants.length) {
      let x = n.x + 14;
      for (const p of participants.slice(0, 3)) {
        ctx.fillStyle = modelColor(p.provider_id, p.model, colors.dark);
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
