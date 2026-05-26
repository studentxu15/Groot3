'use strict';
/* ================================================================
   Groot3 – frontend  (visual design matches BehaviorTreeMonitor)
   Socket.io  →  raw XML + status ints from Flask backend
   D3 v7      →  zoom/pan + SVG rendering
   ================================================================ */

// ── Layout constants (same as BehaviorTreeMonitor) ────────────────
const NODE_BASE_H = 28;
const PORT_H      = 18;
const LEVEL_GAP   = 40;
const SIB_GAP     = 8;
const MIN_W       = 50;

// ── Status int → CSS class name ──────────────────────────────────
// IDLE_FROM_* mirrors BTMonitor: 'success' includes 'idle_from_success' logic,
// so we map them to running/success/failure to show the brief "just finished" state.
const STATUS_CLS = {
  0: 'idle', 1: 'running', 2: 'success', 3: 'failure', 4: 'idle',
  11: 'running', 12: 'success', 13: 'failure',
};

// ── Node type detection (matches BehaviorTreeMonitor) ─────────────
const CTRL_TAGS  = ['Sequence','ReactiveSequence','SequenceWithMemory','SequenceStar'];
const FALL_TAGS  = ['Fallback','ReactiveFallback','FallbackStar'];
const DECO_TAGS  = ['Inverter','ForceSuccess','ForceFailure','Repeat','RepeatUntilFailure',
                    'Retry','Timeout','Delay','KeepRunningUntilFailure','RunOnce'];

function getNodeType(tag, modelTypes) {
  const mt = (modelTypes[tag] || '').toLowerCase();
  if (mt === 'condition') return 'condition';
  if (mt === 'action')    return 'action';
  if (mt === 'subtree')   return 'subtree';
  if (mt === 'decorator') return 'decorator';
  if (tag === 'Root') return 'root';
  if (CTRL_TAGS.some(t => tag.includes(t))) return 'sequence';
  if (FALL_TAGS.some(t => tag.includes(t))) return 'fallback';
  if (tag.includes('Parallel'))             return 'parallel';
  if (DECO_TAGS.some(t => tag.includes(t))) return 'decorator';
  if (tag === 'SubTree' || tag === 'SubTreePlus') return 'subtree';
  if (tag.includes('Condition') || tag.includes('Check')) return 'condition';
  return 'action';
}

const NODE_ICONS = {
  root: '🌳', sequence: '→', fallback: '?', parallel: '⇉',
  decorator: '↻', action: '⚡', condition: '≠', subtree: '📦',
};

// ── Text measurement (matches BehaviorTreeMonitor) ────────────────
const CJK_RE = /[⺀-鿿豈-﫿︰-﹏]/;
function measureText(text, cw) {
  let w = 0;
  for (const ch of String(text || '')) w += CJK_RE.test(ch) ? cw * 2 : cw;
  return w;
}

// ── Port extraction (matches BehaviorTreeMonitor) ─────────────────
const SKIP_ATTRS = new Set(['ID','_uid','name','_children_count','__shared_blackboard']);
function getNodePorts(node) {
  const ports = [];
  for (const [k, v] of Object.entries(node.attrs || {})) {
    if (SKIP_ATTRS.has(k) || k.startsWith('_')) continue;
    ports.push({ name: k.replace(/^OUT:/, ''), value: v, isOutput: k.startsWith('OUT:') || k === 'output_key' });
  }
  return ports;
}
function nodeH(node)  { return NODE_BASE_H + getNodePorts(node).length * PORT_H; }
function maxValW(ports) {
  let m = 20;
  for (const p of ports) { const w = measureText(String(p.value || ''), 6) + 8; if (w > m) m = w; }
  return m;
}
function calcNodeW(node) {
  const ports  = getNodePorts(node);
  const nameW  = 22 + measureText(node.name, 7) + 12 + (node.isSubtree ? 24 : 0);
  let maxLW = 0, maxVW = 0;
  for (const p of ports) {
    const lw = 28 + measureText(p.name, 6);
    const vw = measureText(String(p.value || ''), 6) + 8;
    if (lw > maxLW) maxLW = lw;
    if (vw > maxVW) maxVW = vw;
  }
  const portW = ports.length > 0 ? maxLW + 8 + maxVW + 16 : 0;
  return Math.max(MIN_W, nameW, portW);
}

