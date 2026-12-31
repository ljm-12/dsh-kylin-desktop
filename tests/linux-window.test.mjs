import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { patchLinuxTray } from '../scripts/linux-tray-adapter.mjs'

const upstream = process.env.DSH_TEST_SOURCE
const options = { skip: !upstream }
const source = file => {
  const original = execFileSync('git', ['-C', upstream, 'show', `HEAD:apps/desktop/src/${file}`], { encoding: 'utf8' })
  return file === 'main.ts' ? patchLinuxTray(original) : original
}

test('official 0.4.0-rc.2 Linux primary window is frameless with custom caption; dialogs keep their frame', options, () => {
  const main = source('main.ts')
  const start = main.indexOf('  const window = new BrowserWindow({')
  const create = stripTypeScriptTypes(main.slice(start, main.indexOf('\n  window.webContents.setWindowOpenHandler', start)))
  for (const platform of ['linux', 'win32', 'darwin']) {
    for (const primary of [true, false]) {
      let supplied
      runInNewContext(create, {
        BrowserWindow: class { constructor(value) { supplied = value } },
        process: { platform }, primary, preload: 'preload.cjs', show: false,
        WINDOWS_TITLEBAR_HEIGHT: 40, chromeFallbackFill: () => '#f9fafb',
        nativeTheme: { shouldUseDarkColors: false },
      })
      assert.equal(supplied.frame, platform === 'linux' && primary ? false : undefined)
      assert.equal(supplied.autoHideMenuBar, platform === 'linux' && primary ? true : undefined)
      assert.equal(supplied.titleBarStyle, platform === 'darwin' ? 'hiddenInset' : platform === 'win32' && primary ? 'hidden' : undefined)
      assert.equal(supplied.webPreferences.sandbox, true)
      assert.equal(supplied.webPreferences.contextIsolation, true)
    }
  }
})

test('official Linux application menu stays hidden in favor of caption menus with Ctrl+Q shortcut', options, () => {
  const main = source('main.ts')
  const start = main.indexOf('  const refreshApplicationMenu = (): void => {')
  const refresh = stripTypeScriptTypes(main.slice(start, main.indexOf('\n  refreshApplicationMenu()', start)))
  for (const platform of ['linux', 'win32', 'darwin']) {
    let installed, relabelled = 0
    const controls = [{ role: 'toggleDevTools', visible: false }]
    runInNewContext(refresh + '\nrefreshApplicationMenu()', {
      process: { platform }, darwin: platform === 'darwin', app: { name: 'DeepSeek Harness' },
      Menu: { buildFromTemplate: items => items, setApplicationMenu: items => { installed = items } },
      windowsDevToolsShortcuts: controls, devToolsF12Shortcut: {}, applicationItems: () => [], platformMenus: () => [],
      quitMenuItem: () => ({ role: 'quit', label: '退出', accelerator: 'Ctrl+Q' }),
      currentDesktopLocale: () => ({ messages: { application: '应用' } }),
      tray: { relabel: () => relabelled++ },
    })
    if (platform === 'linux') {
      assert.equal(installed.length, 2)
      assert.equal(installed[1].role, 'quit')
      assert.equal(installed[1].visible, false)
    } else if (platform === 'win32') {
      assert.equal(installed, controls)
    }
    assert.equal(relabelled, 1)
  }
})

test('official Linux caption menus support application, edit, and terminal popups with sender checks', options, async () => {
  const main = source('main.ts')
  const start = main.indexOf("  if (process.platform === 'win32' || process.platform === 'linux') {\n    ipcMain.handle")
  assert.ok(start > 0)
  const register = stripTypeScriptTypes(main.slice(start, main.indexOf('\n  const hideMainWindow', start)))
  for (const platform of ['linux', 'win32', 'darwin']) {
    let menu, popup
    const frame = { url: 'dsh-app://app/' }
    const contents = { mainFrame: frame, getZoomFactor: () => 1.5, send() {} }
    const window = { webContents: contents, setTitleBarOverlay() {} }
    runInNewContext(register, {
      process: { platform }, mainWindow: window, SCHEME: 'dsh-app',
      ipcMain: { handle: (_channel, handler) => { menu = handler }, on: () => {} },
      DESKTOP_IPC: { windowsMenu: 'menu', windowsAppearance: 'appearance', terminalSelectAll: 'term-select-all' },
      assertDesktopSender: event => { assert.equal(event.senderFrame.url.startsWith('dsh-app://app/'), true) },
      applicationItems: () => [{ label: '应用' }], currentDesktopLocale: () => ({ messages: { copy: 'Copy', paste: 'Paste', selectAll: 'Select All' } }),
      Menu: { buildFromTemplate: items => ({ popup: options => { popup = { items, ...options }; options.callback() } }) },
      shortcuts: { sendEditingKey() {} },
    })
    if (platform === 'darwin') { assert.equal(menu, undefined); continue }
    const event = { sender: contents, senderFrame: frame }
    await menu(event, 'application', 10, 40)
    assert.equal(popup.x, 15)
    assert.equal(popup.y, 60)
    assert.equal(popup.window, window)
    await menu(event, 'edit', 10, 40)
    assert.ok(popup.items.length > 0)
    if (platform === 'linux') {
      await menu(event, 'terminal', 10, 40)
      assert.equal(popup.items.length, 3)
    } else {
      assert.throws(() => menu(event, 'terminal', 10, 40), /invalid popup/)
    }
    for (const invalid of [{ sender: {}, senderFrame: frame }, { sender: contents, senderFrame: { ...frame } }]) {
      assert.throws(() => menu(invalid, 'application', 0, 0), /rejected sender/)
    }
    for (const args of [['unknown', 0, 0], ['application', -1, 0], ['application', NaN, 0]]) {
      assert.throws(() => menu(event, ...args), /invalid popup/)
    }
  }
})

