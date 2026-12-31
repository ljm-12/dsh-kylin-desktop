#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) stdio server for controlling
 * QiAnXin Browser (Chrome 102 / CDP 1.3) and Chromium-based browsers on Kylin Linux ARM64.
 *
 * Uses only Node 24 built-in fetch + WebSocket and stable Chrome DevTools Protocol 1.3
 * commands so it works completely offline without Playwright/Puppeteer version mismatch.
 */

import { spawn as defaultSpawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const SERVER_NAME = 'dsh-qaxbrowser-mcp'
const SERVER_VERSION = '1.0.0'
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const DEFAULT_CDP_PORT = Number.parseInt(process.env.DSH_QAX_CDP_PORT ?? '9222', 10) || 9222
const EXPLICIT_CDP_URL = Boolean(process.env.DSH_QAX_CDP_URL?.trim())
const DEFAULT_CDP_URL = (process.env.DSH_QAX_CDP_URL ?? `http://127.0.0.1:${DEFAULT_CDP_PORT}`).replace(/\/+$/u, '')
const ALLOW_REMOTE_CDP = process.env.DSH_QAX_ALLOW_REMOTE_CDP === '1'
const AUTO_LAUNCH = process.env.DSH_QAX_AUTO_LAUNCH !== '0'
const ISOLATED_PROFILE_BASENAME = 'qaxbrowser-dsh-cdp'
const LAUNCHER_MANAGED_MARKER = '# Managed by DeepSeek Harness Kylin (qaxbrowser-dsh-cdp)'

const DEFAULT_BROWSER_CANDIDATES = [
  '/usr/bin/qaxbrowser-safe-stable',
  '/opt/qianxin.com/qaxbrowser/qaxbrowser-safe',
  '/usr/bin/qaxbrowser-safe',
  '/usr/bin/qaxbrowser',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
]

const QAX_MAIN_BINARY_RE = /^(?:qaxbrowser-safe-stable|qaxbrowser-safe|qaxbrowser)$/u
const EXCLUDED_PROCESS_TOKENS = [
  'qaxbrowser-dsh-debug',
  'dsh-qaxbrowser-mcp',
  'qaxbrowser-mcp.mjs',
  'seed-qaxbrowser-mcp',
  'integrate-qaxbrowser-launcher',
  'launch-qaxbrowser-debug',
]

function validateCdpUrl(rawUrl, allowRemote = ALLOW_REMOTE_CDP) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid CDP URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported CDP URL protocol: ${parsed.protocol}`)
  }
  const host = parsed.hostname.toLowerCase()
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  if (!loopback && !allowRemote) {
    throw new Error(`Refusing non-loopback CDP host "${parsed.hostname}" (set DSH_QAX_ALLOW_REMOTE_CDP=1 to override)`)
  }
  return parsed.origin
}

export function findBrowserExecutable(explicitPath, env = process.env) {
  if (explicitPath) {
    if (!existsSync(explicitPath)) throw new Error(`Browser executable not found: ${explicitPath}`)
    return explicitPath
  }
  const candidates = [env.DSH_QAX_BIN, ...DEFAULT_BROWSER_CANDIDATES].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    'QiAnXin/Chromium browser executable not found. Pass executablePath or set DSH_QAX_BIN '
    + '(expected e.g. /usr/bin/qaxbrowser-safe-stable).',
  )
}

function getIsolatedProfileDir(homeDir = homedir(), env = process.env) {
  const configured = env.DSH_QAX_USER_DATA_DIR?.trim()
  return configured ? resolve(configured) : join(homeDir, '.config', ISOLATED_PROFILE_BASENAME)
}

export function getCandidateProfileDirs(options = {}) {
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()
  const isolatedDir = getIsolatedProfileDir(home, env)
  const isExcludedProfile = (dirPath) => {
    const normalized = resolve(dirPath)
    return normalized === isolatedDir || basename(normalized) === ISOLATED_PROFILE_BASENAME
  }

  const seen = new Set()
  const dirs = []
  const add = (dirPath) => {
    if (!dirPath) return
    const normalized = resolve(dirPath)
    if (seen.has(normalized) || isExcludedProfile(normalized)) return
    seen.add(normalized)
    dirs.push(normalized)
  }

  if (Array.isArray(options.profileDirs)) {
    for (const dir of options.profileDirs) add(dir)
    return dirs
  }

  if (env.DSH_QAX_PROFILE_DIR?.trim()) add(env.DSH_QAX_PROFILE_DIR.trim())
  add(join(home, '.config', 'qaxbrowser-safe-stable'))
  add(join(home, '.config', 'qaxbrowser-safe'))
  add(join(home, '.config', 'qaxbrowser'))
  add(join(home, '.config', 'qianxin', 'qaxbrowser'))

  const configRoot = join(home, '.config')
  try {
    for (const entry of readdirSync(configRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (/qax/iu.test(entry.name)) {
        add(join(configRoot, entry.name))
      }
    }
  } catch {
    // ~/.config may not exist in minimal environments.
  }

  return dirs
}

export function readDevToolsActivePort(profileDir) {
  const portFile = join(profileDir, 'DevToolsActivePort')
  let raw
  try {
    raw = readFileSync(portFile, 'utf8')
  } catch {
    return null
  }
  const lines = raw.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  if (lines.length === 0) return null
  if (!/^\d+$/u.test(lines[0])) return null
  const port = Number.parseInt(lines[0], 10)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  const wsPath = lines[1] && lines[1].startsWith('/') ? lines[1] : null
  return {
    port,
    wsPath,
    cdpUrl: `http://127.0.0.1:${port}`,
    profileDir,
    portFile,
  }
}

export function isQaxBrowserMainProcess(argv, options = {}) {
  const tokens = Array.isArray(argv)
    ? argv
    : typeof argv === 'string'
      ? argv.trim().split(/\s+/u)
      : []
  if (tokens.length === 0) return false
  const cleaned = tokens.map(part => String(part ?? '')).filter(Boolean)
  if (cleaned.length === 0) return false

  const joined = cleaned.join(' ')
  for (const token of EXCLUDED_PROCESS_TOKENS) {
    if (joined.includes(token)) return false
  }
  if (cleaned.some(arg => arg.startsWith('--type='))) return false

  if (!options.includeIsolated) {
    const isolatedDir = getIsolatedProfileDir(options.homeDir, options.env)
    for (const arg of cleaned) {
      if (arg.includes(ISOLATED_PROFILE_BASENAME)) return false
      if (isolatedDir && arg.includes(isolatedDir)) return false
    }
  }

  const exe = cleaned[0]
  const exeName = basename(exe)
  if (QAX_MAIN_BINARY_RE.test(exeName)) return true

  const customBin = options.env?.DSH_QAX_BIN?.trim()
  if (customBin && (exe === customBin || exeName === basename(customBin))) {
    return !EXCLUDED_PROCESS_TOKENS.some(token => exeName.includes(token))
  }
  return false
}

const LOOPBACK_NO_PROXY_HOSTS = ['127.0.0.1', 'localhost', '::1']

function mergeLoopbackNoProxyValue(currentValue) {
  const entries = String(currentValue ?? '')
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
  const seen = new Set(entries.map(item => item.toLowerCase()))
  for (const host of LOOPBACK_NO_PROXY_HOSTS) {
    if (!seen.has(host)) {
      entries.push(host)
      seen.add(host)
    }
  }
  return entries.join(',')
}

/**
 * Ensure Node 24's built-in fetch/WebSocket bypass HTTP(S)_PROXY for loopback CDP
 * when NODE_USE_ENV_PROXY=1 is active (including when empty no_proxy="" overrides NO_PROXY).
 */
export function ensureLoopbackNoProxy(targetEnv = process.env) {
  if (!targetEnv || targetEnv.NODE_USE_ENV_PROXY !== '1') return false
  if (targetEnv.DSH_QAX_ALLOW_REMOTE_CDP === '1') return false
  targetEnv.NO_PROXY = mergeLoopbackNoProxyValue(targetEnv.NO_PROXY)
  if (Object.prototype.hasOwnProperty.call(targetEnv, 'no_proxy')) {
    targetEnv.no_proxy = mergeLoopbackNoProxyValue(targetEnv.no_proxy)
  }
  return true
}

function defaultReadProcStatus(pid) {
  try {
    return readFileSync(`/proc/${pid}/status`, 'utf8')
  } catch {
    return null
  }
}

export function isZombieProcStatus(statusText) {
  return typeof statusText === 'string' && /^State:\s+Z\b/mu.test(statusText)
}

export function defaultIsPidAlive(pid, killFn = process.kill, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    killFn(pid, 0)
  } catch {
    // ESRCH (process gone) or EPERM (owned by another UID — never the current user's browser).
    return false
  }
  const readProcStatus = options.readProcStatus ?? (
    killFn === process.kill && process.platform === 'linux' ? defaultReadProcStatus : null
  )
  if (readProcStatus) {
    const status = readProcStatus(pid)
    if (isZombieProcStatus(status)) return false
  }
  return true
}

