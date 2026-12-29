/** Qualify official Linux StatusNotifier tray, busctl probing, and Kylin worker cleanup before full build. */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { stripTypeScriptTypes } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'

const electron = process.argv[2]
const upstream = process.env.DSH_TEST_SOURCE
assert.ok(electron && upstream && process.env.DISPLAY && process.env.DBUS_SESSION_BUS_ADDRESS)
assert.ok(existsSync(electron), `Electron binary was not downloaded: ${electron}`)
const scratch = mkdtempSync(join(tmpdir(), 'dsh-native-tray-'))
const registry = join(scratch, 'tray.json'), state = join(scratch, 'window.json')
const probe = fileURLToPath(new URL('./tray-session-probe.py', import.meta.url))
const manager = spawn('openbox', ['--sm-disable'], { stdio: 'ignore' })
const watcher = spawn('/usr/bin/python3', [probe, 'watch', registry], { stdio: ['ignore', 'ignore', 'pipe'] })
let output = '', child
watcher.stderr.on('data', bytes => { output += bytes })
const action = name => execFileSync('/usr/bin/python3', [probe, name, registry], { encoding: 'utf8', timeout: 8000 })
async function until(condition, description) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return
    await delay(100)
  }
  throw new Error(`${description}: ${output}`)
}
try {
  await until(() => existsSync(registry), 'Tray watcher did not start')
  await until(() => /window id # 0x[1-9a-f]/i.test(execFileSync('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'], { encoding: 'utf8' })),
    'Openbox did not claim the virtual display')
  const tray = stripTypeScriptTypes(readFileSync(join(upstream, 'apps/desktop/src/tray.ts'), 'utf8'), { mode: 'transform' })
    .replace(/^import.*$/mg, '').replace('export class', 'class')
  const linuxTray = stripTypeScriptTypes(readFileSync(join(upstream, 'apps/desktop/src/linux-tray.ts'), 'utf8'), { mode: 'transform' })
    .replace(/^import.*$/mg, '').replaceAll('export async function', 'async function')
  const cleanup = stripTypeScriptTypes(readFileSync(new URL('../build/kylin-process-tree.ts', import.meta.url), 'utf8'), { mode: 'transform' })
    .replace(/^import.*$/mg, '').replace('export class', 'class')
  const html = join(scratch, 'tray.html')
  writeFileSync(html, `<!doctype html><html><head><title>Kylin tray qualification</title><style>
html,body{margin:0;height:100%}
#dismiss{width:100%;height:100%;font-size:24px;border:0}
</style></head><body><button id="dismiss">Dismiss to tray</button><script>
const { ipcRenderer } = require('electron');
document.getElementById('dismiss').addEventListener('click', () => ipcRenderer.send('test:dismiss'));
</script></body></html>`)
  const fixture = join(scratch, 'app.cjs')
  writeFileSync(fixture, `const {app,BrowserWindow,ipcMain,Menu,nativeImage,Tray}=require('electron');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {writeFileSync,renameSync,readFileSync,readdirSync,readlinkSync}=require('node:fs');
const {dirname,join}=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const scrubbedParentEnv=()=>process.env;
${cleanup}
const ownedProcesses=new KylinProcessTree();
${tray}
${linuxTray}
app.setPath('userData',${JSON.stringify(join(scratch, 'profile'))});
let quitting=false,tray;
app.whenReady().then(async()=>{
 const hostReady=await hasLinuxTrayHost();
 if(!hostReady) throw new Error('Official hasLinuxTrayHost() returned false against StatusNotifierWatcher');
 const window=new BrowserWindow({title:'Kylin tray qualification',width:500,height:300,frame:false,autoHideMenuBar:true,
   webPreferences:{contextIsolation:false,nodeIntegration:true}});
 window.setIcon(${JSON.stringify(join(upstream,'apps/desktop/resources/icon-windows.png'))});
 const publish=(extra={})=>{writeFileSync(${JSON.stringify(state + '.tmp')},JSON.stringify({visible:window.isVisible(),...extra}));renameSync(${JSON.stringify(state + '.tmp')},${JSON.stringify(state)});};
 tray=new DesktopTray({iconPath:${JSON.stringify(join(upstream,'apps/desktop/resources/icon-windows.png'))},
   locale:()=>({messages:{aboutProduct:'Tray qualification',openApplication:'Show',quitApplication:'Quit'}}),
   open:()=>{window.show();window.focus();},quit:()=>setTimeout(()=>app.quit(),20)});
 ipcMain.on('test:dismiss',async()=>{
   try {
     const registered=await hasLinuxTrayItem();
     console.log('hasLinuxTrayItem:',registered);
     if(!registered) throw new Error('Official hasLinuxTrayItem() did not detect this Electron process');
     window.hide();
   } catch (error) {
     console.error('test:dismiss failed:',error);
     app.exit(1);
   }
 });
 window.on('hide',()=>publish({dismissed:true}));
 window.on('show',()=>publish({dismissed:false}));
 await window.loadFile(${JSON.stringify(html)});
 publish({hostReady});
}).catch(error=>{console.error(error);app.exit(1);});
app.on('before-quit',event=>{if(quitting)return;event.preventDefault();quitting=true;tray?.dispose();
console.log('Native cleanup candidates',JSON.stringify(ownedProcesses.capture().map(item=>({pid:item.pid,exe:readlinkSync('/proc/'+item.pid+'/exe'),args:readFileSync('/proc/'+item.pid+'/cmdline','utf8')}))));
ownedProcesses.stop().then(()=>app.quit(),()=>app.exit(1));});
`)
  const environment = { ...process.env }
  delete environment.ELECTRON_RUN_AS_NODE
  child = spawn(electron, ['--no-sandbox', '--disable-gpu', fixture], { env: environment, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', bytes => { output += bytes })
  child.stderr.on('data', bytes => { output += bytes })
  await until(() => existsSync(state) && JSON.parse(readFileSync(registry)).items.length > 0, 'Native tray did not register')
  const info = JSON.parse(action('info'))
  assert.equal(info.status, 'Active')
  assert.equal(info.icon, true)
  assert.deepEqual(info.entries.map(entry => entry.label), ['Show', 'Quit'])
  const window = execFileSync('xdotool', ['search', '--all', '--onlyvisible', '--pid', String(child.pid), '--name', '^Kylin tray qualification$'], { encoding: 'utf8' }).trim().split('\n')[0]
  const dismissWindow = async () => {
    execFileSync('xdotool', ['windowactivate', '--sync', window])
    await delay(150)
    execFileSync('xdotool', ['mousemove', '--window', window, '250', '150', 'click', '1'])
  }
  await dismissWindow()
  await until(() => !JSON.parse(readFileSync(state)).visible, 'Dismiss button did not hide window to tray')
  assert.equal(child.exitCode, null)
  action('activate')
  await until(() => JSON.parse(readFileSync(state)).visible, 'Tray activation did not restore the window')
  await dismissWindow()
  await until(() => !JSON.parse(readFileSync(state)).visible, 'Second dismiss did not hide window')
  action('open')
  await until(() => JSON.parse(readFileSync(state)).visible, 'Show menu did not restore the window')
  action('quit')
  await until(() => child.exitCode !== null, 'Quit menu did not stop Electron')
  assert.equal(child.exitCode, 0)
  console.log('Native Electron tray smoke passed: strict UKUI registration, busctl probe, unique-owner calls, icon, dismiss/hide, activation, Show, Quit', JSON.stringify(info))
} finally {
  watcher.kill(); manager.kill()
  if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error } }
  rmSync(scratch, { recursive: true, force: true })
}