test('official Linux preload enables caption geometry and installs Linux window controls', options, () => {
  const preload = stripTypeScriptTypes(source('preload-caption.ts')).replace(/^import.*$/mg, '').replace('export function', 'function')
  for (const platform of ['linux', 'win32', 'darwin']) {
    const properties = {}, root = { dataset: {}, style: { setProperty: (key, value) => { properties[key] = value } } }
    let linuxCaptionCalls = 0, windowsAppearanceCalls = 0, menuCalls = 0
    runInNewContext(preload + '\ninstallWorkspaceCaption()', {
      process: { platform }, document: { documentElement: root, readyState: 'complete' },
      window: { addEventListener: () => {} }, WINDOWS_TITLEBAR_HEIGHT: 40,
      MutationObserver: class { observe() {} disconnect() {} },
      installCaptionMenu: () => { menuCalls++; return { update() {}, dispose() {} } },
      installLinuxCaption: () => { linuxCaptionCalls++ },
      syncWindowsAppearance: () => { windowsAppearanceCalls++ },
    })
    assert.equal(Object.hasOwn(root.dataset, 'windowsTitlebar'), platform !== 'darwin')
    assert.equal(properties['--dsh-windows-titlebar-height'], platform !== 'darwin' ? '40px' : undefined)
    assert.equal(menuCalls, platform !== 'darwin' ? 1 : 0)
    assert.equal(linuxCaptionCalls, platform === 'linux' ? 1 : 0)
    assert.equal(windowsAppearanceCalls, platform === 'win32' ? 1 : 0)
  }
})

test('official Linux fullscreen state reaches the document on transitions and after reload', options, () => {
  const main = source('main.ts')
  const start = main.indexOf("  if (process.platform === 'darwin' || process.platform === 'win32' || primary) {")
  const send = stripTypeScriptTypes(main.slice(start, main.indexOf("\n  if (process.platform === 'linux' && primary) {", start)))
  const listeners = {}, states = []
  let fullscreen = false, destroyed = false
  runInNewContext(send, {
    process: { platform: 'linux' }, primary: true, DESKTOP_IPC: { windowFullscreen: 'fullscreen' },
    window: {
      on: (name, callback) => { listeners[name] = callback },
      isDestroyed: () => destroyed, isFullScreen: () => fullscreen,
      webContents: { on: (name, callback) => { listeners[name] = callback }, send: (_name, state) => states.push(state) },
    },
  })
  listeners['did-finish-load']()
  fullscreen = true
  listeners['enter-full-screen']()
  listeners['did-finish-load']()
  fullscreen = false
  listeners['leave-full-screen']()
  destroyed = true
  listeners['did-finish-load']()
  assert.deepEqual(states, [false, true, true, false])
  const preload = stripTypeScriptTypes(source('preload-platform.ts')).replace(/^import.*$/mg, '').replaceAll('export function', 'function')
  let handler
  const root = { dataset: {} }
  runInNewContext(preload + '\nsyncWindowFullscreen()', {
    process: { platform: 'linux' }, document: { documentElement: root },
    ipcRenderer: { on: (_channel, listener) => { handler = listener } }, DESKTOP_IPC: { windowFullscreen: 'fullscreen' },
  })
  handler({}, true)
  assert.equal(root.dataset.fullscreen, 'true')
  handler({}, false)
  assert.equal(Object.hasOwn(root.dataset, 'fullscreen'), false)
})