function defaultReadProcCmdline(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`)
    if (!raw || raw.length === 0) return null
    const parts = raw.toString('utf8').split('\0').filter(Boolean)
    return parts.length > 0 ? parts : null
  } catch {
    return null
  }
}

function defaultListProcesses(options = {}) {
  if (process.platform !== 'linux' || !existsSync('/proc')) return []
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : null
  const readProcStatus = options.readProcStatus ?? defaultReadProcStatus
  const results = []
  let entries
  try {
    entries = readdirSync('/proc')
  } catch {
    return []
  }
  for (const name of entries) {
    if (!/^\d+$/u.test(name)) continue
    const pid = Number.parseInt(name, 10)
    if (pid === process.pid || pid === process.ppid) continue
    const status = readProcStatus(pid)
    if (isZombieProcStatus(status)) continue
    if (currentUid !== null && typeof status === 'string') {
      const uidMatch = status.match(/^Uid:\s+(\d+)/mu)
      const uid = uidMatch ? Number.parseInt(uidMatch[1], 10) : null
      if (uid !== null && uid !== currentUid) continue
    }
    const argv = (options.readProcCmdline ?? defaultReadProcCmdline)(pid)
    if (argv && argv.length > 0) {
      results.push({ pid, argv })
    }
  }
  return results
}

export function inspectSingletonLock(profileDir, options = {}) {
  const lockPath = join(profileDir, 'SingletonLock')
  let target
  try {
    target = readlinkSync(lockPath)
  } catch {
    // Also check whether a non-symlink SingletonLock file exists (rare).
    try {
      lstatSync(lockPath)
      return { exists: true, lockPath, profileDir, target: null, pid: null, alive: false }
    } catch {
      return null
    }
  }
  const match = String(target).match(/^(.+)-(\d+)$/u)
  const hostname = match ? match[1] : null
  const pid = match ? Number.parseInt(match[2], 10) : null
  const killFn = options.kill ?? process.kill
  const isPidAlive = options.isPidAlive ?? (p => defaultIsPidAlive(p, killFn, { readProcStatus: options.readProcStatus }))
  const readProcCmdline = options.readProcCmdline ?? defaultReadProcCmdline

  let alive = Boolean(pid && pid !== process.pid && isPidAlive(pid))
  let argv = null
  if (alive && pid) {
    argv = readProcCmdline(pid)
    if (Array.isArray(argv) && argv.length > 0 && !isQaxBrowserMainProcess(argv, options)) {
      alive = false
    }
  }
  return {
    exists: true,
    lockPath,
    profileDir,
    target,
    hostname,
    pid,
    alive,
    ...(argv ? { argv } : {}),
  }
}

export function detectRunningBrowser(options = {}) {
  const profileDirs = getCandidateProfileDirs(options)
  const listProcesses = options.listProcesses ?? (() => defaultListProcesses(options))
  const pidMap = new Map()
  const activeLocks = []
  let detectedProfileDir = null

  for (const dir of profileDirs) {
    const lock = inspectSingletonLock(dir, options)
    if (lock?.alive && lock.pid) {
      activeLocks.push(lock)
      if (!detectedProfileDir) detectedProfileDir = dir
      pidMap.set(lock.pid, {
        pid: lock.pid,
        source: 'singleton-lock',
        profileDir: dir,
        ...(lock.argv ? { argv: lock.argv } : {}),
      })
    }
  }

  for (const proc of listProcesses()) {
    if (!proc || !Number.isInteger(proc.pid) || proc.pid <= 0) continue
    if (proc.pid === process.pid || proc.pid === process.ppid) continue
    if (!isQaxBrowserMainProcess(proc.argv, options)) continue
    const existing = pidMap.get(proc.pid)
    pidMap.set(proc.pid, {
      pid: proc.pid,
      source: existing ? `${existing.source}+proc` : 'proc',
      profileDir: existing?.profileDir ?? null,
      argv: proc.argv,
    })
  }

  const processes = [...pidMap.values()]
  const pids = processes.map(p => p.pid)
  return {
    running: pids.length > 0,
    pids,
    processes,
    profileDir: detectedProfileDir,
    activeLocks,
  }
}

export function inspectLauncherIntegrationStatus(options = {}) {
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()
  const xdgDataHome = env.XDG_DATA_HOME?.trim() ? resolve(env.XDG_DATA_HOME.trim()) : join(home, '.local', 'share')
  const backupDir = join(xdgDataHome, 'dsh-qaxbrowser-backup')
  const disabledMarkerPath = join(backupDir, '.disabled')
  const disabledMarkerExists = existsSync(disabledMarkerPath)
  const disabledByEnv = env.DSH_QAX_INTEGRATE_LAUNCHER === '0'
  const disabled = disabledMarkerExists || disabledByEnv
  const applicationsDirs = [...new Set([
    join(xdgDataHome, 'applications'),
    join(home, '.local', 'share', 'applications'),
  ])]

  const managedDesktopFiles = []
  const seenDesktopFiles = new Set()
  for (const applicationsDir of applicationsDirs) {
    try {
      for (const entry of readdirSync(applicationsDir, { withFileTypes: true })) {
        if (!entry.isFile() && !entry.isSymbolicLink()) continue
        if (!/qax.*\.desktop$/iu.test(entry.name)) continue
        if (entry.name.toLowerCase() === 'qaxbrowser-dsh-debug.desktop') continue
        const fullPath = join(applicationsDir, entry.name)
        if (seenDesktopFiles.has(fullPath)) continue
        try {
          const content = readFileSync(fullPath, 'utf8')
          if (content.includes(LAUNCHER_MANAGED_MARKER) || /^\s*Exec=.*qaxbrowser-dsh-debug/mu.test(content)) {
            seenDesktopFiles.add(fullPath)
            managedDesktopFiles.push(fullPath)
          }
        } catch {
          // Ignore unreadable desktop files.
        }
      }
    } catch {
      // Directory may not exist yet.
    }
  }

  managedDesktopFiles.sort()
  return {
    integrated: !disabled && managedDesktopFiles.length > 0,
    disabled,
    disabledMarkerExists,
    disabledByEnv,
    managedDesktopFiles,
    backupDir,
  }
}

function formatCdpConnectHelp(baseUrl, cause) {
  const port = Number(new URL(baseUrl).port || '9222')
  return [
    `Cannot connect to QiAnXin Browser CDP endpoint at ${baseUrl} (${cause instanceof Error ? cause.message : String(cause)}).`,
    'Start QiAnXin Browser with local debugging enabled on your real default profile:',
    '  qaxbrowser-dsh-debug',
    'Or enable automatic local-CDP desktop shortcut integration for future launches:',
    '  qaxbrowser-dsh-debug --enable-default',
    'Or run directly:',
    `  /usr/bin/qaxbrowser-safe-stable --remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
    'Or call browser_launch to start your real default QiAnXin Browser profile.',
  ].join('\n')
}

function formatRunningWithoutCdpError(baseUrl, runningInfo) {
  const port = Number(new URL(baseUrl).port || '9222')
  const pidText = runningInfo?.pids?.length ? ` (PID: ${runningInfo.pids.join(', ')})` : ''
  const profileText = runningInfo?.profileDir ? ` [profile: ${runningInfo.profileDir}]` : ''
  return [
    `检测到奇安信浏览器已在运行${pidText}${profileText}，但未开启本机 CDP 调试接口（127.0.0.1:${port}）。`,
    `QiAnXin Browser is already running${pidText}${profileText} without local CDP enabled at 127.0.0.1:${port}.`,
    'Chrome 102 无法为已启动的浏览器进程动态开启调试端口；为避免弹出与你当前标签页/登录态割裂的空白新浏览器，已拒绝自动启动独立隔离窗口。',
    'Chrome 102 cannot dynamically enable CDP on a running process. Refusing to silently launch a separate blank isolated browser.',
    '',
    '请先向用户确认以下任一操作（切勿在未经用户同意时强行重启或新开空白窗口）：',
    '1. 【推荐 — 接管用户当前真实浏览器】请先提示用户保存未提交的表单内容，征得用户同意后调用 browser_launch({ restart: true })：将以优雅的 SIGTERM（绝不强制 SIGKILL）关闭现有奇安信浏览器，并使用真实默认配置加 --restore-last-session 重新启动，自动恢复全部标签页、Cookie 与内网登录态。',
    '   (Recommended: Ask the user to confirm first, then call browser_launch({ restart: true }) to gracefully close via SIGTERM and relaunch their real default profile with --restore-last-session.)',
    '2. 【仅当用户明确拒绝重启未保存页面时】才可调用 browser_launch({ isolated: true }) 启动独立 AI 浏览器窗口。',
    '   (Only if the user explicitly declines restarting unsaved pages: call browser_launch({ isolated: true }).)',
    '',
    '永久免重启提示：通过已集成的桌面/开始菜单奇安信图标启动（或运行 `qaxbrowser-dsh-debug --enable-default`）后，后续正常启动都会自动开启仅本机 127.0.0.1 调试接口。若此前是从麒麟任务栏固定图标启动且仍指向 `/usr/share/applications/...`，请在任务栏取消固定并从开始菜单重新固定一次。',
    '(Tip: Launching QiAnXin via the integrated desktop/menu shortcut or running `qaxbrowser-dsh-debug --enable-default` enables local CDP automatically. If launched from a UKUI taskbar pin still pointing to `/usr/share/applications/...`, unpin and re-pin it from the Start Menu once.)',
  ].join('\n')
}