// ── Global state ──────────────────────────────────────────────────
let _horizontal  = true;   // default: left-to-right (matches BehaviorTreeMonitor)
let _rootNode    = null;
let _xmlDoc      = null;
let _btreesById  = {};     // ID → Element[]
let _modelTypes  = {};     // tag → type string
let _uidNodeMap  = {};     // uid → SVG <g>
let _uidNodeData = {};     // uid → node object
let _lastStatuses = {};    // uid str → status int

// ── XML parsing ───────────────────────────────────────────────────
let _genId = 0;
function genUid() { return `_g${++_genId}`; }

function parseTreeXML(xmlStr) {
  _xmlDoc = new DOMParser().parseFromString(xmlStr, 'text/xml');
  _genId  = 0;
  _uidNodeData = {};

  // TreeNodesModel type mappings
  _modelTypes = {};
  _xmlDoc.querySelectorAll('TreeNodesModel > *').forEach(el => {
    const id = el.getAttribute('ID');
    if (id) _modelTypes[id] = el.tagName;
  });

  // Index all BehaviorTrees by ID
  _btreesById = {};
  _xmlDoc.querySelectorAll('BehaviorTree').forEach(bt => {
    const id = bt.getAttribute('ID');
    if (!id) return;
    (_btreesById[id] = _btreesById[id] || []).push(bt);
  });

  // Find main tree
  const rootEl = _xmlDoc.querySelector('root');
  const mainId = rootEl?.getAttribute('main_tree_to_execute')
              || rootEl?.querySelector('BehaviorTree')?.getAttribute('ID');
  const mainBT = mainId ? (_btreesById[mainId]?.[0]) : _xmlDoc.querySelector('BehaviorTree');
  if (!mainBT) return null;

  const rootUid = mainBT.getAttribute('_uid') || `_root_${mainId || 'main'}`;
  const root = {
    tag: 'Root', name: mainId || 'Root', uid: rootUid,
    type: 'root', attrs: { ID: mainId || 'Root' },
    children: parseChildren(mainBT, 1),
    depth: 0, isSubtree: false,
    x: 0, y: 0, width: 0, subtreeWidth: 0, subtreeHeight: 0,
  };
  _uidNodeData[rootUid] = root;
  return root;
}

function parseChildren(btEl, depth) {
  const out = [];
  for (const child of Array.from(btEl.children)) {
    const n = parseNode(child, depth);
    if (n) out.push(n);
  }
  return out;
}

function parseNode(el, depth) {
  if (el.nodeType !== 1) return null;
  const tag = el.tagName;
  if (['root','TreeNodesModel','include'].includes(tag)) return null;
  if (tag === 'BehaviorTree') {
    for (const c of Array.from(el.children)) { const n = parseNode(c, depth); if (n) return n; }
    return null;
  }

  const uid   = el.getAttribute('_uid') || genUid();
  const attrs = {};
  for (const a of Array.from(el.attributes)) attrs[a.name] = a.value;

  if (tag === 'SubTree' || tag === 'SubTreePlus') {
    const stId = el.getAttribute('ID') || tag;
    const node = {
      tag, name: stId, uid, type: 'subtree', attrs, depth, isSubtree: true,
      subtreeId: stId, children: [], expanded: false,
      x: 0, y: 0, width: 0, subtreeWidth: 0, subtreeHeight: 0,
    };
    _uidNodeData[uid] = node;
    return node;
  }

  const children = [];
  for (const c of Array.from(el.children)) { const n = parseNode(c, depth + 1); if (n) children.push(n); }

  const node = {
    tag, uid, type: getNodeType(tag, _modelTypes), depth,
    name: el.getAttribute('name') || el.getAttribute('ID') || tag,
    attrs, children, isSubtree: false, expanded: false,
    x: 0, y: 0, width: 0, subtreeWidth: 0, subtreeHeight: 0,
  };
  _uidNodeData[uid] = node;
  return node;
}

// ── Layout algorithm (matches BehaviorTreeMonitor) ────────────────
function collectLevelInfo(node, depth, lH, lW) {
  node.width = calcNodeW(node);
  node.depth = depth;
  const h = nodeH(node);
  if (!lH[depth] || lH[depth] < h) lH[depth] = h;
  if (!lW[depth] || lW[depth] < node.width) lW[depth] = node.width;
  (node.children || []).forEach(c => collectLevelInfo(c, depth + 1, lH, lW));
}

