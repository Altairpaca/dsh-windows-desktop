/**
 * 抓屏页：一个自包含的 HTML，浏览器和 DSH 侧栏都以 iframe 方式嵌入它。
 *
 * 为什么是「一个 HTML 页面」而不是 React 客户端组件：
 *   1. 同一份 UI 可以同时给 DSH（iframe）和普通浏览器（新标签）用；
 *   2. 不需要写 client bundle、不需要跟 DSH 的 slot / 主题 API 绑死；
 *   3. 页面与画面同源，`<img src="stream/<token>">` 直接就能播，
 *      不会碰到任何跨源或 CSP 问题。
 *
 * 这个文件是纯粹的字符串模板，服务端渲染时把配置注入进去。
 */

/**
 * 渲染抓屏页面。
 * @param {object} options
 * @param {string} options.prefix      路由前缀，如 /plugins/dsh-windows-desktop
 * @param {number} options.refreshSeconds 没有画面时的状态轮询间隔
 * @param {string} options.host        被控机别名（只用于展示）
 * @returns {string}
 */
export function renderViewerHtml({ prefix, refreshSeconds, host, embed = false }) {
  // embed=true：页面被 iframe 嵌进 DSH 的 main 面板时使用。
  // 那时外层已经有工具栏（重连/全屏/状态），这里再画一条就是双层标题栏。
  // 所以 embed 模式下只保留画面本身，控件全部交给外层。
  return `<!doctype html>
<html lang="zh-CN"${embed ? ' data-embed="1"' : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Windows 桌面</title>
<style>
  :root {
    color-scheme: dark light;
    --bg: #0f1115;
    --fg: #e8eaed;
    --muted: #9aa0a6;
    --line: rgba(255,255,255,.12);
    --accent: #4c8dff;
    --danger: #ff5c5c;
    --ok: #35c759;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    background: var(--bg);
    color: var(--fg);
    font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  header {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--line);
    flex: none;
  }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); flex: none; }
  .dot.live { background: var(--ok); }
  .dot.error { background: var(--danger); }
  .title { font-weight: 600; letter-spacing: -.01em; }
  .meta { color: var(--muted); font-size: 11px; }
  .grow { flex: 1; }
  button {
    font: inherit;
    font-size: 12px;
    color: var(--fg);
    background: rgba(255,255,255,.06);
    border: 1px solid var(--line);
    border-radius: 6px;
    padding: 4px 10px;
    cursor: pointer;
  }
  button:hover { background: rgba(255,255,255,.12); }
  button:disabled { opacity: .45; cursor: default; }
  main {
    flex: 1;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 10px;
    overflow: hidden;
  }
  #stage {
    max-width: 100%;
    max-height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  /* fill：图片撑满可用区域，保持比例 */
  #frame {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    display: block;
    border-radius: 4px;
    background: #000;
    /* 图片还没到时不要闪白 */
    min-width: 1px;
    min-height: 1px;
  }
  #placeholder {
    color: var(--muted);
    text-align: center;
    padding: 24px;
    line-height: 1.7;
  }
  #placeholder code {
    background: rgba(255,255,255,.08);
    padding: 1px 5px;
    border-radius: 4px;
    font-size: 11px;
  }
  footer {
    flex: none;
    display: flex;
    gap: 12px;
    align-items: center;
    padding: 6px 12px;
    border-top: 1px solid var(--line);
    color: var(--muted);
    font-size: 11px;
  }
  /* 被 iframe 嵌入时：外层已有工具栏，这里不再重复。 */
  html[data-embed="1"] header,
  html[data-embed="1"] footer { display: none; }
  html[data-embed="1"] main { padding: 0; }
  html[data-embed="1"] #frame { border-radius: 0; }
</style>
</head>
<body>
<header>
  <span class="dot" id="dot"></span>
  <span class="title">Windows 桌面</span>
  <span class="meta" id="hostLabel">${escapeHtml(host)}</span>
  <span class="grow"></span>
  <button id="btnRestart" title="重启抓屏通道">重连</button>
  <button id="btnFullscreen" title="全屏">全屏</button>
</header>

<main>
  <div id="stage">
    <div id="placeholder">正在连接抓屏通道…</div>
  </div>
</main>

<footer>
  <span id="stats">等待首帧</span>
  <span class="grow"></span>
  <span id="hint"></span>
</footer>

<script>
(function () {
  'use strict'

  var PREFIX = ${JSON.stringify(prefix)}
  var REFRESH_MS = ${Number(refreshSeconds) * 1000}

  var dot = document.getElementById('dot')
  var stage = document.getElementById('stage')
  var stats = document.getElementById('stats')
  var hint = document.getElementById('hint')
  var placeholder = document.getElementById('placeholder')
  var btnRestart = document.getElementById('btnRestart')
  var btnFullscreen = document.getElementById('btnFullscreen')

  var img = null
  var tokenExpiresAt = 0
  var frameCount = 0
  var startedAt = 0
  var refreshTimer = null

  function setState(state, text) {
    dot.className = 'dot' + (state === 'live' ? ' live' : state === 'error' ? ' error' : '')
    if (text) hint.textContent = text
  }

  function showPlaceholder(text) {
    if (img) { img.remove(); img = null }
    stage.innerHTML = '<div id="placeholder"></div>'
    placeholder = document.getElementById('placeholder')
    placeholder.textContent = text
  }

  function startStream(token) {
    if (img) { img.remove() }
    img = document.createElement('img')
    img.id = 'frame'
    img.alt = '远端桌面画面'
    img.draggable = false
    // 关键：MJPEG。浏览器收到新的 image/jpeg part 就自动重绘。
    img.src = PREFIX + '/stream/' + token
    img.addEventListener('load', onFirstFrame)
    stage.innerHTML = ''
    stage.appendChild(img)
    startedAt = Date.now()
    frameCount = 0
    setState('live', '')
    scheduleRefresh()
  }

  function onFirstFrame() {
    if (frameCount === 0) {
      // MJPEG 的 img 只有第一次拿到画面时触发 load，之后每帧不再触发事件。
      // 所以用轮询 naturalWidth 变化 + 定期刷新 token 来维持。
      setState('live', '')
    }
    frameCount += 1
    updateStats()
  }

  function updateStats() {
    if (!img || !img.naturalWidth) return
    var seconds = Math.max(1, (Date.now() - startedAt) / 1000)
    stats.textContent = img.naturalWidth + '×' + img.naturalHeight
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer)
    // token 到期前主动换一个新的，避免画面凭空卡住。
    var ttl = Math.max(5000, tokenExpiresAt - Date.now() - 30000)
    refreshTimer = setTimeout(function () { void requestToken(true) }, ttl)
  }

  async function requestToken(keepFrame) {
    try {
      var response = await fetch(PREFIX + '/grant', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      if (!response.ok) throw new Error('grant failed: ' + response.status)
      var payload = await response.json()
      tokenExpiresAt = payload.expiresAt
      if (keepFrame && img && img.src) {
        // 只换 src，保留当前画面直到新流的第一帧到达。
        img.src = PREFIX + '/stream/' + payload.token
        scheduleRefresh()
      } else {
        startStream(payload.token)
      }
      setState('live', '')
    } catch (error) {
      setState('error', String(error.message || error))
      if (!keepFrame) showPlaceholder('连接失败。检查被控机是否在线、agent 是否在运行。')
      retryLater()
    }
  }

  function retryLater() {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(function () { void requestToken(false) }, REFRESH_MS)
  }

  btnRestart.addEventListener('click', function () {
    btnRestart.disabled = true
    showPlaceholder('正在重启抓屏通道…')
    fetch(PREFIX + '/restart', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      .catch(function () {})
      .finally(function () {
        setTimeout(function () { btnRestart.disabled = false; void requestToken(false) }, 800)
      })
  })

  btnFullscreen.addEventListener('click', function () {
    var target = document.documentElement
    if (document.fullscreenElement) { void document.exitFullscreen(); return }
    if (target.requestFullscreen) void target.requestFullscreen()
  })

  window.addEventListener('beforeunload', function () {
    if (img) { img.src = 'about:blank' }
    clearTimeout(refreshTimer)
  })

  // 画面长时间不动时提示；这只能看 naturalWidth 之外的时间戳，做不到逐帧，
  // 所以只用一个宽松的兜底。
  setInterval(updateStats, 2000)

  void requestToken(false)
})()
</script>
</body>
</html>`
}

/** 最小 HTML 转义，只用于把配置里的主机名塞进标题。 */
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      default:
        return '&#39;'
    }
  })
}
