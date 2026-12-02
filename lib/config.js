/**
 * 配置解析：把 profile 里的普通对象补成一份完整、带默认值的配置。
 *
 * 不声明 schemastery Config（与本机 dsh-campus-ssh / dsh-bili-linkage 的约定一致）：
 * 所有可调项都是普通对象，改 cordis.patch.yml 里的 config 即改默认值，
 * 插件在 apply 时合并。这样用户不需要理解 DSH 的 schema 机制也能改配置。
 */

const DEFAULTS = {
  enabled: true,

  // ── 被控机 ──────────────────────────────────────────────────────────────
  host: 'altairpaca',
  /** 被控机自己的 tailnet 地址。隧道远端必须写这个，不能写 127.0.0.1。 */
  remoteHost: '',
  /** 被控机上抓屏服务器的监听端口。 */
  remoteFramePort: 8201,
  /** Windows-MCP 在被控机上的监听端口。 */
  remoteMcpPort: 8200,

  // ── 本机回环端口（隧道末端）──────────────────────────────────────────────
  localFramePort: 18201,
  localMcpPort: 18200,

  // ── 帧参数 ──────────────────────────────────────────────────────────────
  stream: {
    fps: 8,
    scale: 0.5,
    quality: 70,
    restartDelayMs: 3000,
    allScreens: false,
  },

  // ── 鉴权 ────────────────────────────────────────────────────────────────
  auth: {
    tokenTtlSeconds: 600,
    /** 帧服务器自身的 X-Frame-Key。留空则自动生成并持久化。 */
    frameKey: '',
  },

  // ── HTTP 路由 ───────────────────────────────────────────────────────────
  routes: {
    prefix: '/plugins/dsh-windows-desktop',
  },

  // ── 页面 ────────────────────────────────────────────────────────────────
  ui: {
    refreshSeconds: 10,
    showInSidebar: true,
  },
}

/** 数值夹逼：把用户填的值收进安全区间，避免 0 fps / 0 缩放这类把循环打死的配置。 */
function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function clampFloat(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** 去掉首尾斜杠后返回规范化前缀；空串会被拒绝并回退到默认值。 */
function normalizePrefix(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  const trimmed = raw.replace(/\/+$/, '')
  if (!trimmed.startsWith('/')) return DEFAULTS.routes.prefix
  return trimmed
}

/** 非空字符串，否则回退。 */
function str(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

/**
 * 合并并校验配置。
 * @param {Record<string, unknown>} raw profile 里给出的 config（可能残缺）
 * @returns 完整配置对象
 */
export function resolveConfig(raw = {}) {
  const stream = raw.stream ?? {}
  const auth = raw.auth ?? {}
  const routes = raw.routes ?? {}
  const ui = raw.ui ?? {}

  return {
    enabled: raw.enabled !== false,

    host: str(raw.host, DEFAULTS.host),
    remoteHost: str(raw.remoteHost, DEFAULTS.remoteHost),
    remoteFramePort: clampInt(raw.remoteFramePort, 1, 65535, DEFAULTS.remoteFramePort),
    remoteMcpPort: clampInt(raw.remoteMcpPort, 1, 65535, DEFAULTS.remoteMcpPort),

    localFramePort: clampInt(raw.localFramePort, 1024, 65535, DEFAULTS.localFramePort),
    localMcpPort: clampInt(raw.localMcpPort, 1024, 65535, DEFAULTS.localMcpPort),

    stream: {
      // 60 fps 是上限：再高没有意义，ImageGrab 也给不出那个速度。
      fps: clampInt(stream.fps, 1, 60, DEFAULTS.stream.fps),
      // 0.1 下限：低于这个尺寸画面已经不可辨认。
      scale: clampFloat(stream.scale, 0.1, 1, DEFAULTS.stream.scale),
      quality: clampInt(stream.quality, 10, 95, DEFAULTS.stream.quality),
      restartDelayMs: clampInt(stream.restartDelayMs, 250, 60000, DEFAULTS.stream.restartDelayMs),
      allScreens: stream.allScreens === true,
    },

    auth: {
      tokenTtlSeconds: clampInt(auth.tokenTtlSeconds, 30, 86400, DEFAULTS.auth.tokenTtlSeconds),
      frameKey: str(auth.frameKey, ''),
    },

    routes: {
      prefix: normalizePrefix(routes.prefix),
    },

    ui: {
      refreshSeconds: clampInt(ui.refreshSeconds, 3, 300, DEFAULTS.ui.refreshSeconds),
      showInSidebar: ui.showInSidebar !== false,
    },
  }
}

export { DEFAULTS }
