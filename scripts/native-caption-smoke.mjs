/** Exercise official Linux frameless BrowserWindow, linux-caption controls, and caption CSS before a full build. */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { stripTypeScriptTypes } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { dragCaption } from './caption-drag-smoke.mjs'

const electron = process.argv[2], upstream = process.env.DSH_TEST_SOURCE
assert.ok(electron && upstream && process.env.DISPLAY)
const scratch = mkdtempSync(join(tmpdir(), 'dsh-native-caption-'))
const manager = spawn('openbox', ['--sm-disable'], { stdio: 'ignore' })
let child, output = ''
try {
  let managerReady = false
  for (let attempt = 0; attempt < 100; attempt++) {
    managerReady = /window id # 0x[1-9a-f]/i.test(execFileSync('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'], { encoding: 'utf8' }))
    if (managerReady) break
    await delay(100)
  }
  assert.ok(managerReady, 'Openbox did not claim the virtual display')
  const main = readFileSync(join(upstream, 'apps/desktop/src/main.ts'), 'utf8')
  const start = main.indexOf('  const window = new BrowserWindow({')
  const create = stripTypeScriptTypes(main.slice(start, main.indexOf('\n  window.webContents.setWindowOpenHandler', start)))
  const linuxCaption = stripTypeScriptTypes(readFileSync(join(upstream, 'apps/desktop/src/linux-caption.ts'), 'utf8'), { mode: 'transform' })
    .replace(/^import.*$/mg, '').replace('export function', 'function')
  const css = readFileSync(join(upstream, 'packages/client/ui-layout/src/client/AppFrame.module.css'), 'utf8')
    .replace(/:global\(([^)]+)\)/g, '$1')
  const html = join(scratch, 'caption.html'), state = join(scratch, 'ready.json'), preloadFile = join(scratch, 'preload.cjs')
  writeFileSync(preloadFile, `const {ipcRenderer}=require('electron');
const DESKTOP_IPC={linuxCaption:'dsh-desktop:linux-caption',linuxMaximized:'dsh-desktop:linux-maximized'};
const resolveDesktopLocale=()=>({messages:{minimizeWindow:'Minimize',toggleMaximize:'Maximize or restore',closeWindow:'Close'}});
${linuxCaption}
installLinuxCaption();
`)
  writeFileSync(html, `<html data-windows-titlebar data-platform="linux" style="--dsh-windows-titlebar-height:40px;--dsw-specific-sidebar-fill:#f9fafb;--dsw-alias-bg-base:white;--dsw-alias-label-primary:#0f1115"><head><style>
    html,body,#root{height:100%;margin:0}${css}
    </style></head><body><div id="root"><div class="frame" style="grid-template-columns:240px 1fr">
    <div class="sidebarCol">Sidebar</div><div class="centerCol">Workspace</div><div class="overlayLayer" data-shell-overlay></div>
    </div></div></body></html>`)
  const fixture = join(scratch, 'app.cjs')
  writeFileSync(fixture, `const {app,BrowserWindow,ipcMain,nativeTheme}=require('electron');
    const {writeFileSync}=require('node:fs');
    const WINDOWS_TITLEBAR_HEIGHT=40,chromeFallbackFill=()=>'#f9fafb';
    app.setPath('userData',${JSON.stringify(join(scratch, 'profile'))});
    app.whenReady().then(async()=>{
      const primary=true,show=true,preload=${JSON.stringify(preloadFile)};
      ${create}
      const sendMaximized=()=>{if(!window.isDestroyed())window.webContents.send('dsh-desktop:linux-maximized',window.isMaximized());};
      window.on('maximize',sendMaximized);window.on('unmaximize',sendMaximized);
      ipcMain.on('dsh-desktop:linux-caption',(_event,action)=>{
        if(action==='maximize'){if(window.isMaximized())window.unmaximize();else window.maximize();}
        else if(action==='minimize')window.minimize();
        else if(action==='dismiss')app.quit();
      });
      await window.loadFile(${JSON.stringify(html)});
      const caption=await window.webContents.executeJavaScript(\`JSON.stringify((()=>{
        const host=document.querySelector('[data-window-controls]');
        const buttons=Array.from(host?.shadowRoot?.querySelectorAll('button')??[]);
        return {width:innerWidth,scale:devicePixelRatio,controls:buttons.map(b=>{
          const r=b.getBoundingClientRect();
          return {label:b.getAttribute('aria-label'),x:r.x,y:r.y,width:r.width,height:r.height};
        })};
      })())\`);
      writeFileSync(${JSON.stringify(state)},caption);
    });`)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(electron, ['--no-sandbox', '--disable-gpu', fixture], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', bytes => { output += bytes })
  child.stderr.on('data', bytes => { output += bytes })
  for (let i = 0; i < 100 && !existsSync(state) && child.exitCode === null; i++) await delay(100)
  assert.ok(existsSync(state), `Native caption did not render: ${output}`)
  const caption = JSON.parse(readFileSync(state, 'utf8'))
  assert.equal(caption.controls.length, 3, `Expected 3 official Linux window controls: ${JSON.stringify(caption)}`)
  const x11 = args => execFileSync('xdotool', args, { encoding: 'utf8', timeout: 5000 })
  const window = x11(['search', '--onlyvisible', '--pid', String(child.pid)]).trim().split('\n')[0]
  const decorations = execFileSync('xprop', ['-id', window, '_MOTIF_WM_HINTS'], { encoding: 'utf8' })
  const hints = decorations.match(/=\s*(0x[\da-f]+|\d+),\s*(0x[\da-f]+|\d+),\s*(0x[\da-f]+|\d+)/i)
  assert.ok(hints && (Number(hints[1]) & 2) !== 0 && Number(hints[3]) === 0, 'System titlebar still decorates the Linux window')
  const controlsLeft = Math.min(...caption.controls.map(item => item.x))
  const dragX = await dragCaption(window, { x: 200, width: Math.floor((controlsLeft - 240) * caption.scale) }, x11)
  const clickControl = index => {
    const item = caption.controls[index]
    const cx = Math.round((item.x + item.width / 2) * caption.scale)
    const cy = Math.round((item.y + item.height / 2) * caption.scale)
    x11(['mousemove', '--window', window, String(cx), String(cy), 'click', '1'])
  }
  const stateOfWindow = () => execFileSync('xprop', ['-id', window, '_NET_WM_STATE'], { encoding: 'utf8' })
  clickControl(1)
  await delay(300)
  assert.match(stateOfWindow(), /_NET_WM_STATE_MAXIMIZED_VERT/)
  x11(['mousemove', '--window', window, String(dragX), '20', 'click', '--repeat', '2', '--delay', '100', '1'])
  await delay(300)
  assert.doesNotMatch(stateOfWindow(), /_NET_WM_STATE_MAXIMIZED_VERT/)
  clickControl(0)
  await delay(300)
  assert.match(stateOfWindow(), /_NET_WM_STATE_HIDDEN/)
  x11(['windowmap', '--sync', window, 'windowactivate', '--sync', window])
  await delay(200)
  clickControl(2)
  for (let i = 0; i < 50 && child.exitCode === null; i++) await delay(100)
  assert.equal(child.exitCode, 0, `Official Linux close button did not dismiss: ${output}`)
  console.log('Native caption smoke passed: official Linux frameless caption + controls + drag/maximize/restore/minimize/dismiss', JSON.stringify(caption))
} finally {
  manager.kill()
  if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error } }
  rmSync(scratch, { recursive: true, force: true })
}