function calcSubW(node) {
  if (!node.children?.length) { node.subtreeWidth = node.width; return node.width; }
  let tot = node.children.reduce((s, c) => s + calcSubW(c), 0) + (node.children.length - 1) * SIB_GAP;
  node.subtreeWidth = Math.max(node.width, tot);
  return node.subtreeWidth;
}
function calcSubH(node) {
  const h = nodeH(node);
  if (!node.children?.length) { node.subtreeHeight = h; return h; }
  let tot = node.children.reduce((s, c) => s + calcSubH(c), 0) + (node.children.length - 1) * SIB_GAP;
  node.subtreeHeight = Math.max(h, tot);
  return node.subtreeHeight;
}

function posV(node, cx, lY) {
  node.x = cx - node.width / 2;  node.y = lY[node.depth];
  if (!node.children?.length) return;
  let tot = node.children.reduce((s, c) => s + c.subtreeWidth, 0) + (node.children.length - 1) * SIB_GAP;
  let x   = cx - tot / 2;
  for (const c of node.children) { posV(c, x + c.subtreeWidth / 2, lY); x += c.subtreeWidth + SIB_GAP; }
}
function posH(node, cy, lX) {
  node.x = lX[node.depth];  node.y = cy - nodeH(node) / 2;
  if (!node.children?.length) return;
  let tot = node.children.reduce((s, c) => s + c.subtreeHeight, 0) + (node.children.length - 1) * SIB_GAP;
  let y   = cy - tot / 2;
  for (const c of node.children) { posH(c, y + c.subtreeHeight / 2, lX); y += c.subtreeHeight + SIB_GAP; }
}

function layoutTree(root) {
  const lH = {}, lW = {};
  collectLevelInfo(root, 0, lH, lW);
  const maxD = Math.max(...Object.keys(lH).map(Number));

  if (_horizontal) {
    calcSubH(root);
    const lX = {}; let curX = 50;
    for (let d = 0; d <= maxD; d++) { lX[d] = curX; curX += (lW[d] || MIN_W) + LEVEL_GAP; }
    posH(root, 50 + root.subtreeHeight / 2, lX);
    root.treeW = curX - LEVEL_GAP;  root.treeH = root.subtreeHeight;
  } else {
    calcSubW(root);
    const lY = {}; let curY = 50;
    for (let d = 0; d <= maxD; d++) { lY[d] = curY; curY += (lH[d] || NODE_BASE_H) + LEVEL_GAP; }
    posV(root, 50 + root.subtreeWidth / 2, lY);
    root.treeW = root.subtreeWidth;  root.treeH = curY - LEVEL_GAP;
  }
}

// ── Subtree expand/collapse ───────────────────────────────────────
function resolveSubtreeBT(subtreeId) {
  const cands = _btreesById[subtreeId] || [];
  if (!cands.length) return null;
  return cands[0];
}

function toggleSubtree(node) {
  if (!node.isSubtree || !node.subtreeId) return;
  if (node.expanded) {
    node.children = [];
    node.expanded = false;
  } else {
    const btEl = resolveSubtreeBT(node.subtreeId);
    if (!btEl) return;
    node.children = parseChildren(btEl, node.depth + 1);
    node.expanded  = true;
  }
  layoutTree(_rootNode);
  renderAll(false);
  applyStatuses(_lastStatuses);
}

// ── Connection path ───────────────────────────────────────────────
function connPath(p, c) {
  if (_horizontal) {
    const sx = p.x + p.width, sy = p.y + nodeH(p) / 2;
    const ex = c.x,           ey = c.y + nodeH(c) / 2;
    const mx = (sx + ex) / 2;
    return `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${ex} ${ey}`;
  } else {
    const sx = p.x + p.width / 2, sy = p.y + nodeH(p);
    const ex = c.x + c.width / 2, ey = c.y;
    const my = (sy + ey) / 2;
    return `M ${sx} ${sy} C ${sx} ${my}, ${ex} ${my}, ${ex} ${ey}`;
  }
}

// ── D3 SVG setup ──────────────────────────────────────────────────
const svgEl  = document.getElementById('tree-canvas');
const d3svg  = d3.select(svgEl);
const gRoot  = d3svg.select('#canvas-g');
let _zoom    = null;
let _curT    = d3.zoomIdentity;

