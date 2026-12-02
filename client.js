/**
 * dsh-windows-desktop 浏览器半：侧栏「Windows 桌面」+ 整页画面。
 *
 * 设计取舍：这里**不实现播放器**。画面由 host 侧的 `/viewer` 页面负责，
 * 本组件只做两件事：
 *   1. 在侧栏注册一个入口（图标 + 标签）；
 *   2. 在整页里用一个 iframe 把 `/viewer` 嵌进来。
 *
 * 这样做的好处：
 *   - 同一份画面逻辑同时服务于 DSH 侧栏和普通浏览器，不需要维护两套；
 *   - 不依赖 DSH 的 slot props / 主题 API 细节，宿主升级时更不容易坏；
 *   - MJPEG 的 `<img>` 在 iframe 里照样工作，没有跨源或 CSP 问题。
 *
 * 数据面（全部在 host 侧算好）：
 *   GET  /plugins/dsh-windows-desktop/viewer   抓屏页（iframe 的目标）
 *   GET  /plugins/dsh-windows-desktop/status   通道状态
 *   POST /plugins/dsh-windows-desktop/restart  重启通道
 */

window.__ModuleLoader__.load({
  id: 'dsh-windows-desktop',
  factory: (require) => {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React
    const h = React.createElement

    const PREFIX = '/plugins/dsh-windows-desktop'
    const VIEWER_ROUTE = PREFIX + '/viewer'
    const STATUS_ROUTE = PREFIX + '/status'

    const TEXT = 'var(--dsw-alias-label-primary)'
    const MUTED = 'var(--dsw-alias-label-secondary)'
    const LINE = 'var(--dsw-alias-border-l1)'
    const LAYER1 = 'var(--dsw-alias-bg-layer-1)'
    const BRAND = 'var(--dsw-alias-brand-primary)'

    const S = {
      page: {
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--dsw-alias-bg-base)',
        color: TEXT,
        overflow: 'hidden',
      },
      bar: {
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        padding: '8px 14px',
        borderBottom: `1px solid ${LINE}`,
        flex: 'none',
        fontSize: '12px',
      },
      title: { fontWeight: 620, fontSize: '13px', letterSpacing: '-.01em' },
      muted: { color: MUTED, fontSize: '11px' },
      grow: { flex: 1 },
      dot: (state) => ({
        width: '7px',
        height: '7px',
        borderRadius: '50%',
        flex: 'none',
        background:
          state === 'live'
            ? 'var(--dsw-alias-state-success-primary)'
            : state === 'error'
              ? 'var(--dsw-alias-state-error-primary)'
              : 'var(--dsw-alias-state-idle-primary)',
      }),
      btn: {
        border: `1px solid ${LINE}`,
        background: LAYER1,
        color: TEXT,
        borderRadius: '7px',
        padding: '4px 10px',
        fontSize: '12px',
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      btnPrimary: {
        border: `1px solid ${BRAND}`,
        background: BRAND,
        color: '#fff',
        borderRadius: '7px',
        padding: '4px 10px',
        fontSize: '12px',
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      frameWrap: { flex: 1, minHeight: 0, display: 'flex' },
      frame: { flex: 1, border: 'none', width: '100%', background: '#0f1115' },
    }

    /** 侧栏图标：一块屏幕 + 一个绿点，与 icon.svg 同构。 */
    function DesktopIcon() {
      return h(
        'svg',
        { width: 18, height: 18, viewBox: '0 0 64 64', 'aria-hidden': 'true' },
        h('rect', { x: 4, y: 10, width: 56, height: 38, rx: 4, fill: 'currentColor', opacity: 0.85 }),
        h('rect', { x: 9, y: 15, width: 21, height: 12, rx: 2, fill: 'var(--dsw-alias-bg-base)' }),
        h('rect', { x: 34, y: 15, width: 21, height: 12, rx: 2, fill: 'var(--dsw-alias-bg-base)', opacity: 0.6 }),
        h('rect', { x: 9, y: 31, width: 46, height: 12, rx: 2, fill: 'var(--dsw-alias-bg-base)', opacity: 0.4 }),
        h('rect', { x: 24, y: 50, width: 16, height: 3, rx: 1.5, fill: 'currentColor', opacity: 0.6 }),
        h('rect', { x: 17, y: 55, width: 30, height: 3, rx: 1.5, fill: 'currentColor', opacity: 0.6 }),
        h('circle', { cx: 53, cy: 12, r: 4.5, fill: '#35c759' }),
      )
    }

    /** 整页：工具栏 + iframe。 */
    function DesktopShell() {
      const [status, setStatus] = useState(null)
      const [error, setError] = useState('')
      const frameRef = useRef(null)

      const poll = useCallback(async () => {
        try {
          const response = await fetch(STATUS_ROUTE, { headers: { accept: 'application/json' } })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          const payload = await response.json()
          setStatus(payload)
          setError('')
        } catch (cause) {
          setError(String(cause && cause.message ? cause.message : cause))
        }
      }, [])

      useEffect(() => {
        void poll()
        const timer = setInterval(() => void poll(), 10000)
        return () => clearInterval(timer)
      }, [poll])

      const reload = useCallback(() => {
        const node = frameRef.current
        if (node) node.src = VIEWER_ROUTE + '?t=' + Date.now()
      }, [])

      const restart = useCallback(async () => {
        try {
          await fetch(PREFIX + '/restart', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
        } catch {
          /* 重启失败下面会重新轮询出错误 */
        }
        setTimeout(reload, 800)
      }, [reload])

      const live = status && status.ready === true && status.hasFrame === true
      const state = error ? 'error' : live ? 'live' : 'idle'

      return h(
        'div',
        { style: S.page },
        h(
          'div',
          { style: S.bar },
          h('span', { style: S.dot(state) }),
          h('span', { style: S.title }, 'Windows 桌面'),
          status && status.host ? h('span', { style: S.muted }, status.host) : null,
          live
            ? h('span', { style: S.muted }, '原始 ' + (status.frameBytes ? Math.round(status.frameBytes / 1024) + ' KB/帧' : ''))
            : null,
          h('span', { style: S.grow }),
          error ? h('span', { style: { ...S.muted, color: 'var(--dsw-alias-state-error-primary)' } }, error) : null,
          h('button', { type: 'button', style: S.btn, onClick: reload }, '重新载入画面'),
          h('button', { type: 'button', style: S.btnPrimary, onClick: restart }, '重连通道'),
        ),
        h(
          'div',
          { style: S.frameWrap },
          h('iframe', {
            ref: frameRef,
            src: VIEWER_ROUTE,
            style: S.frame,
            title: '远端桌面画面',
            allow: 'fullscreen',
          }),
        ),
      )
    }

    return {
      // layout 提供 selectPanel，用来让侧栏图标点一下就跳到整页。
      // 它是 DSH 的 Client 服务，缺失时下面的可选调用会静默降级。
      inject: ['slots', 'layout'],
      apply(ctx) {
        // 侧栏入口：点一下直接打开整页面板。
        // DSH 的侧栏图标本身不带导航，需要显式调 layout.selectPanel。
        const openPanel = () => {
          try {
            ctx.layout?.selectPanel?.('windows-desktop')
          } catch {
            // layout 服务不在时静默：用户仍可从侧栏手动进入。
          }
        }

        function DesktopEntry() {
          const Icon = DesktopIcon
          return h(
            'button',
            {
              type: 'button',
              onClick: openPanel,
              title: 'Windows 桌面',
              'aria-label': 'Windows 桌面',
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                width: '100%',
                padding: '6px 10px',
                border: '1px solid transparent',
                borderRadius: '7px',
                background: 'transparent',
                color: TEXT,
                font: 'inherit',
                fontSize: '12px',
                cursor: 'pointer',
                textAlign: 'left',
              },
            },
            h(Icon),
            h('span', null, 'Windows'),
          )
        }

        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: 'windows-desktop', order: 27, label: 'Windows' },
            DesktopEntry,
          ),
        )
        // 整页。
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: 'windows-desktop', label: 'Windows' }, DesktopShell),
        )
      },
    }
  },
})
