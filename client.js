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

    /**
     * 面板 id。侧栏图标（sidebar.panellist 的 id）与整页（main 的 key）
     * 必须用同一个值，DSH 才能把两者对应起来。
     */
    const PANEL_ID = 'windows-desktop'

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

    /**
     * 侧栏图标：一台显示器 + 内部的信号线，与 icon.svg 同构。
     *
     * 关键契约：DSH 的 PanelIcon 用
     *   renderSlot('sidebar.panellist', { size, active }, { only: id })
     * 调用这里，外层 PanelRow 已经把它包成一个 <button>（带 tooltip、
     * aria-current 和点击 selectPanel）。所以这里只能返回**图标本身**，
     * 绝对不能再套 <button> —— 否则就是按钮嵌按钮，HTML 非法且会把
     * 侧栏 36px 的行高撑坏。
     *
     * 画法：只有描边 + currentColor，不依赖任何 bg-* 变量去"挖空" ——
     * 侧栏背景在折叠/展开、亮/暗主题下不止一种，挖空会和背景对不上。
     * 也不放彩色状态点：18px 下那个点会变成噪点，DSH 官方侧栏图标
     * 一律是单色线性，跟着走才不突兀。
     */
    function DesktopIcon({ size, active } = {}) {
      const px = typeof size === 'number' && size > 0 ? size : 18
      const tone = active ? 1 : 0.72
      return h(
        'svg',
        {
          width: px,
          height: px,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        // 显示器外框。
        h('rect', {
          x: 2.6,
          y: 4.2,
          width: 18.8,
          height: 13,
          rx: 2.2,
          stroke: 'currentColor',
          strokeWidth: active ? 1.9 : 1.6,
          opacity: tone,
        }),
        // 屏幕里的一条折线：暗示这是实时画面，而不是一个静态窗口。
        // 18px 下最多容纳 3 个转折，再多就糊成一团。
        h('path', {
          d: 'M7 12.6l2.6-3 2.4 5 2.4-3.2h2.6',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          opacity: tone,
        }),
        // 底座。
        h('path', {
          d: 'M9.2 20.3h5.6M12 17.2v3.1',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          opacity: tone,
        }),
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
            // embed=1：让 viewer 页收起自带的标题栏/状态栏，
            // 因为外层 DesktopShell 已经画了一份。
            src: VIEWER_ROUTE + '?embed=1',
            style: S.frame,
            title: '远端桌面画面',
            allow: 'fullscreen',
          }),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 侧栏入口。
        //
        // 只需要注册图标：DSH 的 PanelRow 会把它包成按钮，点击时自己调
        // layout.selectPanel(id)，并维护 aria-current 与 tooltip。
        // 早期版本在这里自己套了一层 button 并手动 selectPanel，
        // 结果是按钮嵌按钮、点击触发两次。
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 27, label: 'Windows' },
            DesktopIcon,
          ),
        )
        // 整页：key 必须与上面的 id 一致，PanelRow 才能把图标和面板对应起来。
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID, label: 'Windows' }, DesktopShell),
        )
      },
    }
  },
})