function initZoom() {
  _zoom = d3.zoom()
    .scaleExtent([0.05, 4])
    .on('zoom', e => {
      _curT = e.transform;
      gRoot.attr('transform', _curT);
      document.getElementById('zoom-value').textContent = Math.round(_curT.k * 100) + '%';
    });
  d3svg.call(_zoom);
}

function setZoom(t) {
  d3svg.transition().duration(300).call(_zoom.transform, t);
}
function autoFit() {
  if (!_rootNode) return;
  const W = svgEl.clientWidth || 1200, H = svgEl.clientHeight || 700;
  const tw = (_rootNode.treeW || 400) + 100, th = (_rootNode.treeH || 300) + 100;
  const sc = Math.min(0.9, 0.85 * Math.min(W / tw, H / th));
  const tx = (W - tw * sc) / 2 + 50 * sc;
  const ty = (H - th * sc) / 2 + 50 * sc;
  setZoom(d3.zoomIdentity.translate(tx, ty).scale(sc));
}

// ── Render ────────────────────────────────────────────────────────
function renderAll(doFit = true) {
  if (!_rootNode) return;
  _uidNodeMap = {};

  gRoot.selectAll('*').remove();

  // Collect
  const nodes = [], conns = [];
  function collect(n) {
    nodes.push(n);
    (n.children || []).forEach(c => { conns.push([n, c]); collect(c); });
  }
  collect(_rootNode);

  // ── Connections ──
  const cg = gRoot.append('g').attr('class', 'connections');
  // Glow layer
  cg.selectAll('.connection-line-glow')
    .data(conns).join('path')
    .attr('class', 'connection-line-glow')
    .attr('d', ([p, c]) => connPath(p, c));
  // Line layer
  cg.selectAll('.connection-line')
    .data(conns).join('path')
    .attr('class', 'connection-line')
    .attr('d', ([p, c]) => connPath(p, c));

  // ── Nodes ──
  const ng = gRoot.append('g').attr('class', 'nodes');
  const groups = ng.selectAll('.node-group')
    .data(nodes).join('g')
    .attr('class', d => `node-group type-${d.type} status-idle`)
    .attr('transform', d => `translate(${d.x},${d.y})`);

  // Background rect
  groups.append('rect')
    .attr('class', 'node-box')
    .attr('width',  d => d.width)
    .attr('height', d => nodeH(d))
    .attr('rx', 4);

  // Icon (left)
  groups.append('text')
    .attr('class', 'node-icon')
    .attr('x', 8).attr('y', NODE_BASE_H / 2)
    .text(d => NODE_ICONS[d.type] || '●');

  // Name (centered in header, excluding toggle button area)
  groups.append('text')
    .attr('class', 'node-title')
    .attr('text-anchor', 'middle')
    .attr('x', d => (22 + d.width - (d.isSubtree && _btreesById[d.subtreeId] ? 22 : 0)) / 2)
    .attr('y', NODE_BASE_H / 2)
    .text(d => d.name);

  // ── Subtree toggle button ──
  const sub = groups.filter(d => d.isSubtree && !!_btreesById[d.subtreeId]);
  const tog = sub.append('g').attr('class', 'subtree-toggle')
    .on('click', (ev, d) => { ev.stopPropagation(); toggleSubtree(d); });

  tog.append('rect').attr('class', 'toggle-btn-bg')
    .attr('x', d => d.width - 20).attr('y', 6)
    .attr('width', 16).attr('height', 16).attr('rx', 3);

  // Horizontal bar (always)
  tog.append('line').attr('class', 'toggle-btn-line')
    .attr('x1', d => d.width - 16).attr('y1', 14)
    .attr('x2', d => d.width - 8) .attr('y2', 14);

  // Vertical bar (shown when collapsed)
  tog.append('line').attr('class', 'toggle-btn-line toggle-btn-vert')
    .attr('x1', d => d.width - 12).attr('y1', 10)
    .attr('x2', d => d.width - 12).attr('y2', 18)
    .attr('display', d => d.expanded ? 'none' : null);

  // ── Port rows ──
  groups.each(function(d) {
    const ports = getNodePorts(d);
    if (!ports.length) return;
    const sel = d3.select(this);
    const mvw = maxValW(ports);
    ports.forEach((p, i) => {
      const pg = sel.append('g')
        .attr('transform', `translate(0,${NODE_BASE_H + i * PORT_H})`);
      pg.append('line').attr('class', 'port-divider')
        .attr('x1', 3).attr('x2', d.width - 3).attr('y1', 0).attr('y2', 0);
      pg.append('text')
        .attr('class', p.isOutput ? 'port-out' : 'port-in')
        .attr('x', 7).attr('y', PORT_H / 2)
        .text(p.isOutput ? 'OUT:' : 'IN:');
      pg.append('text').attr('class', 'port-label')
        .attr('x', 30).attr('y', PORT_H / 2)
        .text(p.name);
      pg.append('rect').attr('class', 'port-value-bg')
        .attr('x', d.width - mvw - 8).attr('y', 3)
        .attr('width', mvw + 4).attr('height', PORT_H - 6).attr('rx', 2);
      pg.append('text').attr('class', 'port-value')
        .attr('x', d.width - mvw - 6).attr('y', PORT_H / 2)
        .text(truncVal(String(p.value || ''), mvw));
    });
  });

  // ── Tooltip hover ──
  groups
    .on('mouseenter', (ev, d) => showTip(ev, d))
    .on('mousemove',  (ev)     => moveTip(ev))
    .on('mouseleave', ()       => hideTip());

  // ── UID → DOM map ──
  groups.each(function(d) { if (d.uid) _uidNodeMap[d.uid] = this; });

  // Show/hide empty state
  document.getElementById('empty-state').style.display = 'none';
  document.getElementById('stats-bar').style.display   = '';

  if (doFit) setTimeout(autoFit, 50);
}

