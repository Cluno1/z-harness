/**
 * Self-contained dark terminal SPA HTML for the Web CLI presentation layer.
 *
 * Served directly by {@link EdgeWebServer} with zero external build toolchain or CDN dependencies,
 * providing live status telemetry, clickable VFS tree navigation, streaming terminal output,
 * and interactive Execution Gateway approval modals.
 *
 * @module @deepseek-ai/dsh-edge-cli/web-ui
 */

/** Rendering options for {@link renderWebCliHtml}. */
export interface WebCliHtmlOptions {
  /** Browser tab title and header label. */
  readonly title: string
  /** Whether the server requires authentication before opening an interactive session. */
  readonly requireAuth: boolean
  /** Whether username + password login is enabled on the server. */
  readonly allowPasswordAuth?: boolean
  /** Whether static access token login is enabled on the server. */
  readonly allowTokenAuth?: boolean
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/**
 * Render the complete single-page Web CLI HTML document.
 * @param options - page title and authentication flag.
 * @returns UTF-8 HTML string ready for HTTP responses.
 */
export function renderWebCliHtml(options: WebCliHtmlOptions): string {
  const safeTitle = escapeHtml(options.title)
  const requireAuthLiteral = options.requireAuth ? 'true' : 'false'
  const allowPasswordLiteral = options.allowPasswordAuth ? 'true' : 'false'
  const allowTokenLiteral = options.allowTokenAuth === false ? 'false' : 'true'

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>
  :root {
    --bg: #0d1117;
    --panel: #161b22;
    --panel-alt: #1c2128;
    --border: #30363d;
    --text: #e6edf3;
    --dim: #8b949e;
    --cyan: #58a6ff;
    --green: #3fb950;
    --amber: #d29922;
    --red: #f85149;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    height: 100%;
    background: var(--bg);
    color: var(--text);
    font-family: var(--mono);
    font-size: 13px;
    line-height: 1.5;
  }
  .app {
    display: flex;
    flex-direction: column;
    height: 100%;
  }
  .topbar {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 14px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }
  .brand {
    font-weight: 700;
    color: var(--cyan);
    letter-spacing: 0.4px;
    margin-right: 4px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 8px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--panel-alt);
    color: var(--text);
    font-size: 12px;
    white-space: nowrap;
  }
  .pill .label { color: var(--dim); }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--amber);
    display: inline-block;
  }
  .dot.ok { background: var(--green); }
  .dot.err { background: var(--red); }
  .spacer { flex: 1; }
  .btn {
    background: var(--panel-alt);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 4px 10px;
    font-family: var(--mono);
    font-size: 12px;
    cursor: pointer;
  }
  .btn:hover { border-color: var(--cyan); color: var(--cyan); }
  .btn.primary { background: #1f6feb; border-color: #388bfd; color: #fff; }
  .btn.primary:hover { background: #388bfd; color: #fff; }
  .btn.danger { background: #da3633; border-color: #f85149; color: #fff; }
  .btn.danger:hover { background: #f85149; color: #fff; }
  .main {
    flex: 1;
    display: flex;
    min-height: 0;
  }
  .sidebar {
    width: 260px;
    background: var(--panel);
    border-right: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .sidebar.hidden { display: none; }
  .side-section {
    padding: 10px 12px;
    border-bottom: 1px solid var(--border);
  }
  .side-title {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.6px;
    color: var(--dim);
    margin-bottom: 8px;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .chip {
    background: var(--panel-alt);
    border: 1px solid var(--border);
    border-radius: 4px;
    color: var(--cyan);
    padding: 2px 7px;
    font-family: var(--mono);
    font-size: 11px;
    cursor: pointer;
  }
  .chip:hover { border-color: var(--cyan); background: #1f2937; }
  .vfs-list {
    flex: 1;
    overflow-y: auto;
    padding: 8px 10px;
  }
  .vfs-item {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    text-align: left;
    background: transparent;
    border: 0;
    color: var(--text);
    padding: 4px 6px;
    border-radius: 4px;
    font-family: var(--mono);
    font-size: 12px;
    cursor: pointer;
  }
  .vfs-item:hover { background: var(--panel-alt); color: var(--cyan); }
  .vfs-item.indent { padding-left: 18px; color: var(--dim); }
  .vfs-item.indent:hover { color: var(--text); }
  .vfs-badge {
    font-size: 10px;
    padding: 0 4px;
    border-radius: 3px;
    border: 1px solid var(--border);
    color: var(--dim);
  }
  .terminal-wrap {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .output {
    flex: 1;
    overflow-y: auto;
    padding: 14px 18px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .line-cmd {
    color: var(--cyan);
    margin-top: 10px;
    font-weight: 600;
  }
  .line-out {
    color: var(--text);
    margin: 2px 0;
  }
  .line-event {
    color: var(--green);
    margin: 4px 0;
  }
  .line-warn {
    color: var(--amber);
    margin: 4px 0;
  }
  .line-err {
    color: var(--red);
    margin: 4px 0;
  }
  .cursor {
    display: inline-block;
    width: 7px;
    height: 14px;
    background: var(--cyan);
    vertical-align: middle;
    margin-left: 2px;
    animation: blink 1s steps(2, start) infinite;
  }
  @keyframes blink { to { visibility: hidden; } }
  .input-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    background: var(--panel);
    border-top: 1px solid var(--border);
  }
  .prompt-glyph {
    color: var(--cyan);
    font-weight: 700;
    font-size: 15px;
    user-select: none;
  }
  .cmd-input {
    flex: 1;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 8px 10px;
    font-family: var(--mono);
    font-size: 13px;
    outline: none;
  }
  .cmd-input:focus { border-color: var(--cyan); }
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(1, 4, 9, 0.78);
    display: none;
    align-items: center;
    justify-content: center;
    padding: 16px;
    z-index: 50;
  }
  .modal-backdrop.open { display: flex; }
  .modal {
    width: 100%;
    max-width: 480px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 18px;
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.6);
  }
  .modal.danger { border-color: var(--red); }
  .modal.warn { border-color: var(--amber); }
  .modal h3 {
    margin: 0 0 10px 0;
    font-size: 15px;
  }
  .modal.danger h3 { color: var(--red); }
  .modal.warn h3 { color: var(--amber); }
  .modal-meta {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px;
    margin: 10px 0 14px 0;
    white-space: pre-wrap;
    word-break: break-all;
    font-size: 12px;
  }
  .auth-tabs {
    display: flex;
    gap: 6px;
    margin-bottom: 12px;
  }
  .auth-tab {
    flex: 1;
    background: var(--bg);
    color: var(--dim);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 5px 8px;
    font-family: var(--mono);
    font-size: 12px;
    cursor: pointer;
  }
  .auth-tab.active {
    color: var(--cyan);
    border-color: var(--cyan);
    background: var(--panel-alt);
  }
  .hidden { display: none !important; }
  .modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
  @media (max-width: 780px) {
    .sidebar { display: none; }
  }
</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <span class="brand">z-harness</span>
    <span class="pill"><span id="conn-dot" class="dot"></span><span id="conn-text">Connecting</span></span>
    <span class="pill"><span class="label">node</span><strong id="st-node">-</strong></span>
    <span class="pill"><span class="label">brain</span><strong id="st-brain">-</strong></span>
    <span class="pill"><span class="label">nodes</span><strong id="st-nodes">0</strong></span>
    <span class="pill"><span class="label">gate</span><strong id="st-gate">-</strong></span>
    <span class="spacer"></span>
    <button id="btn-sidebar" class="btn" type="button">VFS</button>
    <button id="btn-clear" class="btn" type="button">Clear</button>
  </header>

  <div class="main">
    <aside id="sidebar" class="sidebar">
      <div class="side-section">
        <div class="side-title">Quick Commands</div>
        <div class="chips">
          <button class="chip" data-cmd="/status">/status</button>
          <button class="chip" data-cmd="/brain list">/brain</button>
          <button class="chip" data-cmd="/net links">/net links</button>
          <button class="chip" data-cmd="/edge nodes">/edge</button>
          <button class="chip" data-cmd="/gate status">/gate</button>
          <button class="chip" data-cmd="/ls /">/ls /</button>
          <button class="chip" data-cmd="/help">/help</button>
        </div>
      </div>
      <div class="side-title" style="padding: 10px 12px 0 12px;">Virtual Filesystem</div>
      <div id="vfs-list" class="vfs-list"></div>
    </aside>

    <section class="terminal-wrap">
      <div id="output" class="output" role="log" aria-live="polite"></div>
      <form id="input-form" class="input-bar">
        <span class="prompt-glyph">&#10095;</span>
        <input id="cmd-input" class="cmd-input" type="text" autocomplete="off" spellcheck="false" placeholder="Type a message or /help (Up/Down for history, Ctrl+L to clear)" />
        <button id="btn-send" class="btn primary" type="submit">Send</button>
      </form>
    </section>
  </div>
</div>

<div id="auth-modal" class="modal-backdrop">
  <div class="modal">
    <h3>Authenticate Web CLI</h3>
    <div id="auth-tabs" class="auth-tabs hidden">
      <button id="tab-password" class="auth-tab active" type="button">Account</button>
      <button id="tab-token" class="auth-tab" type="button">Access Token</button>
    </div>
    <form id="auth-form">
      <div id="auth-password-fields" class="hidden">
        <input id="auth-username" class="cmd-input" style="width:100%;margin-bottom:8px;" type="text" placeholder="Username" autocomplete="username" />
        <input id="auth-password" class="cmd-input" style="width:100%;margin-bottom:10px;" type="password" placeholder="Password" autocomplete="current-password" />
      </div>
      <div id="auth-token-fields" class="hidden">
        <p style="margin:0 0 8px 0;color:var(--dim);font-size:12px;">Enter <code>EDGE_WEB_TOKEN</code> or <code>EDGE_HUB_TOKEN</code>.</p>
        <input id="auth-token" class="cmd-input" style="width:100%;margin-bottom:10px;" type="password" placeholder="Access token" autocomplete="off" />
      </div>
      <div id="auth-err" style="color:var(--red);font-size:12px;margin-bottom:8px;min-height:16px;"></div>
      <div class="modal-actions">
        <button class="btn primary" type="submit">Unlock</button>
      </div>
    </form>
  </div>
</div>

<div id="approval-modal" class="modal-backdrop">
  <div id="approval-card" class="modal warn">
    <h3 id="approval-title">Execution Approval Required</h3>
    <div id="approval-meta" class="modal-meta"></div>
    <div class="modal-actions">
      <button id="btn-reject" class="btn" type="button">Reject</button>
      <button id="btn-approve" class="btn primary" type="button">Allow once</button>
    </div>
  </div>
</div>

<script>
(() => {
  const REQUIRE_AUTH = ${requireAuthLiteral};
  const ALLOW_PASSWORD_AUTH = ${allowPasswordLiteral};
  const ALLOW_TOKEN_AUTH = ${allowTokenLiteral};
  const SESSION_KEY = 'z_harness_web_cli_session';
  const outputEl = document.getElementById('output');
  const formEl = document.getElementById('input-form');
  const inputEl = document.getElementById('cmd-input');
  const vfsListEl = document.getElementById('vfs-list');
  const sidebarEl = document.getElementById('sidebar');
  const connDot = document.getElementById('conn-dot');
  const connText = document.getElementById('conn-text');
  const stNode = document.getElementById('st-node');
  const stBrain = document.getElementById('st-brain');
  const stNodes = document.getElementById('st-nodes');
  const stGate = document.getElementById('st-gate');

  const authModal = document.getElementById('auth-modal');
  const authForm = document.getElementById('auth-form');
  const authTabs = document.getElementById('auth-tabs');
  const tabPassword = document.getElementById('tab-password');
  const tabToken = document.getElementById('tab-token');
  const authPasswordFields = document.getElementById('auth-password-fields');
  const authTokenFields = document.getElementById('auth-token-fields');
  const authUsername = document.getElementById('auth-username');
  const authPassword = document.getElementById('auth-password');
  const authInput = document.getElementById('auth-token');
  const authErr = document.getElementById('auth-err');
  let authMode = ALLOW_PASSWORD_AUTH ? 'password' : 'token';

  function updateAuthMode(nextMode) {
    authMode = nextMode;
    authErr.textContent = '';
    if (ALLOW_PASSWORD_AUTH && ALLOW_TOKEN_AUTH) {
      authTabs.classList.remove('hidden');
    } else {
      authTabs.classList.add('hidden');
    }
    const usePwd = authMode === 'password' && ALLOW_PASSWORD_AUTH;
    authPasswordFields.classList.toggle('hidden', !usePwd);
    authTokenFields.classList.toggle('hidden', usePwd);
    tabPassword.classList.toggle('active', usePwd);
    tabToken.classList.toggle('active', !usePwd);
    if (authModal.classList.contains('open')) {
      (usePwd ? authUsername : authInput).focus();
    }
  }
  updateAuthMode(authMode);
  tabPassword.addEventListener('click', () => updateAuthMode('password'));
  tabToken.addEventListener('click', () => updateAuthMode('token'));

  const approvalModal = document.getElementById('approval-modal');
  const approvalCard = document.getElementById('approval-card');
  const approvalTitle = document.getElementById('approval-title');
  const approvalMeta = document.getElementById('approval-meta');
  const btnApprove = document.getElementById('btn-approve');
  const btnReject = document.getElementById('btn-reject');

  let ws = null;
  let authed = false;
  let busy = false;
  let activeTurnBlock = null;
  let activeCursor = null;
  let pendingApprovalId = null;
  let reconnectTimer = null;
  const history = [];
  let historyIdx = -1;

  function scrollBottom() {
    outputEl.scrollTop = outputEl.scrollHeight;
  }

  function appendLine(text, cls) {
    const div = document.createElement('div');
    div.className = cls || 'line-out';
    div.textContent = text;
    outputEl.appendChild(div);
    scrollBottom();
    return div;
  }

  function ensureTurnBlock() {
    if (!activeTurnBlock) {
      activeTurnBlock = document.createElement('div');
      activeTurnBlock.className = 'line-out';
      outputEl.appendChild(activeTurnBlock);
    }
    return activeTurnBlock;
  }

  function setBusy(nextBusy) {
    busy = nextBusy;
    if (nextBusy) {
      const block = ensureTurnBlock();
      if (!activeCursor) {
        activeCursor = document.createElement('span');
        activeCursor.className = 'cursor';
        block.appendChild(activeCursor);
      }
    } else {
      if (activeCursor && activeCursor.parentNode) {
        activeCursor.parentNode.removeChild(activeCursor);
      }
      activeCursor = null;
      activeTurnBlock = null;
    }
    scrollBottom();
  }

  function appendStreamChunk(chunk) {
    const block = ensureTurnBlock();
    const textNode = document.createTextNode(chunk);
    if (activeCursor && activeCursor.parentNode === block) {
      block.insertBefore(textNode, activeCursor);
    } else {
      block.appendChild(textNode);
    }
    scrollBottom();
  }

  function setConn(state, label) {
    connDot.className = 'dot' + (state === 'ok' ? ' ok' : state === 'err' ? ' err' : '');
    connText.textContent = label;
  }

  function renderStatus(st) {
    if (!st) return;
    stNode.textContent = st.localNode || '-';
    stBrain.textContent = st.activeBrain || 'none';
    stNodes.textContent = String(st.onlineNodes || 0) + '/' + String(st.totalNodes || 0);
    stGate.textContent = (st.gateMode || '-') + (st.dangerGuard ? ' + guard' : '');
    renderVfsSidebar(st.vfsNodes || []);
  }

  function renderVfsSidebar(nodes) {
    vfsListEl.innerHTML = '';
    const sysEntries = [
      { label: '/sys/nodes', cmd: '/cat /sys/nodes', badge: 'sys' },
      { label: '/sys/links', cmd: '/cat /sys/links', badge: 'sys' },
      { label: '/sys/brains', cmd: '/cat /sys/brains', badge: 'sys' }
    ];
    for (const item of sysEntries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'vfs-item';
      btn.innerHTML = '<span class="vfs-badge">' + item.badge + '</span><span>' + item.label + '</span>';
      btn.addEventListener('click', () => sendLine(item.cmd));
      vfsListEl.appendChild(btn);
    }
    for (const node of nodes) {
      const nBtn = document.createElement('button');
      nBtn.type = 'button';
      nBtn.className = 'vfs-item';
      nBtn.innerHTML = '<span class="vfs-badge">' + (node.platform || 'node') + '</span><span>/' + node.name + '</span>';
      nBtn.addEventListener('click', () => sendLine('/ls /' + node.name));
      vfsListEl.appendChild(nBtn);
      for (const alias of (node.roots || [])) {
        const rBtn = document.createElement('button');
        rBtn.type = 'button';
        rBtn.className = 'vfs-item indent';
        rBtn.textContent = '└─ /' + node.name + '/' + alias;
        rBtn.addEventListener('click', () => sendLine('/ls /' + node.name + '/' + alias));
        vfsListEl.appendChild(rBtn);
      }
    }
  }

  function sendJson(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function sendLine(raw) {
    const line = raw.trim();
    if (!line || !authed) return;
    history.push(line);
    if (history.length > 100) history.shift();
    historyIdx = history.length;
    appendLine('❯ ' + line, 'line-cmd');
    sendJson({ type: 'input', line });
  }

  function openApproval(id, req) {
    pendingApprovalId = id;
    const isDanger = Boolean(req.dangerous || req.dangerRule);
    approvalCard.className = 'modal ' + (isDanger ? 'danger' : 'warn');
    approvalTitle.textContent = isDanger
      ? 'HIGH-RISK OPERATION (Danger Guard)'
      : 'Execution Approval Required';
    const lines = [];
    if (req.targetNodeName) lines.push('Node:    ' + req.targetNodeName);
    lines.push(
      'Origin:  ' + (req.originNodeId || 'local'),
      'Action:  ' + (req.kind || '-'),
      'Target:  ' + (req.targetPath || '-')
    );
    if (req.command) lines.push('Command: ' + req.command);
    if (req.dangerRule) lines.push('Rule:    ' + req.dangerRule);
    lines.push('Reason:  ' + (req.reason || 'Confirmation required'));
    approvalMeta.textContent = lines.join('\\n');
    btnApprove.className = isDanger ? 'btn danger' : 'btn primary';
    approvalModal.classList.add('open');
  }

  function closeApproval() {
    pendingApprovalId = null;
    approvalModal.classList.remove('open');
  }

  function connect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = proto + '//' + location.host + '/ws';
    setConn('warn', 'Connecting');
    ws = new WebSocket(url);

    ws.addEventListener('open', () => {
      const savedSession = sessionStorage.getItem(SESSION_KEY) || '';
      if (REQUIRE_AUTH) {
        if (savedSession) {
          sendJson({ type: 'auth', sessionToken: savedSession });
        } else {
          setConn('warn', 'Auth required');
          authModal.classList.add('open');
          updateAuthMode(authMode);
        }
      }
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'auth-required') {
        authed = false;
        setConn('warn', 'Auth required');
        authModal.classList.add('open');
        updateAuthMode(authMode);
        return;
      }
      if (msg.type === 'auth-error') {
        authed = false;
        sessionStorage.removeItem(SESSION_KEY);
        authErr.textContent = msg.error || 'Authentication failed';
        authModal.classList.add('open');
        updateAuthMode(authMode);
        return;
      }
      if (msg.type === 'auth-ok') {
        authed = true;
        if (msg.sessionToken) {
          sessionStorage.setItem(SESSION_KEY, msg.sessionToken);
        }
        authPassword.value = '';
        authInput.value = '';
        authErr.textContent = '';
        authModal.classList.remove('open');
        setConn('ok', 'Connected');
        inputEl.focus();
        return;
      }
      if (msg.type === 'status') {
        renderStatus(msg.status);
        return;
      }
      if (msg.type === 'turn-start') {
        setBusy(true);
        return;
      }
      if (msg.type === 'output') {
        if (busy) {
          appendStreamChunk(msg.chunk || '');
        } else {
          appendLine((msg.chunk || '').replace(/\\n$/, ''), 'line-out');
        }
        return;
      }
      if (msg.type === 'turn-end') {
        setBusy(false);
        return;
      }
      if (msg.type === 'event') {
        const cls = msg.level === 'warn' ? 'line-warn' : msg.level === 'error' ? 'line-err' : 'line-event';
        appendLine(msg.text || '', cls);
        return;
      }
      if (msg.type === 'approval-request') {
        openApproval(msg.id, msg.request || {});
        return;
      }
      if (msg.type === 'approval-resolved') {
        if (pendingApprovalId === msg.id) {
          closeApproval();
        }
        appendLine(
          msg.approved ? '[gate] Approved once.' : '[gate] Rejected.',
          msg.approved ? 'line-event' : 'line-warn'
        );
      }
    });

    ws.addEventListener('close', () => {
      authed = false;
      setBusy(false);
      closeApproval();
      setConn('err', 'Disconnected');
      reconnectTimer = setTimeout(connect, 2000);
    });
  }

  formEl.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = inputEl.value;
    inputEl.value = '';
    sendLine(val);
  });

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp') {
      if (history.length === 0) return;
      e.preventDefault();
      historyIdx = Math.max(0, historyIdx - 1);
      inputEl.value = history[historyIdx] || '';
    } else if (e.key === 'ArrowDown') {
      if (history.length === 0) return;
      e.preventDefault();
      historyIdx = Math.min(history.length, historyIdx + 1);
      inputEl.value = history[historyIdx] || '';
    } else if (e.ctrlKey && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      outputEl.innerHTML = '';
    }
  });

  authForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (authMode === 'password' && ALLOW_PASSWORD_AUTH) {
      const username = authUsername.value.trim();
      const password = authPassword.value;
      if (!username || !password) {
        authErr.textContent = 'Username and password are required.';
        return;
      }
      sendJson({ type: 'auth', username, password });
      return;
    }
    const token = authInput.value.trim();
    if (!token) {
      authErr.textContent = 'Token is required.';
      return;
    }
    sendJson({ type: 'auth', token });
  });

  btnApprove.addEventListener('click', () => {
    if (!pendingApprovalId) return;
    sendJson({ type: 'approval-response', id: pendingApprovalId, approved: true });
    closeApproval();
  });

  btnReject.addEventListener('click', () => {
    if (!pendingApprovalId) return;
    sendJson({ type: 'approval-response', id: pendingApprovalId, approved: false });
    closeApproval();
  });

  document.getElementById('btn-clear').addEventListener('click', () => {
    outputEl.innerHTML = '';
  });

  document.getElementById('btn-sidebar').addEventListener('click', () => {
    sidebarEl.classList.toggle('hidden');
  });

  for (const chip of document.querySelectorAll('.chip')) {
    chip.addEventListener('click', () => {
      const cmd = chip.getAttribute('data-cmd');
      if (cmd) sendLine(cmd);
    });
  }

  connect();
})();
</script>
</body>
</html>
`
}