async function fetchJson(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? 5000
  const fetchImpl = options.fetch ?? globalThis.fetch
  const response = await fetchImpl(url, {
    method: options.method ?? 'GET',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText} for ${url}`)
  }
  return response.json()
}

/** Low-level Chrome DevTools Protocol 1.3 WebSocket client. */
export class CdpSocket {
  constructor(wsUrl, WebSocketImpl = globalThis.WebSocket) {
    this.wsUrl = wsUrl
    this.WebSocketImpl = WebSocketImpl
    this.ws = null
    this.nextId = 0
    this.pending = new Map()
    this.listeners = new Map()
    this.closed = false
  }

  async connect(timeoutMs = 10000) {
    const WS = this.WebSocketImpl
    const OPEN = WS.OPEN ?? 1
    if (this.ws && this.ws.readyState === OPEN) return
    const ws = new WS(this.wsUrl)
    this.ws = ws
    this.closed = false
    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => {
        try { ws.close() } catch { /* ignore */ }
        rejectOpen(new Error(`CDP WebSocket connect timeout: ${this.wsUrl}`))
      }, timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolveOpen()
      }, { once: true })
      ws.addEventListener('error', (event) => {
        clearTimeout(timer)
        rejectOpen(new Error(`CDP WebSocket connection error: ${event?.message ?? this.wsUrl}`))
      }, { once: true })
    })
    ws.addEventListener('message', (event) => {
      let msg
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'))
      } catch {
        return
      }
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id)
        if (!entry) return
        clearTimeout(entry.timer)
        this.pending.delete(msg.id)
        if (msg.error) {
          const detail = msg.error.data ? ` (${msg.error.data})` : ''
          entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message ?? JSON.stringify(msg.error)}${detail}`))
        } else {
          entry.resolve(msg.result ?? {})
        }
        return
      }
      if (typeof msg.method === 'string') {
        const set = this.listeners.get(msg.method)
        if (set) {
          for (const handler of [...set]) {
            try { handler(msg.params ?? {}) } catch { /* ignore handler errors */ }
          }
        }
      }
    })
    ws.addEventListener('close', () => {
      this.closed = true
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error(`CDP WebSocket closed while waiting for ${entry.method}`))
      }
      this.pending.clear()
    })
  }

  on(method, handler) {
    let set = this.listeners.get(method)
    if (!set) {
      set = new Set()
      this.listeners.set(method, set)
    }
    set.add(handler)
    return () => set.delete(handler)
  }

  once(method, timeoutMs = 15000) {
    return new Promise((resolveEvent, rejectEvent) => {
      let off = () => {}
      const timer = setTimeout(() => {
        off()
        rejectEvent(new Error(`Timed out waiting for CDP event ${method}`))
      }, timeoutMs)
      off = this.on(method, (params) => {
        clearTimeout(timer)
        off()
        resolveEvent(params)
      })
    })
  }

  async send(method, params = {}, timeoutMs = 20000) {
    const OPEN = this.WebSocketImpl.OPEN ?? 1
    if (this.closed || !this.ws || this.ws.readyState !== OPEN) {
      throw new Error(`CDP WebSocket is not open for ${method}`)
    }
    const id = ++this.nextId
    return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectSend(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { method, resolve: resolveSend, reject: rejectSend, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  close() {
    this.closed = true
    if (this.ws) {
      try { this.ws.close() } catch { /* ignore */ }
      this.ws = null
    }
  }
}

const SPECIAL_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
}

const MODIFIER_BITS = {
  Alt: 1,
  Control: 2,
  Ctrl: 2,
  Meta: 4,
  Command: 4,
  Shift: 8,
}

function parseKeyChord(chord) {
  const parts = String(chord).split('+').map(s => s.trim()).filter(Boolean)
  if (parts.length === 0) throw new Error('key is required')
  let modifiers = 0
  const keyName = parts.pop()
  for (const mod of parts) {
    const normalized = mod.charAt(0).toUpperCase() + mod.slice(1).toLowerCase()
    const bit = MODIFIER_BITS[normalized]
    if (!bit) throw new Error(`Unsupported modifier key: ${mod}`)
    modifiers |= bit
  }
  if (SPECIAL_KEYS[keyName]) {
    const spec = SPECIAL_KEYS[keyName]
    return {
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
      modifiers,
      text: modifiers === 0 ? spec.text : undefined,
    }
  }
  if (/^F([1-9]|1[0-2])$/u.test(keyName)) {
    const num = Number.parseInt(keyName.slice(1), 10)
    const keyCode = 111 + num
    return { key: keyName, code: keyName, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers }
  }
  if (keyName.length === 1) {
    const upper = keyName.toUpperCase()
    const keyCode = upper.charCodeAt(0)
    const code = /^[A-Z]$/u.test(upper) ? `Key${upper}` : /^[0-9]$/u.test(upper) ? `Digit${upper}` : ''
    return {
      key: keyName,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers,
      text: modifiers === 0 || modifiers === 8 ? keyName : undefined,
    }
  }
  return { key: keyName, code: keyName, windowsVirtualKeyCode: 0, nativeVirtualKeyCode: 0, modifiers }
}

/** Page-side helper installed lazily in the inspected tab; handles same-origin iframes and shadow DOM. */
const SNAPSHOT_HELPER_EXPR = `((options) => {
  const maxElements = Math.min(Math.max(Number(options.maxElements) || 120, 10), 400);
  const maxTextChars = Math.min(Math.max(Number(options.maxTextChars) || 4000, 200), 20000);
  const interactiveSelector = [
    'a[href]', 'button', 'input', 'textarea', 'select',
    '[role="button"]', '[role="link"]', '[role="textbox"]', '[role="checkbox"]',
    '[role="radio"]', '[role="combobox"]', '[role="menuitem"]', '[role="tab"]',
    '[role="option"]', '[role="switch"]', '[contenteditable="true"]', '[onclick]',
    'summary', '[tabindex]:not([tabindex="-1"])'
  ].join(',');

  const refs = Object.create(null);
  globalThis.__dshCdpRefs = refs;
  let seq = 0;

  function clean(text, limit = 100) {
    const value = String(text ?? '').replace(/\\s+/g, ' ').trim();
    return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
  }

  function isVisible(el, win) {
    const style = win.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0.5 && rect.height > 0.5;
  }

  function getLabel(el, doc) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy.split(/\\s+/).map(id => doc.getElementById(id)?.innerText ?? '').join(' ');
      if (text.trim()) return clean(text);
    }
    if (el.id) {
      try {
        const label = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (label && label.innerText) return clean(label.innerText);
      } catch {}
    }
    const parentLabel = el.closest?.('label');
    if (parentLabel && parentLabel.innerText) return clean(parentLabel.innerText);
    return clean(el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('name') || '');
  }

  const elements = [];
  const textChunks = [];
  let textLength = 0;

  function collectText(doc, frameLabel) {
    if (textLength >= maxTextChars) return;
    const body = doc.body;
    if (!body) return;
    const raw = (body.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
    if (!raw) return;
    const prefix = frameLabel ? '[iframe ' + frameLabel + ']\\n' : '';
    const remaining = maxTextChars - textLength;
    const slice = (prefix + raw).slice(0, remaining);
    textChunks.push(slice);
    textLength += slice.length;
  }

  function walkRoot(root, doc, win, offsetX, offsetY, framePath, depth) {
    if (depth > 4) return;
    const seen = new Set();
    const candidates = root.querySelectorAll ? root.querySelectorAll(interactiveSelector) : [];
    for (const el of candidates) {
      if (elements.length >= maxElements) break;
      if (seen.has(el)) continue;
      seen.add(el);
      if (!isVisible(el, win)) continue;
      const rect = el.getBoundingClientRect();
      const topX = Math.round(offsetX + rect.left + rect.width / 2);
      const topY = Math.round(offsetY + rect.top + rect.height / 2);
      const ref = 'e' + (++seq);
      refs[ref] = { el, doc, win, framePath };
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || '';
      const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
      const item = {
        ref,
        tag,
        ...(type ? { type } : {}),
        ...(role ? { role } : {}),
        label: getLabel(el, doc),
        x: topX,
        y: topY,
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        ...(framePath ? { frame: framePath } : {}),
      };
      if (tag === 'input' || tag === 'textarea') {
        if (type === 'checkbox' || type === 'radio') item.checked = Boolean(el.checked);
        else if (type !== 'password') {
          const v = clean(el.value, 80);
          if (v) item.value = v;
        }
        if (el.placeholder) item.placeholder = clean(el.placeholder, 60);
      } else if (tag === 'select') {
        const selected = el.options?.[el.selectedIndex];
        item.value = el.value;
        if (selected) item.selectedText = clean(selected.text, 60);
        item.options = Array.from(el.options || []).slice(0, 15).map(o => ({ value: o.value, label: clean(o.text, 40) }));
      } else if (tag === 'a') {
        const href = el.getAttribute('href');
        if (href && !href.startsWith('javascript:')) item.href = clean(href, 120);
      }
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
      elements.push(item);
    }

    // Recurse into open shadow roots
    if (root.querySelectorAll) {
      for (const host of root.querySelectorAll('*')) {
        if (elements.length >= maxElements) break;
        if (host.shadowRoot) {
          walkRoot(host.shadowRoot, doc, win, offsetX, offsetY, framePath, depth + 1);
        }
      }
    }

    // Recurse into same-origin iframes and frames (common in intranet OA apps)
    const frames = root.querySelectorAll ? root.querySelectorAll('iframe, frame') : [];
    let frameIndex = 0;
    for (const frame of frames) {
      frameIndex++;
      if (elements.length >= maxElements && textLength >= maxTextChars) break;
      let childDoc, childWin;
      try {
        childDoc = frame.contentDocument;
        childWin = frame.contentWindow;
      } catch { continue; }
      if (!childDoc || !childWin) continue;
      const fRect = frame.getBoundingClientRect();
      const childOffsetX = offsetX + fRect.left + (frame.clientLeft || 0);
      const childOffsetY = offsetY + fRect.top + (frame.clientTop || 0);
      const label = frame.name || frame.id || ('#' + frameIndex);
      const childPath = framePath ? framePath + '>' + label : label;
      collectText(childDoc, childPath);
      walkRoot(childDoc, childDoc, childWin, childOffsetX, childOffsetY, childPath, depth + 1);
    }
  }

  collectText(document, '');
  walkRoot(document, document, window, 0, 0, '', 0);

  return {
    title: document.title,
    url: location.href,
    readyState: document.readyState,
    viewport: { width: window.innerWidth, height: window.innerHeight, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) },
    text: textChunks.join('\\n\\n'),
    truncatedElements: elements.length >= maxElements,
    elements,
  };
})`;

/** Resolve an element by ref or CSS selector (searching main document + same-origin iframes), scroll into view, and return top-level viewport coordinates. */
const RESOLVE_ELEMENT_EXPR = `((query) => {
  function findInDoc(doc, win, selector, offsetX, offsetY, depth) {
    if (depth > 4) return null;
    try {
      const el = doc.querySelector(selector);
      if (el) return { el, doc, win, offsetX, offsetY };
    } catch {}
    for (const frame of doc.querySelectorAll('iframe, frame')) {
      let cDoc, cWin;
      try { cDoc = frame.contentDocument; cWin = frame.contentWindow; } catch { continue; }
      if (!cDoc || !cWin) continue;
      const fRect = frame.getBoundingClientRect();
      const found = findInDoc(cDoc, cWin, selector, offsetX + fRect.left + (frame.clientLeft || 0), offsetY + fRect.top + (frame.clientTop || 0), depth + 1);
      if (found) return found;
    }
    return null;
  }

  function frameOffsetsForWindow(targetWin) {
    let x = 0, y = 0, cur = targetWin;
    let guard = 0;
    while (cur && cur !== window && guard++ < 8) {
      const fe = cur.frameElement;
      if (!fe) break;
      const r = fe.getBoundingClientRect();
      x += r.left + (fe.clientLeft || 0);
      y += r.top + (fe.clientTop || 0);
      cur = cur.parent;
    }
    return { x, y };
  }

  let match = null;
  if (query.ref) {
    const entry = globalThis.__dshCdpRefs?.[query.ref];
    if (!entry || !entry.el || !entry.el.isConnected) {
      return { error: 'Element ref ' + query.ref + ' is stale or not found. Run browser_snapshot again.' };
    }
    const off = frameOffsetsForWindow(entry.win);
    match = { el: entry.el, doc: entry.doc, win: entry.win, offsetX: off.x, offsetY: off.y };
  } else if (query.selector) {
    match = findInDoc(document, window, query.selector, 0, 0, 0);
    if (!match) return { error: 'No element matched selector: ' + query.selector };
  } else {
    return { error: 'Either ref or selector is required' };
  }

  const { el, win } = match;
  if (typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  }
  const off = frameOffsetsForWindow(win);
  const rect = el.getBoundingClientRect();
  return {
    tag: el.tagName.toLowerCase(),
    type: el.getAttribute('type') || '',
    x: Math.round(off.x + rect.left + rect.width / 2),
    y: Math.round(off.y + rect.top + rect.height / 2),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
    disabled: Boolean(el.disabled),
  };
})`;

/** Manages CDP connection, active tab tracking, JS dialogs, and tool execution. */
export class QaxBrowserController {
  constructor(options = {}) {
    // Snapshot env BEFORE mutating process.env for loopback proxy bypass so spawned
    // QiAnXin Browser processes inherit the user's exact original proxy environment.
    this.env = { ...(options.env ?? process.env) }
    this.homeDir = options.homeDir ?? homedir()
    const envExplicitCdpUrl = Boolean(this.env.DSH_QAX_CDP_URL?.trim())
    const envPort = Number.parseInt(this.env.DSH_QAX_CDP_PORT ?? '9222', 10) || 9222
    const envDefaultUrl = (this.env.DSH_QAX_CDP_URL ?? `http://127.0.0.1:${envPort}`).replace(/\/+$/u, '')
    const allowRemote = this.env.DSH_QAX_ALLOW_REMOTE_CDP === '1'
    if (!allowRemote && !options.fetch && !options.WebSocket && process.env.NODE_USE_ENV_PROXY === '1') {
      ensureLoopbackNoProxy(process.env)
    }
    this.explicitCdpUrl = Boolean(options.explicitCdpUrl ?? envExplicitCdpUrl)
    this.cdpUrl = validateCdpUrl(options.cdpUrl ?? envDefaultUrl, allowRemote)
    this.activeCdpUrl = this.cdpUrl
    this.discoveredVia = null
    this.discoveredProfileDir = null
    this.activeTargetId = null
    this.pageSession = null
    this.pageTargetId = null
    this.pendingDialog = null
    this.consoleErrors = []
    this.autoLaunch = options.autoLaunch ?? (this.env.DSH_QAX_AUTO_LAUNCH !== '0')
    this.profileDirs = options.profileDirs
    this.spawnImpl = options.spawn ?? defaultSpawn
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.WebSocketImpl = options.WebSocket ?? globalThis.WebSocket
    this.killImpl = options.kill ?? process.kill
    this.readProcStatusImpl = options.readProcStatus
    this.isPidAliveImpl = options.isPidAlive ?? (pid => defaultIsPidAlive(pid, this.killImpl, { readProcStatus: this.readProcStatusImpl }))
    this.readProcCmdlineImpl = options.readProcCmdline ?? defaultReadProcCmdline
    this.listProcessesImpl = options.listProcesses
    this.findBrowserExecutableImpl = options.findBrowserExecutable ?? (p => findBrowserExecutable(p, this.env))
    this.detectRunningBrowserImpl = options.detectRunningBrowser ?? null
    this.stopBrowserImpl = options.stopBrowser ?? null
    this.launcherIntegrationImpl = options.inspectLauncherIntegrationStatus ?? null
    this.pollIntervalMs = Math.max(Number(options.pollIntervalMs) || 250, 10)
  }

  getCandidateProfileDirs() {
    return getCandidateProfileDirs({
      env: this.env,
      homeDir: this.homeDir,
      profileDirs: this.profileDirs,
    })
  }

  async detectRunningBrowser() {
    if (this.detectRunningBrowserImpl) {
      return this.detectRunningBrowserImpl()
    }
    return detectRunningBrowser({
      env: this.env,
      homeDir: this.homeDir,
      profileDirs: this.profileDirs,
      kill: this.killImpl,
      isPidAlive: this.isPidAliveImpl,
      readProcCmdline: this.readProcCmdlineImpl,
      readProcStatus: this.readProcStatusImpl,
      listProcesses: this.listProcessesImpl,
    })
  }

  getLauncherIntegrationStatus() {
    if (this.launcherIntegrationImpl) {
      return this.launcherIntegrationImpl()
    }
    return inspectLauncherIntegrationStatus({
      env: this.env,
      homeDir: this.homeDir,
    })
  }

  async getVersionAt(baseUrl, timeoutMs = 3000) {
    return fetchJson(`${baseUrl}/json/version`, { timeoutMs, fetch: this.fetchImpl })
  }

  async getVersion() {
    const resolved = await this.resolveActiveCdp()
    return resolved.version
  }

  async discoverDevToolsActivePort() {
    if (this.explicitCdpUrl) return null
    for (const profileDir of this.getCandidateProfileDirs()) {
      const info = readDevToolsActivePort(profileDir)
      if (!info) continue
      const candidateUrl = validateCdpUrl(info.cdpUrl)
      try {
        const version = await this.getVersionAt(candidateUrl, 1500)
        if (!version || typeof version !== 'object' || !version.webSocketDebuggerUrl) continue
        return {
          cdpUrl: candidateUrl,
          port: info.port,
          wsPath: info.wsPath,
          profileDir,
          version,
          discoveredVia: 'DevToolsActivePort',
        }
      } catch {
        // Stale or unreachable DevToolsActivePort; keep scanning.
      }
    }
    return null
  }

  async resolveActiveCdp() {
    const candidates = []
    if (this.activeCdpUrl && this.activeCdpUrl !== this.cdpUrl) {
      candidates.push({ url: this.activeCdpUrl, via: this.discoveredVia ?? 'DevToolsActivePort', profileDir: this.discoveredProfileDir })
    }
    candidates.push({ url: this.cdpUrl, via: 'configured', profileDir: null })

    let lastError
    for (const candidate of candidates) {
      try {
        const version = await this.getVersionAt(candidate.url, 3000)
        this.activeCdpUrl = candidate.url
        this.discoveredVia = candidate.via
        this.discoveredProfileDir = candidate.profileDir
        return {
          cdpUrl: candidate.url,
          version,
          discoveredVia: candidate.via,
          profileDir: candidate.profileDir,
        }
      } catch (error) {
        lastError = error
      }
    }

    const discovered = await this.discoverDevToolsActivePort()
    if (discovered) {
      this.activeCdpUrl = discovered.cdpUrl
      this.discoveredVia = discovered.discoveredVia
      this.discoveredProfileDir = discovered.profileDir
      return discovered
    }

    this.activeCdpUrl = this.cdpUrl
    this.discoveredVia = null
    this.discoveredProfileDir = null
    throw lastError ?? new Error(`Cannot reach CDP at ${this.cdpUrl}`)
  }

  async ensureCdpConnected(options = {}) {
    try {
      return await this.resolveActiveCdp()
    } catch (error) {
      const running = await this.detectRunningBrowser()
      if (running?.running) {
        throw new Error(formatRunningWithoutCdpError(this.cdpUrl, running))
      }
      const allowAutoLaunch = options.autoLaunch ?? this.autoLaunch
      if (allowAutoLaunch) {
        await this.launch({ isolated: false, ...(options.url ? { url: options.url } : {}) })
        return this.resolveActiveCdp()
      }
      throw new Error(formatCdpConnectHelp(this.cdpUrl, error))
    }
  }

  async listPages() {
    let resolved
    try {
      resolved = await this.resolveActiveCdp()
    } catch (error) {
      throw new Error(formatCdpConnectHelp(this.cdpUrl, error))
    }
    let list
    try {
      list = await fetchJson(`${resolved.cdpUrl}/json/list`, { timeoutMs: 5000, fetch: this.fetchImpl })
    } catch (error) {
      throw new Error(formatCdpConnectHelp(resolved.cdpUrl, error))
    }
    return list.filter(item => item.type === 'page')
  }

  async withBrowserSocket(fn) {
    let resolved
    try {
      resolved = await this.resolveActiveCdp()
    } catch (error) {
      throw new Error(formatCdpConnectHelp(this.cdpUrl, error))
    }
    const { version } = resolved
    if (!version.webSocketDebuggerUrl) {
      throw new Error('Browser CDP endpoint did not return webSocketDebuggerUrl')
    }
    const sock = new CdpSocket(version.webSocketDebuggerUrl, this.WebSocketImpl)
    await sock.connect(8000)
    try {
      return await fn(sock, version)
    } finally {
      sock.close()
    }
  }

  async defaultStopBrowser(runningInfo, options = {}) {
    const pids = [...new Set((runningInfo?.pids ?? []).filter(pid => Number.isInteger(pid) && pid > 0 && pid !== process.pid))]
    if (pids.length === 0) {
      throw new Error('Cannot gracefully restart QiAnXin Browser: no main browser PID was identified. Please close QiAnXin Browser manually and retry.')
    }

    // Strictly SIGTERM ONLY — NEVER SIGKILL (kill -9) so Chromium can flush profile/session state safely.
    for (const pid of pids) {
      try {
        this.killImpl(pid, 'SIGTERM')
      } catch (error) {
        if (error?.code !== 'ESRCH') {
          throw new Error(`Failed to send SIGTERM to QiAnXin Browser PID ${pid}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }

    const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || 10000, 100), 60000)
    const deadline = Date.now() + timeoutMs
    const lockDirsToCheck = [...new Set([
      ...(runningInfo?.profileDir ? [runningInfo.profileDir] : []),
      ...this.getCandidateProfileDirs(),
    ])]

    while (Date.now() < deadline) {
      const anySignaledAlive = pids.some(pid => this.isPidAliveImpl(pid))
      let lockStillHeld = false
      if (!anySignaledAlive) {
        for (const dir of lockDirsToCheck) {
          const lock = inspectSingletonLock(dir, {
            env: this.env,
            homeDir: this.homeDir,
            kill: this.killImpl,
            isPidAlive: this.isPidAliveImpl,
            readProcCmdline: this.readProcCmdlineImpl,
            readProcStatus: this.readProcStatusImpl,
          })
          if (lock?.exists && (lock.alive || (lock.pid && pids.includes(lock.pid)))) {
            lockStillHeld = true
            break
          }
        }
      }

      if (!anySignaledAlive && !lockStillHeld) {
        const stillRunning = await this.detectRunningBrowser()
        if (!stillRunning?.running) {
          return { stopped: true, pids, signal: 'SIGTERM' }
        }
      }
      await delay(this.pollIntervalMs)
    }

    throw new Error(
      `优雅关闭奇安信浏览器超时（已发送 SIGTERM 等待 ${timeoutMs}ms，进程或 SingletonLock 仍未释放，可能存在未保存页面确认弹窗）。`
      + `为保护数据安全，绝不会执行强制 SIGKILL；请先手动确认并关闭奇安信浏览器窗口后再重试。`
      + ` (Graceful SIGTERM shutdown timed out after ${timeoutMs}ms — possibly blocked by a page beforeunload dialog. Aborted without SIGKILL; please close/confirm QiAnXin Browser manually and retry.)`,
    )
  }

  async launch(args = {}) {
    try {
      const existing = await this.resolveActiveCdp()
      return {
        alreadyRunning: true,
        cdpUrl: existing.cdpUrl,
        discoveredVia: existing.discoveredVia,
        ...(existing.profileDir ? { profileDir: existing.profileDir } : {}),
        browser: existing.version.Browser,
        protocolVersion: existing.version['Protocol-Version'],
      }
    } catch {
      // Not listening yet; check running browser state before launching.
    }

    const isolated = args.isolated === true
    const restart = args.restart === true
    const userDataDir = args.userDataDir
      ? resolve(args.userDataDir)
      : isolated
        ? getIsolatedProfileDir(this.homeDir, this.env)
        : undefined

    let restarted = false
    if (!userDataDir) {
      const running = await this.detectRunningBrowser()
      if (running?.running) {
        if (!restart) {
          throw new Error(formatRunningWithoutCdpError(this.cdpUrl, running))
        }
        const shutdownTimeoutMs = Number(args.shutdownTimeoutMs) || 10000
        if (this.stopBrowserImpl) {
          await this.stopBrowserImpl(running, { timeoutMs: shutdownTimeoutMs })
        } else {
          await this.defaultStopBrowser(running, { timeoutMs: shutdownTimeoutMs })
        }
        restarted = true
      }
    }

    const executable = this.findBrowserExecutableImpl(args.executablePath)
    const port = Number(new URL(this.cdpUrl).port || '9222')
    if (userDataDir) mkdirSync(userDataDir, { recursive: true })

    // Security: always bind 127.0.0.1 only, and NEVER pass --remote-allow-origins=*.
    const launchArgs = [
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${port}`,
    ]
    if (restarted) {
      launchArgs.push('--restore-last-session')
    }
    if (userDataDir) {
      launchArgs.push('--no-first-run', '--no-default-browser-check', `--user-data-dir=${userDataDir}`)
    }
    if (args.url) launchArgs.push(args.url)

    const child = this.spawnImpl(executable, launchArgs, {
      detached: true,
      stdio: 'ignore',
      env: { ...this.env },
    })
    child?.unref?.()

    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 15000, 500), 60000)
    const deadline = Date.now() + timeoutMs
    let lastError
    while (Date.now() < deadline) {
      try {
        const version = await this.getVersionAt(this.cdpUrl, 2000)
        this.activeCdpUrl = this.cdpUrl
        this.discoveredVia = 'configured'
        this.discoveredProfileDir = userDataDir ?? null
        return {
          launched: true,
          restarted,
          isolated: Boolean(userDataDir),
          pid: child?.pid ?? null,
          executable,
          userDataDir: userDataDir ?? '(default browser profile)',
          cdpUrl: this.cdpUrl,
          browser: version.Browser,
          protocolVersion: version['Protocol-Version'],
        }
      } catch (error) {
        lastError = error
        await delay(this.pollIntervalMs)
      }
    }
    throw new Error(
      `Launched ${executable} (pid ${child?.pid ?? 'unknown'}) but CDP did not listen on ${this.cdpUrl} within ${timeoutMs}ms. `
      + `If another QiAnXin window is already running with the same profile, close it or ask the user to confirm browser_launch({ restart: true }). `
      + `Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    )
  }

  async ensurePageSession(requestedTargetId) {
    await this.ensureCdpConnected()
    let pages = await this.listPages()

    if (pages.length === 0) {
      await this.openTab({ url: 'about:blank' })
      pages = await this.listPages()
    }

    let target
    if (requestedTargetId) {
      target = pages.find(p => p.id === requestedTargetId)
      if (!target) throw new Error(`Tab not found: ${requestedTargetId}. Call browser_list_tabs to inspect open tabs.`)
    } else if (this.activeTargetId) {
      target = pages.find(p => p.id === this.activeTargetId)
    }
    if (!target) {
      target = pages.find(p => p.url && !p.url.startsWith('devtools://')) ?? pages[0]
    }
    if (!target?.webSocketDebuggerUrl) {
      throw new Error(`Target ${target?.id ?? '(none)'} does not expose a page WebSocket debugger URL`)
    }

    if (this.pageSession && this.pageTargetId === target.id && !this.pageSession.closed) {
      this.activeTargetId = target.id
      return { session: this.pageSession, target }
    }

    this.closePageSession()
    const session = new CdpSocket(target.webSocketDebuggerUrl, this.WebSocketImpl)
    await session.connect(10000)
    this.pageSession = session
    this.pageTargetId = target.id
    this.activeTargetId = target.id
    this.pendingDialog = null
    this.consoleErrors = []

    session.on('Page.javascriptDialogOpening', (params) => {
      this.pendingDialog = {
        type: params.type,
        message: params.message,
        url: params.url,
        defaultPrompt: params.defaultPrompt ?? '',
      }
    })
    session.on('Page.javascriptDialogClosed', () => {
      this.pendingDialog = null
    })
    session.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error' || params.type === 'assert') {
        const text = (params.args ?? []).map(a => a.value ?? a.description ?? a.type).join(' ')
        this.consoleErrors.push({ time: new Date().toISOString(), text: String(text).slice(0, 300) })
        if (this.consoleErrors.length > 30) this.consoleErrors.shift()
      }
    })
    session.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails ?? {}
      const text = details.exception?.description ?? details.text ?? 'Uncaught exception'
      this.consoleErrors.push({ time: new Date().toISOString(), text: String(text).slice(0, 300) })
      if (this.consoleErrors.length > 30) this.consoleErrors.shift()
    })

    await Promise.all([
      session.send('Page.enable'),
      session.send('Runtime.enable'),
      session.send('DOM.enable'),
    ])
    return { session, target }
  }

  closePageSession() {
    if (this.pageSession) {
      this.pageSession.close()
      this.pageSession = null
      this.pageTargetId = null
      this.pendingDialog = null
    }
  }

  async status() {
    const launcherIntegration = this.getLauncherIntegrationStatus()
    let resolved
    try {
      resolved = await this.resolveActiveCdp()
    } catch (error) {
      const running = await this.detectRunningBrowser()
      return {
        connected: false,
        cdpUrl: this.cdpUrl,
        configuredCdpUrl: this.cdpUrl,
        port: Number(new URL(this.cdpUrl).port || '9222'),
        discoveredVia: null,
        autoLaunch: this.autoLaunch,
        runningWithoutCdp: Boolean(running?.running),
        runningBrowser: {
          running: Boolean(running?.running),
          pids: running?.pids ?? [],
          profileDir: running?.profileDir ?? null,
        },
        launcherIntegration,
        hint: running?.running
          ? formatRunningWithoutCdpError(this.cdpUrl, running)
          : formatCdpConnectHelp(this.cdpUrl, error),
      }
    }
    const pages = await this.listPages()
    return {
      connected: true,
      cdpUrl: resolved.cdpUrl,
      configuredCdpUrl: this.cdpUrl,
      port: Number(new URL(resolved.cdpUrl).port || '9222'),
      discoveredVia: resolved.discoveredVia,
      ...(resolved.profileDir ? { profileDir: resolved.profileDir } : {}),
      browser: resolved.version.Browser,
      protocolVersion: resolved.version['Protocol-Version'],
      userAgent: resolved.version['User-Agent'],
      activeTargetId: this.activeTargetId,
      tabCount: pages.length,
      pendingDialog: this.pendingDialog,
      recentConsoleErrors: this.consoleErrors.slice(-10),
      runningWithoutCdp: false,
      launcherIntegration,
    }
  }

  async listTabs() {
    await this.ensureCdpConnected()
    const pages = await this.listPages()
    return {
      activeTargetId: this.activeTargetId,
      tabs: pages.map((page, index) => ({
        index: index + 1,
        targetId: page.id,
        title: page.title,
        url: page.url,
        active: page.id === this.activeTargetId,
      })),
    }
  }

  async openTab(args = {}) {
    const url = args.url || 'about:blank'
    let connected = false
    try {
      await this.resolveActiveCdp()
      connected = true
    } catch (error) {
      const running = await this.detectRunningBrowser()
      if (running?.running) {
        throw new Error(formatRunningWithoutCdpError(this.cdpUrl, running))
      }
      const allowAutoLaunch = args.autoLaunch ?? this.autoLaunch
      if (allowAutoLaunch) {
        await this.launch({ isolated: false, url })
        const pages = await this.listPages()
        const newest = pages[pages.length - 1]
        if (newest) {
          this.activeTargetId = newest.id
          return { targetId: newest.id, url: newest.url, title: newest.title }
        }
        return { targetId: null, url, title: '' }
      }
      throw new Error(formatCdpConnectHelp(this.cdpUrl, error))
    }

    if (!connected) throw new Error(formatCdpConnectHelp(this.cdpUrl, 'CDP unavailable'))
    const targetId = await this.withBrowserSocket(async (sock) => {
      const result = await sock.send('Target.createTarget', { url })
      return result.targetId
    })
    await this.withBrowserSocket(async (sock) => {
      await sock.send('Target.activateTarget', { targetId }).catch(() => {})
    })
    this.activeTargetId = targetId
    await delay(250)
    const pages = await this.listPages()
    const created = pages.find(p => p.id === targetId)
    return { targetId, url: created?.url ?? url, title: created?.title ?? '' }
  }

  async selectTab(args = {}) {
    const pages = await this.listPages()
    let target
    if (args.targetId) {
      target = pages.find(p => p.id === args.targetId)
    } else if (typeof args.index === 'number') {
      target = pages[args.index - 1]
    }
    if (!target) throw new Error('Tab not found. Pass a valid targetId or 1-based index from browser_list_tabs.')
    await this.withBrowserSocket(async (sock) => {
      await sock.send('Target.activateTarget', { targetId: target.id }).catch(() => {})
    })
    this.activeTargetId = target.id
    return { targetId: target.id, title: target.title, url: target.url }
  }

  async closeTab(args = {}) {
    const targetId = args.targetId ?? this.activeTargetId
    if (!targetId) throw new Error('No active tab to close. Specify targetId.')
    if (this.pageTargetId === targetId) this.closePageSession()
    await this.withBrowserSocket(async (sock) => {
      await sock.send('Target.closeTarget', { targetId })
    })
    if (this.activeTargetId === targetId) this.activeTargetId = null
    return { closed: true, targetId }
  }

  async evaluateValue(session, expression, timeoutMs = 15000) {
    const result = await session.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }, timeoutMs)
    if (result.exceptionDetails) {
      const msg = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'Page evaluation error'
      throw new Error(msg)
    }
    return result.result?.value
  }

  async navigate(args = {}) {
    const { session } = await this.ensurePageSession(args.targetId)
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 15000, 1000), 60000)
    const action = args.action ?? 'goto'

    const loadPromise = session.once('Page.loadEventFired', timeoutMs).catch(() => null)
    if (action === 'reload') {
      await session.send('Page.reload', { ignoreCache: Boolean(args.ignoreCache) })
    } else if (action === 'back' || action === 'forward') {
      const history = await session.send('Page.getNavigationHistory')
      const nextIndex = action === 'back' ? history.currentIndex - 1 : history.currentIndex + 1
      const entry = history.entries?.[nextIndex]
      if (!entry) throw new Error(`Cannot navigate ${action}: no history entry at index ${nextIndex}`)
      await session.send('Page.navigateToHistoryEntry', { entryId: entry.id })
    } else {
      if (!args.url || typeof args.url !== 'string') throw new Error('url is required for navigate')
      const nav = await session.send('Page.navigate', { url: args.url })
      if (nav.errorText) throw new Error(`Navigation failed: ${nav.errorText}`)
    }
    await loadPromise
    const info = await this.evaluateValue(session, '({ title: document.title, url: location.href, readyState: document.readyState })')
    return { ...info, pendingDialog: this.pendingDialog }
  }

  async snapshot(args = {}) {
    const { session, target } = await this.ensurePageSession(args.targetId)
    const payload = await this.evaluateValue(
      session,
      `(${SNAPSHOT_HELPER_EXPR})(${JSON.stringify({
        maxElements: args.maxElements ?? 120,
        maxTextChars: args.maxTextChars ?? 4000,
      })})`,
    )
    return {
      targetId: target.id,
      ...payload,
      ...(this.pendingDialog ? { pendingDialog: this.pendingDialog } : {}),
    }
  }

  async resolveTargetPoint(session, args) {
    if (typeof args.x === 'number' && typeof args.y === 'number') {
      return { x: args.x, y: args.y, resolvedBy: 'coordinates' }
    }
    const info = await this.evaluateValue(
      session,
      `(${RESOLVE_ELEMENT_EXPR})(${JSON.stringify({ ref: args.ref, selector: args.selector })})`,
    )
    if (!info || info.error) throw new Error(info?.error ?? 'Failed to locate element')
    return { ...info, resolvedBy: args.ref ? `ref:${args.ref}` : `selector:${args.selector}` }
  }

  async click(args = {}) {
    const { session } = await this.ensurePageSession(args.targetId)
    const target = await this.resolveTargetPoint(session, args)
    const button = args.button ?? 'left'
    const clickCount = args.clickCount === 2 ? 2 : 1
    let modifiers = 0
    for (const mod of args.modifiers ?? []) {
      const bit = MODIFIER_BITS[mod.charAt(0).toUpperCase() + mod.slice(1).toLowerCase()]
      if (bit) modifiers |= bit
    }
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y, modifiers })
    for (let i = 1; i <= clickCount; i++) {
      await session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: target.x, y: target.y, button, clickCount: i, modifiers,
      })
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: target.x, y: target.y, button, clickCount: i, modifiers,
      })
    }
    await delay(150)
    return {
      clicked: true,
      ...target,
      ...(this.pendingDialog ? { pendingDialog: this.pendingDialog } : {}),
    }
  }

  async fill(args = {}) {
    if (typeof args.text !== 'string') throw new Error('text (string) is required')
    const { session } = await this.ensurePageSession(args.targetId)
    const target = await this.resolveTargetPoint(session, args)
    const clear = args.clear !== false

    // Click and focus element reliably.
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y })
    await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 })
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 })

    if (clear) {
      await this.pressKey({ key: 'Control+a', targetId: this.pageTargetId })
      await this.pressKey({ key: 'Backspace', targetId: this.pageTargetId })
    }
    if (args.text.length > 0) {
      // Input.insertText is 100% UTF-8 / Chinese IME safe on Chrome 102.
      await session.send('Input.insertText', { text: args.text })
    }
    if (args.pressEnter) {
      await this.pressKey({ key: 'Enter', targetId: this.pageTargetId })
    }
    return {
      filled: true,
      length: args.text.length,
      ...target,
      ...(this.pendingDialog ? { pendingDialog: this.pendingDialog } : {}),
    }
  }

  async pressKey(args = {}) {
    const { session } = await this.ensurePageSession(args.targetId)
    const spec = parseKeyChord(args.key)
    await session.send('Input.dispatchKeyEvent', {
      type: spec.text ? 'keyDown' : 'rawKeyDown',
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
      nativeVirtualKeyCode: spec.nativeVirtualKeyCode,
      modifiers: spec.modifiers,
      ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
    })
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
      nativeVirtualKeyCode: spec.nativeVirtualKeyCode,
      modifiers: spec.modifiers,
    })
    return { pressed: args.key }
  }

  async selectOption(args = {}) {
    const { session } = await this.ensurePageSession(args.targetId)
    const result = await this.evaluateValue(session, `((q) => {
      function find(doc, sel, depth) {
        if (depth > 4) return null;
        try { const e = doc.querySelector(sel); if (e) return e; } catch {}
        for (const f of doc.querySelectorAll('iframe, frame')) {
          try { const hit = find(f.contentDocument, sel, depth + 1); if (hit) return hit; } catch {}
        }
        return null;
      }
      const el = q.ref ? globalThis.__dshCdpRefs?.[q.ref]?.el : find(document, q.selector, 0);
      if (!el || el.tagName?.toLowerCase() !== 'select') return { error: 'Target is not a <select> element' };
      const opts = Array.from(el.options || []);
      const match = q.value !== undefined
        ? opts.find(o => o.value === String(q.value))
        : opts.find(o => o.text.trim() === String(q.label).trim() || o.text.includes(String(q.label)));
      if (!match) return { error: 'Option not found. Available: ' + opts.slice(0, 20).map(o => o.value + ':' + o.text.trim()).join(', ') };
      el.value = match.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { selectedValue: match.value, selectedLabel: match.text.trim() };
    })(${JSON.stringify({ ref: args.ref, selector: args.selector, value: args.value, label: args.label })})`)
    if (!result || result.error) throw new Error(result?.error ?? 'Failed to select option')
    return result
  }

  async scroll(args = {}) {
    const { session } = await this.ensurePageSession(args.targetId)
    const direction = args.direction ?? 'down'
    const amount = Math.min(Math.max(Number(args.amount) || 600, 50), 5000)
    const res = await this.evaluateValue(session, `((q) => {
      if (q.position === 'top') { window.scrollTo(0, 0); }
      else if (q.position === 'bottom') { window.scrollTo(0, document.documentElement.scrollHeight); }
      else {
        const dx = q.direction === 'left' ? -q.amount : q.direction === 'right' ? q.amount : 0;
        const dy = q.direction === 'up' ? -q.amount : q.direction === 'down' ? q.amount : 0;
        window.scrollBy(dx, dy);
      }
      return { scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY), scrollHeight: document.documentElement.scrollHeight };
    })(${JSON.stringify({ direction, amount, position: args.position })})`)
    return res
  }

  async uploadFile(args = {}) {
    const files = Array.isArray(args.files) ? args.files.map(f => resolve(String(f))) : []
    if (files.length === 0) throw new Error('files (non-empty array of local file paths) is required')
    for (const file of files) {
      if (!existsSync(file)) throw new Error(`Local file does not exist: ${file}`)
    }
    const { session } = await this.ensurePageSession(args.targetId)
    const evalResult = await session.send('Runtime.evaluate', {
      expression: `((q) => {
        function find(doc, sel, depth) {
          if (depth > 4) return null;
          try { const e = doc.querySelector(sel); if (e) return e; } catch {}
          for (const f of doc.querySelectorAll('iframe, frame')) {
            try { const hit = find(f.contentDocument, sel, depth + 1); if (hit) return hit; } catch {}
          }
          return null;
        }
        const el = q.ref ? globalThis.__dshCdpRefs?.[q.ref]?.el : find(document, q.selector || 'input[type="file"]', 0);
        if (!el) throw new Error('File input element not found');
        return el;
      })(${JSON.stringify({ ref: args.ref, selector: args.selector })})`,
      returnByValue: false,
    })
    if (evalResult.exceptionDetails || !evalResult.result?.objectId) {
      throw new Error(evalResult.exceptionDetails?.exception?.description ?? 'File input element not found')
    }
    const objectId = evalResult.result.objectId
    try {
      await session.send('DOM.setFileInputFiles', { files, objectId })
    } finally {
      await session.send('Runtime.releaseObject', { objectId }).catch(() => {})
    }
    return { uploaded: true, files }
  }

  async screenshot(args = {}) {
    const { session, target } = await this.ensurePageSession(args.targetId)
    const format = args.format === 'jpeg' ? 'jpeg' : 'png'
    const params = {
      format,
      fromSurface: true,
      ...(format === 'jpeg' ? { quality: Math.min(Math.max(Number(args.quality) || 80, 10), 100) } : {}),
    }
    if (args.fullPage) {
      const metrics = await session.send('Page.getLayoutMetrics')
      const size = metrics.cssContentSize ?? metrics.contentSize
      if (size && size.width > 0 && size.height > 0) {
        params.clip = {
          x: 0,
          y: 0,
          width: Math.min(size.width, 4096),
          height: Math.min(size.height, 8192),
          scale: 1,
        }
      }
    }
    const shot = await session.send('Page.captureScreenshot', params, 30000)
    return {
      targetId: target.id,
      mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
      data: shot.data,
    }
  }

  async waitFor(args = {}) {
    const { session } = await this.ensurePageSession(args.targetId)
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 10000, 100), 60000)
    if (typeof args.ms === 'number' && !args.selector && !args.text && !args.urlIncludes) {
      await delay(Math.min(Math.max(args.ms, 0), 30000))
      return { waitedMs: args.ms }
    }
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const matched = await this.evaluateValue(session, `((q) => {
        if (q.urlIncludes && !location.href.includes(q.urlIncludes)) return false;
        if (q.selector) {
          let hit = document.querySelector(q.selector);
          if (!hit) {
            for (const f of document.querySelectorAll('iframe, frame')) {
              try { hit = f.contentDocument?.querySelector(q.selector); if (hit) break; } catch {}
            }
          }
          if (!hit) return false;
        }
        if (q.text) {
          let body = document.body?.innerText || '';
          for (const f of document.querySelectorAll('iframe, frame')) {
            try { body += '\\n' + (f.contentDocument?.body?.innerText || ''); } catch {}
          }
          if (!body.includes(q.text)) return false;
        }
        return true;
      })(${JSON.stringify({ selector: args.selector, text: args.text, urlIncludes: args.urlIncludes })})`)
      if (matched) return { matched: true }
      await delay(250)
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
  }

  async handleDialog(args = {}) {
    const { session } = await this.ensurePageSession(args.targetId)
    const accept = args.accept !== false
    await session.send('Page.handleJavaScriptDialog', {
      accept,
      ...(args.promptText !== undefined ? { promptText: String(args.promptText) } : {}),
    })
    const handled = this.pendingDialog
    this.pendingDialog = null
    return { handled: true, accept, dialog: handled }
  }

  async evalJs(args = {}) {
    if (typeof args.expression !== 'string' || !args.expression.trim()) {
      throw new Error('expression (non-empty JavaScript string) is required')
    }
    const { session } = await this.ensurePageSession(args.targetId)
    const value = await this.evaluateValue(session, args.expression, Math.min(Number(args.timeoutMs) || 15000, 60000))
    return { value: value === undefined ? null : value }
  }
}

export const TOOLS = [
  {
    name: 'browser_status',
    description: 'Check connection to QiAnXin Browser (CDP 1.3), discovered port/endpoint, whether QiAnXin is already running without CDP (PIDs/profile), launcher shortcut integration status, active tab, pending JS dialog, and recent console errors.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'browser_launch',
    description: 'Launch QiAnXin Browser with local-only CDP debugging (127.0.0.1) using the user\'s REAL default profile by default (isolated=false). If QiAnXin Browser is already running without CDP, refuses to silently launch a blank isolated window: you MUST ask the user for explicit confirmation before setting restart=true (graceful SIGTERM shutdown + --restore-last-session relaunch on the real default profile), or only pass isolated=true if the user explicitly requests a separate window.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Optional initial URL to open.' },
        isolated: { type: 'boolean', description: 'Use a separate isolated ~/.config/qaxbrowser-dsh-cdp profile (default false, which uses the user\'s real default QiAnXin profile). Only set true if the user explicitly asks for a separate browser window.' },
        restart: { type: 'boolean', description: 'Gracefully close an already-running non-CDP QiAnXin Browser (SIGTERM only, never SIGKILL) and relaunch the real default profile with --restore-last-session (default false). IMPORTANT: Ask the user for explicit confirmation BEFORE calling with restart=true so they can save unsaved form inputs.' },
        executablePath: { type: 'string', description: 'Optional override path to browser executable.' },
        userDataDir: { type: 'string', description: 'Optional explicit Chromium user data directory.' },
        timeoutMs: { type: 'number', description: 'CDP readiness wait timeout in ms (default 15000).' },
        shutdownTimeoutMs: { type: 'number', description: 'Graceful SIGTERM shutdown wait timeout in ms when restart=true (default 10000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_list_tabs',
    description: 'List all open page tabs in QiAnXin Browser with targetId, title, and URL.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'browser_open_tab',
    description: 'Open a new tab in QiAnXin Browser and make it the active tab.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to open (default about:blank).' },
        autoLaunch: { type: 'boolean', description: 'Auto-launch QiAnXin Browser if CDP is not listening yet.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_select_tab',
    description: 'Switch the active controlled tab by targetId or 1-based index from browser_list_tabs.',
    inputSchema: {
      type: 'object',
      properties: {
        targetId: { type: 'string', description: 'Target ID from browser_list_tabs.' },
        index: { type: 'number', description: '1-based tab index from browser_list_tabs.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_close_tab',
    description: 'Close a browser tab by targetId (or the current active tab).',
    inputSchema: {
      type: 'object',
      properties: {
        targetId: { type: 'string', description: 'Optional target ID to close.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_navigate',
    description: 'Navigate the active tab to a URL, or go back/forward/reload.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL when action is "goto" (default).' },
        action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'], description: 'Navigation action (default "goto").' },
        ignoreCache: { type: 'boolean', description: 'Hard reload when action is "reload".' },
        timeoutMs: { type: 'number', description: 'Load wait timeout in ms (default 15000).' },
        targetId: { type: 'string', description: 'Optional target tab ID.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_snapshot',
    description: 'Read visible text and indexed interactive elements (e1, e2, ...) from the active tab, including same-origin iframes and shadow DOM. Call this before clicking or filling form fields.',
    inputSchema: {
      type: 'object',
      properties: {
        maxElements: { type: 'number', description: 'Max interactive elements to return (default 120, max 400).' },
        maxTextChars: { type: 'number', description: 'Max visible text characters to return (default 4000, max 20000).' },
        targetId: { type: 'string', description: 'Optional target tab ID.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element by ref (from browser_snapshot), CSS selector, or viewport (x, y) coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from browser_snapshot, e.g. "e5".' },
        selector: { type: 'string', description: 'CSS selector (searches document and same-origin iframes).' },
        x: { type: 'number', description: 'Viewport X coordinate when clicking by coordinates.' },
        y: { type: 'number', description: 'Viewport Y coordinate when clicking by coordinates.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default "left").' },
        clickCount: { type: 'number', enum: [1, 2], description: '1 for single click, 2 for double click.' },
        modifiers: { type: 'array', items: { type: 'string' }, description: 'Optional modifier keys: Control, Shift, Alt, Meta.' },
        targetId: { type: 'string', description: 'Optional target tab ID.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_fill',
    description: 'Focus an input/textarea/contenteditable element and enter text (supports Chinese/UTF-8 reliably).',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from browser_snapshot.' },
        selector: { type: 'string', description: 'CSS selector.' },
        text: { type: 'string', description: 'Text to type/insert.' },
        clear: { type: 'boolean', description: 'Clear existing text before inserting (default true).' },
        pressEnter: { type: 'boolean', description: 'Press Enter after typing (default false).' },
        targetId: { type: 'string', description: 'Optional target tab ID.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_press_key',
    description: 'Send a keyboard key or shortcut (e.g. "Enter", "Tab", "Escape", "Control+a", "ArrowDown").',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key name or chord, e.g. "Enter" or "Control+v".' },
        targetId: { type: 'string', description: 'Optional target tab ID.' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_select',
    description: 'Select an option in a <select> dropdown by value or visible label.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from browser_snapshot.' },
        selector: { type: 'string', description: 'CSS selector for the <select>.' },
        value: { type: 'string', description: 'Option value attribute.' },
        label: { type: 'string', description: 'Visible option label text.' },
        targetId: { type: 'string', description: 'Optional target tab ID.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the active page up/down/left/right or jump to top/bottom.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['down', 'up', 'left', 'right'], description: 'Scroll direction (default "down").' },
        amount: { type: 'number', description: 'Pixels to scroll (default 600).' },
        position: { type: 'string', enum: ['top', 'bottom'], description: 'Jump directly to top or bottom.' },
        targetId: { type: 'string', description: 'Optional target tab ID.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_upload_file',
    description: 'Attach local file(s) to an <input type="file"> element without opening a system file dialog.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'File input element ref from browser_snapshot.' },
        selector: { type: 'string', description: 'CSS selector (defaults to input[type="file"]).' },
        files: { type: 'array', items: { type: 'string' }, description: 'Absolute paths to local files on disk.' },
        targetId: { type: 'string', description: 'Optional target tab ID.' },
      },
      required: ['files'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture a PNG or JPEG screenshot of the active tab and return it as an image.',
    inputSchema: {
      type: 'object',
      properties: {
        fullPage: { type: 'boolean', description: 'Capture full scrollable page (default false, viewport only).' },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format (default "png").' },
        quality: { type: 'number', description: 'JPEG quality 10-100 (default 80).' },
        targetId: { type: 'string', description: 'Optional target tab ID.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_wait',
    description: 'Wait until a CSS selector appears, text appears on the page, URL matches, or a fixed delay elapses.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Wait for CSS selector to exist.' },
        text: { type: 'string', description: 'Wait for visible page text substring.' },
        urlIncludes: { type: 'string', description: 'Wait for location.href substring.' },
        ms: { type: 'number', description: 'Fixed wait in milliseconds when no condition is provided.' },
        timeoutMs: { type: 'number', description: 'Condition timeout in ms (default 10000).' },
        targetId: { type: 'string', description: 'Optional target tab ID.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_handle_dialog',
    description: 'Accept or dismiss an open JavaScript alert/confirm/prompt dialog.',
    inputSchema: {
      type: 'object',
      properties: {
        accept: { type: 'boolean', description: 'True to click OK/Accept (default true), false to Cancel/Dismiss.' },
        promptText: { type: 'string', description: 'Optional text to enter for prompt() dialogs.' },
        targetId: { type: 'string', description: 'Optional target tab ID.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_eval',
    description: 'Evaluate a JavaScript expression in the active tab and return its JSON-serializable value.',
    inputSchema: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'JavaScript expression to evaluate (promises are awaited).' },
        timeoutMs: { type: 'number', description: 'Evaluation timeout in ms (default 15000).' },
        targetId: { type: 'string', description: 'Optional target tab ID.' },
      },
      required: ['expression'],
      additionalProperties: false,
    },
  },
]

export async function dispatchTool(controller, name, args = {}) {
  switch (name) {
    case 'browser_status':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.status(), null, 2) }] }
    case 'browser_launch':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.launch(args), null, 2) }] }
    case 'browser_list_tabs':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.listTabs(), null, 2) }] }
    case 'browser_open_tab':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.openTab(args), null, 2) }] }
    case 'browser_select_tab':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.selectTab(args), null, 2) }] }
    case 'browser_close_tab':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.closeTab(args), null, 2) }] }
    case 'browser_navigate':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.navigate(args), null, 2) }] }
    case 'browser_snapshot':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.snapshot(args), null, 2) }] }
    case 'browser_click':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.click(args), null, 2) }] }
    case 'browser_fill':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.fill(args), null, 2) }] }
    case 'browser_press_key':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.pressKey(args), null, 2) }] }
    case 'browser_select':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.selectOption(args), null, 2) }] }
    case 'browser_scroll':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.scroll(args), null, 2) }] }
    case 'browser_upload_file':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.uploadFile(args), null, 2) }] }
    case 'browser_screenshot': {
      const shot = await controller.screenshot(args)
      return {
        content: [
          { type: 'image', data: shot.data, mimeType: shot.mimeType },
          { type: 'text', text: JSON.stringify({ targetId: shot.targetId, mimeType: shot.mimeType, bytes: Buffer.from(shot.data, 'base64').length }) },
        ],
      }
    }
    case 'browser_wait':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.waitFor(args), null, 2) }] }
    case 'browser_handle_dialog':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.handleDialog(args), null, 2) }] }
    case 'browser_eval':
      return { content: [{ type: 'text', text: JSON.stringify(await controller.evalJs(args), null, 2) }] }
    default:
      throw new Error(`Unknown tool: ${name}`)
  }
}

export function createMessageHandler(controller) {
  return async function handleJsonRpc(message) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return null
    const { id, method, params } = message
    // Notifications have no id and expect no reply.
    if (id === undefined || id === null) return null

    try {
      if (method === 'initialize') {
        const requested = params?.protocolVersion
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0]
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
            instructions: 'Controls the user\'s local QiAnXin Browser (Chrome 102 / CDP 1.3) on their real default profile. Call browser_status, browser_list_tabs, or browser_snapshot first to inspect open intranet pages and obtain element refs (e1, e2, ...). If QiAnXin Browser is already running without local CDP enabled, NEVER silently open an isolated blank browser: inform the user and ask for explicit confirmation before calling browser_launch({ restart: true }) (graceful SIGTERM + --restore-last-session to restore tabs and login state), or only use browser_launch({ isolated: true }) if the user explicitly declines restarting and asks for a separate window.',
          },
        }
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} }
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
      }
      if (method === 'tools/call') {
        const toolName = params?.name
        const toolArgs = params?.arguments ?? {}
        try {
          const result = await dispatchTool(controller, toolName, toolArgs)
          return { jsonrpc: '2.0', id, result }
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
              isError: true,
            },
          }
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      }
    }
  }
}

export function startStdioServer(options = {}) {
  const originalEnv = options.env ? { ...options.env } : { ...process.env }
  ensureLoopbackNoProxy(process.env)
  const controller = new QaxBrowserController({ ...options, env: originalEnv })
  const handle = createMessageHandler(controller)
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const rl = createInterface({ input, crlfDelay: Infinity })

  let queue = Promise.resolve()
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    queue = queue.then(async () => {
      let parsed
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`)
        return
      }
      const reply = await handle(parsed)
      if (reply) output.write(`${JSON.stringify(reply)}\n`)
    }).catch((error) => {
      process.stderr.write(`[${SERVER_NAME}] internal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    })
  })

  const shutdown = () => {
    controller.closePageSession()
  }
  rl.on('close', () => {
    queue = queue.finally(shutdown)
  })
  process.on('SIGINT', () => { shutdown(); process.exit(0) })
  process.on('SIGTERM', () => { shutdown(); process.exit(0) })
  return { controller, rl }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startStdioServer()
}