function truncVal(str, maxPx) {
  const maxCh = Math.floor(maxPx / 6);
  return str.length > maxCh ? str.slice(0, maxCh - 1) + '…' : str;
}

// ── Status updates — diff-based DOM writes ────────────────────────
function applyStatuses(statuses) {
  for (const [uid, st] of Object.entries(statuses)) {
    if (_lastStatuses[uid] === st) continue;  // skip unchanged nodes
    _lastStatuses[uid] = st;
    const el = _uidNodeMap[uid];
    if (!el) continue;
    const base = el.className.baseVal.replace(/\bstatus-\S+/g, '').trimEnd();
    el.setAttribute('class', base + ' status-' + (STATUS_CLS[st] || 'idle'));
  }
  updateStats();
}

function updateStats() {
  const c = { idle: 0, running: 0, success: 0, failure: 0 };
  for (const st of Object.values(_lastStatuses)) {
    const cls = STATUS_CLS[st] || 'idle';
    if (cls === 'running')      c.running++;
    else if (cls === 'success') c.success++;
    else if (cls === 'failure') c.failure++;
    else                        c.idle++;
  }
  document.getElementById('stat-idle').textContent    = c.idle;
  document.getElementById('stat-running').textContent = c.running;
  document.getElementById('stat-success').textContent = c.success;
  document.getElementById('stat-failure').textContent = c.failure;
}

// ── Tooltip ───────────────────────────────────────────────────────
const tipEl = document.getElementById('tooltip');
function showTip(ev, d) {
  const skip = new Set(['_uid','_children_count','__shared_blackboard']);
  let html = `<div class="tooltip-title">${d.name}</div>
              <div class="tooltip-type">${d.tag}</div>`;
  for (const [k, v] of Object.entries(d.attrs || {})) {
    if (skip.has(k) || k.startsWith('_')) continue;
    html += `<div class="tooltip-attr">
               <span class="tooltip-attr-name">${k}:</span>
               <span class="tooltip-attr-value">${v}</span>
             </div>`;
  }
  tipEl.innerHTML = html;
  tipEl.style.display = '';
  moveTip(ev);
}
function moveTip(ev) {
  const bx = svgEl.getBoundingClientRect();
  let x = ev.clientX - bx.left + 15;
  let y = ev.clientY - bx.top  + 15;
  if (x + 320 > bx.width)  x = ev.clientX - bx.left - 330;
  if (y + 200 > bx.height) y = ev.clientY - bx.top  - 210;
  tipEl.style.left = x + 'px';
  tipEl.style.top  = y + 'px';
}
function hideTip() { tipEl.style.display = 'none'; }

