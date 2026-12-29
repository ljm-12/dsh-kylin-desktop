import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { patchLinuxTray } from '../scripts/linux-tray-adapter.mjs'
import { patchOfficialDesktop } from '../scripts/patch-official-desktop.mjs'
import { verifyOfficialSource } from '../scripts/verify-official-source.mjs'

const upstream = process.env.DSH_TEST_SOURCE
const options = { skip: !upstream }
const originalMain = () => readFileSync(join(upstream, 'apps/desktop/src/main.ts'), 'utf8')

test('official Linux close separates caption dismiss (tray hide/minimize) from compositor close (quit)', options, async () => {
  const source = patchLinuxTray(originalMain())
  const start = source.indexOf('  const pendingLinuxCloses = new WeakMap<BrowserWindow, symbol>()')
  const end = source.indexOf('\n  const createMainWindow = (): BrowserWindow => {', start)
  assert.ok(start > 0 && end > start)
  const block = stripTypeScriptTypes(source.slice(start, end))
  for (const registered of [true, false]) {
    let closeHandler, captionHandler, hidden = 0, minimized = 0, quit = 0, prevented = 0
    const frame = {}
    const webContents = { mainFrame: frame }
    const window = {
      webContents,
      on: (event, cb) => { if (event === 'close') closeHandler = cb },
      once: () => {},
      isDestroyed: () => false,
      isMaximized: () => false,
      hide: () => hidden++,
      minimize: () => minimized++,
      maximize: () => {},
      unmaximize: () => {},
    }
    const context = {
      quitting: false, shellInstallerOwnsQuit: false, sessionEnding: false, recovery: { active: false },
      updateDialog: { isOpen: false, focus() {} }, desktopSettings: { linuxTrayEnabled: true },
      tray: registered ? {} : undefined, mainWindow: window,
      hasLinuxTrayHost: async () => registered, hasLinuxTrayItem: async () => registered,
      createDesktopTray: () => { context.tray = {} },
      DESKTOP_IPC: { linuxCaption: 'linux-caption' },
      ipcMain: { on: (_channel, cb) => { captionHandler = cb }, removeListener: () => {} },
      app: { quit: () => quit++ },
    }
    runInNewContext(`${block}\nbindLinuxClose(mainWindow, () => false);`, context)
    captionHandler({ sender: webContents, senderFrame: frame }, 'dismiss')
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(hidden, registered ? 1 : 0)
    assert.equal(minimized, registered ? 0 : 1)
    assert.equal(quit, 0)
    closeHandler({ preventDefault: () => prevented++ })
    assert.equal(prevented, 1)
    assert.equal(quit, 1, 'Compositor close (Alt+F4) follows official Linux quit behavior')
  }
})

test('Linux quit waits for official Host/storage teardown before reaping workers and exiting', options, async () => {
  const source = patchLinuxTray(originalMain())
  const start = source.indexOf('  const finishQuit = (): void => {')
  const handler = stripTypeScriptTypes(source.slice(start, source.indexOf("  app.on('before-quit'", start)))
  for (const platform of ['linux', 'win32']) {
    const events = []
    let releaseHost
    const host = new Promise(resolve => { releaseHost = resolve })
    const context = { quitting: false, shuttingDown: false, updateJournal: undefined,
      quitConfirmation: { dispose() {} }, backgroundNotice: undefined, tray: undefined, stopAccount: undefined,
      welcomeWindow: undefined, mainWindow: undefined, updateSchedule: { dispose() {} },
      updateDialog: { dispose() {} }, mandatoryUI: undefined, mandatoryPolicy: undefined, policyAuth: undefined,
      stopOperationReports: async () => {}, operationJournal: undefined, disposeFileDrag: async () => {},
      backend: { close: () => host }, platformView: { dispose: () => Promise.resolve() },
      kylinProcesses: platform === 'linux' ? { stop: async () => { events.push('workers-stopped') } } : undefined,
      app: { quit: () => events.push('quit'), exit: code => events.push(`exit-${code}`) }, console }
    runInNewContext(handler + '\nfinishQuit();', context)
    assert.deepEqual(events, [], 'Cleanup must not interrupt the pending official shutdown')
    releaseHost()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(events, platform === 'linux' ? ['workers-stopped', 'quit'] : ['quit'])
  }
})

test('upstream tray routes icon activation and menu actions through open and graceful quit', options, () => {
  const source = readFileSync(join(upstream, 'apps/desktop/src/tray.ts'), 'utf8')
  const context = { Menu: { buildFromTemplate: items => items },
    nativeImage: { createFromPath: path => ({ path }) },
    Tray: class {
      constructor(icon) { context.instance = this; this.icon = icon; this.events = {}; this.destroyed = 0 }
      on(name, callback) { this.events[name] = callback }
      setToolTip(value) { this.tooltip = value }
      setContextMenu(value) { this.menu = value }
      destroy() { this.destroyed++ }
    } }
  runInNewContext(stripTypeScriptTypes(source, { mode: 'transform' }).replace(/^import.*$/mg, '').replace('export class', 'class')
    + '\nglobalThis.DesktopTray = DesktopTray;', context)
  let opened = 0, quit = 0
  const tray = new context.DesktopTray({ iconPath: 'icon.png',
    locale: () => ({ messages: { aboutProduct: 'DeepSeek Harness', openApplication: '显示窗口', quitApplication: '退出' } }),
    open: () => opened++, quit: () => quit++ })
  context.instance.events.click()
  context.instance.menu[0].click()
  context.instance.menu[2].click()
  assert.equal(opened, 2)
  assert.equal(quit, 1)
  assert.equal(context.instance.menu[0].label, '显示窗口')
  tray.dispose()
  tray.dispose()
  assert.equal(context.instance.destroyed, 1)
})

test('source gate rejects edits beyond the exact Kylin ARM64 adapters', options, () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-tray-source-gate-'))
  const source = join(root, 'source')
  try {
    execFileSync('git', ['clone', '--quiet', '--shared', upstream, source])
    patchOfficialDesktop(source)
    verifyOfficialSource(source)
    const cleanup = join(source, 'apps/desktop/src/kylin-process-tree.ts')
    const originalCleanup = readFileSync(cleanup, 'utf8')
    writeFileSync(cleanup, originalCleanup + '\n// unrelated process control\n')
    assert.throws(() => verifyOfficialSource(source), /process cleanup must match/)
    writeFileSync(cleanup, originalCleanup)
    const main = join(source, 'apps/desktop/src/main.ts')
    writeFileSync(main, readFileSync(main, 'utf8') + '\n// unrelated change\n')
    assert.throws(() => verifyOfficialSource(source), /exact Kylin worker-cleanup hook/)
    writeFileSync(main, readFileSync(main, 'utf8').replace('\n// unrelated change\n', ''))
    const preload = join(source, 'apps/desktop/src/preload-platform.ts')
    const originalPreload = readFileSync(preload, 'utf8')
    writeFileSync(preload, originalPreload + '\n// unrelated preload change\n')
    assert.throws(() => verifyOfficialSource(source), /must remain unchanged/)
    writeFileSync(preload, originalPreload)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