// ── Socket.io ─────────────────────────────────────────────────────
const socket = io();

socket.on('connect', () => setIndicator('connecting', '连接中…'));

socket.on('connection_state', d => {
  if (d.reconnecting) {
    setIndicator('connecting', '断线，正在重连…');
  } else if (d.connected) {
    setIndicator('connected', '已连接');
    _connected = true;  // 刷新后同步后端连接状态
  } else {
    setIndicator('disconnected', '未连接');
  }
});

socket.on('tree_loaded', d => {
  _lastStatuses = {};
  _rootNode = parseTreeXML(d.xml);
  if (!_rootNode) return;
  layoutTree(_rootNode);
  renderAll(true);
  applyStatuses({});
  setIndicator('connected', '已连接，正在监控');
  setConnError('');
  const _btn = document.getElementById('btn-connect');
  _btn.textContent = '断开';
  _btn.className   = 'btn btn-danger';
  _btn.disabled    = false;  // 连接成功后必须重新启用按钮
  document.getElementById('input-host').disabled = true;
  document.getElementById('input-port').disabled = true;
  document.getElementById('btn-record').disabled = false;
});

socket.on('status_update', statuses => applyStatuses(statuses));

socket.on('reconnecting', d => setIndicator('connecting', `断线，正在重连… (第 ${d.attempt} 次)`));

socket.on('disconnected', () => {
  setIndicator('disconnected', '已断开');
  resetConnectBtn();
  bbClearPanel();
  setRecordingState(false);
  document.getElementById('btn-record').disabled = true;
  document.getElementById('empty-title').textContent = '连接已断开';
  document.getElementById('empty-sub').textContent   = '可重新输入地址并点击连接';
});

socket.on('conn_error', d => {
  setConnError(d.msg || '未知错误');
  setIndicator('disconnected', '连接失败');
  resetConnectBtn();
  document.getElementById('empty-title').textContent = '连接失败';
  document.getElementById('empty-sub').textContent   = d.msg || '请检查地址和端口后重试';
});

// ── Connection UI ─────────────────────────────────────────────────
let _connected = false;

// 恢复上次使用的连接地址
(function restoreLastConn() {
  const h = localStorage.getItem('groot3-host');
  const p = localStorage.getItem('groot3-port');
  if (h) document.getElementById('input-host').value = h;
  if (p) document.getElementById('input-port').value = p;
})();

document.getElementById('btn-connect').addEventListener('click', async () => {
  if (_connected) {
    // Disconnect
    await fetch('/api/disconnect', { method: 'POST' });
    _connected = false;
    resetConnectBtn();
    setIndicator('disconnected', '已断开');
    document.getElementById('empty-state').style.display = '';
    document.getElementById('stats-bar').style.display   = 'none';
    gRoot.selectAll('*').remove();
    _rootNode = null;
    _lastStatuses = {};
    return;
  }

  const host = document.getElementById('input-host').value.trim();
  const port = parseInt(document.getElementById('input-port').value, 10);
  if (!host || isNaN(port)) { showToast('请填写有效的主机名和端口'); return; }

  setIndicator('connecting', `正在连接 ${host}:${port}…`);
  setConnError('');
  document.getElementById('btn-connect').disabled = true;

  const r = await fetch('/api/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host, port }),
  });
  const d = await r.json();
  if (!d.ok) {
    setConnError(d.error || '未知错误');
    setIndicator('disconnected', '连接失败');
    document.getElementById('btn-connect').disabled = false;
  } else {
    _connected = true;
    if (d.host) document.getElementById('input-host').value = d.host;
    if (d.port) document.getElementById('input-port').value = d.port;
    localStorage.setItem('groot3-host', document.getElementById('input-host').value);
    localStorage.setItem('groot3-port', document.getElementById('input-port').value);
    setIndicator('connecting', '正在建立 ZMQ 连接…');
  }
});

function resetConnectBtn() {
  _connected = false;
  const btn = document.getElementById('btn-connect');
  btn.textContent  = '连接';
  btn.className    = 'btn btn-primary';
  btn.disabled     = false;
  document.getElementById('input-host').disabled = false;
  document.getElementById('input-port').disabled = false;
  document.getElementById('btn-record').disabled = true;
}

function setIndicator(state, text) {
  const ind  = document.getElementById('status-indicator');
  const span = document.getElementById('status-text');
  ind.className    = `status-indicator ${state}`;
  span.textContent = text;
  document.title   = state === 'connected' ? `Groot3 ● 已连接` : 'Groot3 — BT Monitor';
}
function setConnError(msg) {
  document.getElementById('conn-error').textContent = msg;
}

// ── Zoom controls ─────────────────────────────────────────────────
initZoom();

document.getElementById('btn-zoom-in') .addEventListener('click', () => setZoom(_curT.scale(_curT.k * 1.25)));
document.getElementById('btn-zoom-out').addEventListener('click', () => setZoom(_curT.scale(_curT.k * 0.8)));
document.getElementById('btn-fit')     .addEventListener('click', autoFit);
document.getElementById('btn-reset')   .addEventListener('click', () => setZoom(d3.zoomIdentity));

document.getElementById('btn-layout').addEventListener('click', () => {
  _horizontal = !_horizontal;
  document.getElementById('btn-layout').textContent = _horizontal ? '⇵' : '⇄';
  if (_rootNode) { layoutTree(_rootNode); renderAll(false); applyStatuses(_lastStatuses); setTimeout(autoFit, 50); }
});

// ── XML upload ────────────────────────────────────────────────────
document.getElementById('btn-upload').addEventListener('click', () => {
  document.getElementById('file-input').click();
});
document.getElementById('file-input').addEventListener('change', async function() {
  if (!this.files.length) return;
  const fd = new FormData();
  fd.append('file', this.files[0]);
  const r = await fetch('/api/upload_xml', { method: 'POST', body: fd });
  const d = await r.json();
  if (!d.ok) showToast('XML 解析失败：' + (d.error || ''));
  this.value = '';
});

// ── Blackboard Panel ──────────────────────────────────────────────
let _bbData    = {};   // {subtree_name: {key: value_str}}
let _bbVisible = false;
let _bbPrevValues = {};  // flat "subtree\0key" → value, for change-highlight

const bbPanel  = document.getElementById('bb-panel');
const bbBody   = document.getElementById('bb-body');
const bbSearch = document.getElementById('bb-search');

socket.on('blackboard_update', data => {
  _bbData = data;
  if (_bbVisible) bbRender();
});

// toggle on ⊞ button
document.getElementById('btn-bb').addEventListener('click', () => {
  _bbVisible = !_bbVisible;
  bbPanel.style.display = _bbVisible ? '' : 'none';
  document.getElementById('btn-bb').classList.toggle('btn-active', _bbVisible);
  if (_bbVisible) bbRender();
});
document.getElementById('bb-close').addEventListener('click', () => {
  _bbVisible = false;
  bbPanel.style.display = 'none';
  document.getElementById('btn-bb').classList.remove('btn-active');
});

bbSearch.addEventListener('input', () => bbRender());

function bbClearPanel() {
  _bbData = {};
  _bbPrevValues = {};
  bbBody.innerHTML = '<div class="bb-empty">暂无数据（等待连接…）</div>';
}

function bbRender() {
  const filter = bbSearch.value.trim().toLowerCase();
  const subtrees = Object.keys(_bbData);

  if (!subtrees.length) {
    bbBody.innerHTML = '<div class="bb-empty">黑板为空（机器人端尚未写入变量）</div>';
    return;
  }

  let html = '';
  for (const stName of subtrees) {
    const entries = _bbData[stName] || {};
    const rows = Object.entries(entries).filter(([k]) => !filter || k.toLowerCase().includes(filter));
    if (!rows.length && filter) continue;

    html += `<div class="bb-subtree">
      <div class="bb-subtree-title">${escHtml(stName)}</div>
      <table class="bb-table">`;
    for (const [k, v] of rows) {
      const flatKey = stName + '\0' + k;
      const changed = _bbPrevValues[flatKey] !== undefined && _bbPrevValues[flatKey] !== v;
      _bbPrevValues[flatKey] = v;
      html += `<tr class="${changed ? 'bb-changed' : ''}">
        <td class="bb-key">${escHtml(k)}</td>
        <td class="bb-val">${escHtml(String(v))}</td>
      </tr>`;
    }
    html += '</table></div>';
  }

  if (!html) {
    bbBody.innerHTML = `<div class="bb-empty">没有匹配 "${escHtml(filter)}" 的键</div>`;
    return;
  }

  bbBody.innerHTML = html;
  // Flash changed rows
  bbBody.querySelectorAll('.bb-changed').forEach(el => {
    setTimeout(() => el.classList.remove('bb-changed'), 1500);
  });
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// ── Recording & Transitions ────────────────────────────────────────
let _recording   = false;
let _transitions = [];  // {ts, uid, status}
const MAX_TRANS  = 500;

const STATUS_NAMES = {
  0: 'IDLE', 1: 'RUNNING', 2: 'SUCCESS', 3: 'FAILURE', 4: 'SKIPPED',
  11: 'IDLE←RUN', 12: 'IDLE←OK', 13: 'IDLE←FAIL',
};
const STATUS_CLS_TRANS = {
  0: 'idle', 1: 'running', 2: 'success', 3: 'failure', 4: 'idle',
  11: 'running', 12: 'success', 13: 'failure',
};

socket.on('recording_state', d => setRecordingState(d.recording));

socket.on('transitions_update', list => {
  for (const t of list) {
    _transitions.push(t);
    if (_transitions.length > MAX_TRANS) _transitions.shift();
  }
  if (_bbVisible && _recording) renderTransitions();
});

document.getElementById('btn-record').addEventListener('click', async () => {
  const action = _recording ? 'stop' : 'start';
  const r = await fetch('/api/recording', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  });
  const d = await r.json();
  if (!d.ok) { showToast('录制操作失败：' + (d.error || '')); return; }
  // state updated via recording_state socket event
});

document.getElementById('btn-clear-trans').addEventListener('click', () => {
  _transitions = [];
  renderTransitions();
});

function setRecordingState(active) {
  _recording = active;
  const btn = document.getElementById('btn-record');
  const sec = document.getElementById('trans-section');
  if (active) {
    btn.classList.add('btn-recording');
    btn.innerHTML = '<span class="record-dot"></span>停止';
    sec.style.display = '';
    if (_bbVisible) renderTransitions();
  } else {
    btn.classList.remove('btn-recording');
    btn.innerHTML = '<span class="record-dot"></span>录制';
    sec.style.display = 'none';
  }
}

function renderTransitions() {
  const log = document.getElementById('trans-log');
  if (!_transitions.length) {
    log.innerHTML = '<div class="trans-empty">无转换记录</div>';
    return;
  }
  // Show newest-first, up to 100 entries in DOM
  const display = _transitions.slice(-100).reverse();
  log.innerHTML = display.map(t => {
    const nodeName = _uidNodeData[t.uid]?.name || `uid:${t.uid}`;
    const stName   = STATUS_NAMES[t.status] || `st:${t.status}`;
    const cls      = STATUS_CLS_TRANS[t.status] || 'idle';
    const tsMs     = Math.round(t.ts / 1000);
    const tsDisp   = new Date(tsMs).toLocaleTimeString('zh-CN', { hour12: false }) +
                     '.' + String(tsMs % 1000).padStart(3, '0');
    return `<div class="trans-row">
      <span class="trans-time">${tsDisp}</span>
      <span class="trans-node">${escHtml(nodeName)}</span>
      <span class="trans-status status-dot ${cls}">${stName}</span>
    </div>`;
  }).join('');
}

// ── Keyboard shortcuts ────────────────────────────────────────────
// F=适应窗口  +/=放大  -缩小  0重置  L切换布局
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  switch (e.key) {
    case 'f': case 'F': autoFit(); break;
    case '+': case '=': setZoom(_curT.scale(_curT.k * 1.25)); break;
    case '-': case '_': setZoom(_curT.scale(_curT.k * 0.8));  break;
    case '0': setZoom(d3.zoomIdentity); break;
    case 'l': case 'L':
      document.getElementById('btn-layout').click(); break;
  }
});

// ── Toast ─────────────────────────────────────────────────────────
let _toastT = null;
function showToast(msg, ms = 4000) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.style.cssText = 'position:fixed;bottom:80px;left:50%;transform:translateX(-50%);' +
      'background:#313244;color:#e4e4e7;padding:8px 18px;border-radius:8px;font-size:13px;' +
      'border:1px solid #45475a;z-index:999;transition:opacity .3s;';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.style.opacity = '1';
  clearTimeout(_toastT);
  _toastT = setTimeout(() => { el.style.opacity = '0'; }, ms);
}
