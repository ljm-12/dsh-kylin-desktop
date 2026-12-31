import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import {
  MANAGED_MARKER,
  inspectQaxbrowserIntegration,
  integrateQaxbrowserLauncher,
  restoreQaxbrowserLauncher,
  rewriteDesktopEntry,
} from '../build/qaxbrowser-mcp/integrate-qaxbrowser-launcher.mjs'

const LAUNCH_SCRIPT = fileURLToPath(new URL('../build/qaxbrowser-mcp/launch-qaxbrowser-debug.sh', import.meta.url))
const MCP_LAUNCHER_SCRIPT = fileURLToPath(new URL('../build/qaxbrowser-mcp/dsh-qaxbrowser-mcp.sh', import.meta.url))
const INTEGRATE_SCRIPT = fileURLToPath(new URL('../build/qaxbrowser-mcp/integrate-qaxbrowser-launcher.mjs', import.meta.url))
const KYLIN_LAUNCHER = fileURLToPath(new URL('../build/kylin-launcher.sh', import.meta.url))
const DEB_POSTINSTALL = fileURLToPath(new URL('../build/deb-postinstall.sh', import.meta.url))
const DEB_POSTRM = fileURLToPath(new URL('../build/deb-postrm.sh', import.meta.url))

const SAMPLE_SYSTEM_DESKTOP = `[Desktop Entry]
Version=1.0
Name=QAXBrowser
Name[zh_CN]=奇安信可信浏览器
Comment=Access the Internet
Comment[zh_CN]=安全访问内网与互联网
Exec=/usr/bin/qaxbrowser-safe-stable %U
TryExec=/usr/bin/qaxbrowser-safe-stable
StartupNotify=true
Terminal=false
Icon=qaxbrowser-safe
Type=Application
Categories=Network;WebBrowser;
MimeType=text/html;application/xhtml+xml;
StartupWMClass=Qaxbrowser-safe
Actions=new-window;new-private-window;

[Desktop Action new-window]
Name=New Window
Name[zh_CN]=新建窗口
Exec=/usr/bin/qaxbrowser-safe-stable --new-window

[Desktop Action new-private-window]
Name=New Incognito Window
Name[zh_CN]=新建无痕窗口
Exec=/usr/bin/qaxbrowser-safe-stable --incognito
`

async function getUnusedPort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function startMockCdpServer() {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/json/version') {
      res.end(JSON.stringify({
        Browser: 'Chrome/102.0.5005.200',
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/mock`,
      }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

function makeFakeBrowserRecorder(dir, binaryName, logFile) {
  const binPath = join(dir, binaryName)
  writeFileSync(
    binPath,
    `#!/usr/bin/env bash
set -euo pipefail
: > ${JSON.stringify(logFile)}
for arg in "$@"; do
  printf '%s\\n' "$arg" >> ${JSON.stringify(logFile)}
done
printf 'INVOKED\\n' >> ${JSON.stringify(logFile)}
`,
    { mode: 0o755 },
  )
  chmodSync(binPath, 0o755)
  return binPath
}

function makeFakeRunningBrowser(dir, binaryName, { ignoreTerm = false, signalLog }) {
  const binPath = join(dir, binaryName)
  const trapBody = ignoreTerm
    ? `printf 'SIGTERM_IGNORED\\n' >> ${JSON.stringify(signalLog)}`
    : `printf 'SIGTERM_EXITED\\n' >> ${JSON.stringify(signalLog)}; exit 0`
  writeFileSync(
    binPath,
    `#!/usr/bin/env bash
trap ${JSON.stringify(trapBody)} TERM
printf 'READY\\n'
while true; do
  sleep 0.1 &
  wait $! || true
done
`,
    { mode: 0o755 },
  )
  chmodSync(binPath, 0o755)
  return binPath
}

async function spawnReadyProcess(binPath, args = []) {
  const child = spawn(binPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((resolve, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Error(`Mock process did not become ready: ${out}`)), 5000)
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8')
      if (out.includes('READY')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('exit', (code) => {
      if (!out.includes('READY')) {
        clearTimeout(timer)
        reject(new Error(`Mock process exited early (${code}): ${out}`))
      }
    })
  })
  return child
}

function forceKillQuietly(child) {
  if (!child || child.exitCode !== null) return
  try {
    child.kill('SIGKILL')
  } catch {
    // Already exited.
  }
}

function runCommandAsync(command, args, { env, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      forceKillQuietly(child)
      reject(new Error(`Command timed out after ${timeoutMs}ms: ${command} ${args.join(' ')}`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('close', (status, signal) => {
      clearTimeout(timer)
      resolve({ status, signal, stdout, stderr })
    })
  })
}

test('rewriteDesktopEntry rewrites all QiAnXin Exec lines, preserves metadata/actions/shebang, and is idempotent', () => {
  const first = rewriteDesktopEntry(SAMPLE_SYSTEM_DESKTOP)
  assert.equal(first.matched, true)
  assert.equal(first.changed, true)
  assert.equal(first.rewrittenExecCount, 3)
  assert.ok(first.content.startsWith(`${MANAGED_MARKER}\n[Desktop Entry]\n`))
  assert.match(first.content, /^Exec=\/usr\/bin\/qaxbrowser-dsh-debug %U$/m)
  assert.match(first.content, /^Exec=\/usr\/bin\/qaxbrowser-dsh-debug --new-window$/m)
  assert.match(first.content, /^Exec=\/usr\/bin\/qaxbrowser-dsh-debug --incognito$/m)
  assert.match(first.content, /^Name\[zh_CN\]=奇安信可信浏览器$/m)
  assert.match(first.content, /^Name\[zh_CN\]=新建无痕窗口$/m)
  assert.match(first.content, /^Icon=qaxbrowser-safe$/m)
  assert.match(first.content, /^MimeType=text\/html;application\/xhtml\+xml;$/m)
  assert.match(first.content, /^StartupWMClass=Qaxbrowser-safe$/m)
  assert.match(first.content, /^TryExec=\/usr\/bin\/qaxbrowser-safe-stable$/m)

  // Second run must be completely idempotent (no duplicate marker, no diff).
  const second = rewriteDesktopEntry(first.content)
  assert.equal(second.matched, true)
  assert.equal(second.changed, false)
  assert.equal(second.content, first.content)
  assert.equal(second.content.split(MANAGED_MARKER).length - 1, 1)

  // Preserves shebang on line 1 and `env KEY=VAL` prefixes.
  const withShebangAndEnv = `#!/usr/bin/env xdg-open\n[Desktop Entry]\nName=QiAnXin\nExec=env LANG=zh_CN.UTF-8 /opt/qianxin.com/qaxbrowser/qaxbrowser-safe %f\n`
  const shebangResult = rewriteDesktopEntry(withShebangAndEnv)
  assert.equal(shebangResult.matched, true)
  assert.equal(shebangResult.changed, true)
  const lines = shebangResult.content.split('\n')
  assert.equal(lines[0], '#!/usr/bin/env xdg-open')
  assert.equal(lines[1], MANAGED_MARKER)
  assert.match(shebangResult.content, /^Exec=env LANG=zh_CN\.UTF-8 \/usr\/bin\/qaxbrowser-dsh-debug %f$/m)

  // Non-browser QiAnXin entries (e.g. TianQing security agent) must never be modified.
  const nonBrowser = `[Desktop Entry]\nName=QiAnXin TianQing\nExec=/opt/qianxin/tianqing/qax-agent --tray\n`
  const nonBrowserResult = rewriteDesktopEntry(nonBrowser)
  assert.equal(nonBrowserResult.matched, false)
  assert.equal(nonBrowserResult.changed, false)
  assert.equal(nonBrowserResult.content, nonBrowser)
})

test('integrate-qaxbrowser-launcher supports --auto, --enable, pre-existing backups, exact --restore, .disabled opt-out, and env opt-out', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qax-integrate-test-'))
  try {
    const homeDir = join(root, 'home')
    const systemAppsDir = join(root, 'usr-share-applications')
    const xdgDataHome = join(homeDir, '.local', 'share')
    const xdgConfigHome = join(homeDir, '.config')
    const userAppsDir = join(xdgDataHome, 'applications')
    const backupDir = join(xdgDataHome, 'dsh-qaxbrowser-backup')
    const desktopZhDir = join(homeDir, '桌面')
    const customDesktopDir = join(homeDir, 'WorkDesktop')
    const ukuiConfigDir = join(xdgConfigHome, 'ukui')

    mkdirSync(systemAppsDir, { recursive: true })
    mkdirSync(userAppsDir, { recursive: true })
    mkdirSync(desktopZhDir, { recursive: true })
    mkdirSync(customDesktopDir, { recursive: true })
    mkdirSync(ukuiConfigDir, { recursive: true })

    // System entries: two QiAnXin browser entries, our own debug entry (must exclude), and a non-browser QiAnXin agent.
    writeFileSync(join(systemAppsDir, 'qaxbrowser-safe-stable.desktop'), SAMPLE_SYSTEM_DESKTOP)
    writeFileSync(
      join(systemAppsDir, 'QaxBrowser.desktop'),
      `[Desktop Entry]\nName=QaxBrowser\nName[zh_CN]=奇安信浏览器\nExec=/usr/bin/qaxbrowser %u\n`,
    )
    writeFileSync(
      join(systemAppsDir, 'qaxbrowser-dsh-debug.desktop'),
      `[Desktop Entry]\nName=QiAnXin Browser (DeepSeek AI)\nExec=/usr/bin/qaxbrowser-dsh-debug %U\n`,
    )
    writeFileSync(
      join(systemAppsDir, 'qax-tianqing.desktop'),
      `[Desktop Entry]\nName=QiAnXin TianQing\nExec=/opt/qianxin/tianqing/qax-edr\n`,
    )

    // Pre-existing user override for qaxbrowser-safe-stable.desktop (must be backed up and restored exactly).
    const preExistingUserShadow = `[Desktop Entry]\nName=My Custom QAX\nName[zh_CN]=我的奇安信\nExec=/usr/bin/qaxbrowser-safe-stable --lang=zh-CN %U\nIcon=custom-qax\n`
    const userShadowPath = join(userAppsDir, 'qaxbrowser-safe-stable.desktop')
    writeFileSync(userShadowPath, preExistingUserShadow, { mode: 0o640 })
    chmodSync(userShadowPath, 0o640)

    // Desktop shortcut in ~/桌面 (0755 executable with shebang) + symlinked shortcut in XDG_DESKTOP_DIR.
    writeFileSync(join(xdgConfigHome, 'user-dirs.dirs'), 'XDG_DESKTOP_DIR="$HOME/WorkDesktop"\n')
    const desktopShortcutPath = join(desktopZhDir, 'qaxbrowser-safe-stable.desktop')
    const originalDesktopShortcut = `#!/usr/bin/env xdg-open\n[Desktop Entry]\nName[zh_CN]=奇安信可信浏览器\nExec=/usr/bin/qaxbrowser-safe-stable %U\nIcon=qaxbrowser-safe\n`
    writeFileSync(desktopShortcutPath, originalDesktopShortcut, { mode: 0o755 })
    chmodSync(desktopShortcutPath, 0o755)

    const symlinkShortcutPath = join(customDesktopDir, 'qaxbrowser.desktop')
    const symlinkTarget = join(systemAppsDir, 'QaxBrowser.desktop')
    symlinkSync(symlinkTarget, symlinkShortcutPath)

    // UKUI panel.conf with hardcoded system path (must be detected read-only and NEVER modified).
    const ukuiPanelPath = join(ukuiConfigDir, 'panel.conf')
    const originalUkuiPanel = `[quicklaunch]\napps\\1\\desktop=/usr/share/applications/qaxbrowser-safe-stable.desktop\napps\\2\\desktop=/usr/share/applications/qaxbrowser-dsh-debug.desktop\n# apps\\3\\desktop=/usr/share/applications/qaxbrowser.desktop\n`
    writeFileSync(ukuiPanelPath, originalUkuiPanel)

    const baseOpts = { homeDir, xdgDataHome, xdgConfigHome, systemAppsDir, userAppsDir, backupDir, ukuiConfigDir }

    // 1. DSH_QAX_INTEGRATE_LAUNCHER=0 skips --auto cleanly without creating backupDir.
    const envSkipped = integrateQaxbrowserLauncher({
      ...baseOpts,
      auto: true,
      env: { ...process.env, HOME: homeDir, DSH_QAX_INTEGRATE_LAUNCHER: '0' },
    })
    assert.equal(envSkipped.skipped, true)
    assert.equal(envSkipped.reason, 'disabled-by-env')
    assert.equal(existsSync(backupDir), false)
    assert.equal(readFileSync(userShadowPath, 'utf8'), preExistingUserShadow)

    // 2. --auto applies shadow entries + desktop shortcuts idempotently.
    const autoResult = integrateQaxbrowserLauncher({ ...baseOpts, auto: true, env: { HOME: homeDir } })
    assert.equal(autoResult.skipped, false)
    assert.equal(autoResult.managedShadowFiles.length, 2)
    assert.equal(autoResult.updatedDesktopShortcuts.length, 2)
    assert.equal(autoResult.ukuiPanelWarnings.length, 1)
    assert.equal(autoResult.ukuiPanelWarnings[0].desktopPath, '/usr/share/applications/qaxbrowser-safe-stable.desktop')

    // System files are NEVER touched!
    assert.equal(readFileSync(join(systemAppsDir, 'qaxbrowser-safe-stable.desktop'), 'utf8'), SAMPLE_SYSTEM_DESKTOP)
    assert.equal(readFileSync(symlinkTarget, 'utf8'), `[Desktop Entry]\nName=QaxBrowser\nName[zh_CN]=奇安信浏览器\nExec=/usr/bin/qaxbrowser %u\n`)

    // Pre-existing user shadow kept custom fields & mode while rewriting Exec.
    const updatedUserShadow = readFileSync(userShadowPath, 'utf8')
    assert.ok(updatedUserShadow.includes(MANAGED_MARKER))
    assert.match(updatedUserShadow, /^Name\[zh_CN\]=我的奇安信$/m)
    assert.match(updatedUserShadow, /^Exec=\/usr\/bin\/qaxbrowser-dsh-debug --lang=zh-CN %U$/m)
    assert.equal(statSync(userShadowPath).mode & 0o777, 0o640)

    // New shadow created for QaxBrowser.desktop, excluded qaxbrowser-dsh-debug.desktop & qax-tianqing.desktop.
    const newShadowPath = join(userAppsDir, 'QaxBrowser.desktop')
    assert.equal(existsSync(newShadowPath), true)
    assert.match(readFileSync(newShadowPath, 'utf8'), /^Exec=\/usr\/bin\/qaxbrowser-dsh-debug %u$/m)
    assert.equal(existsSync(join(userAppsDir, 'qaxbrowser-dsh-debug.desktop')), false)
    assert.equal(existsSync(join(userAppsDir, 'qax-tianqing.desktop')), false)

    // Desktop shortcut kept 0755 permissions and shebang, symlink shortcut replaced with regular managed file.
    const updatedDesktop = readFileSync(desktopShortcutPath, 'utf8')
    assert.ok(updatedDesktop.startsWith(`#!/usr/bin/env xdg-open\n${MANAGED_MARKER}\n`))
    assert.match(updatedDesktop, /^Exec=\/usr\/bin\/qaxbrowser-dsh-debug %U$/m)
    assert.equal(statSync(desktopShortcutPath).mode & 0o777, 0o755)
    assert.equal(lstatSync(symlinkShortcutPath).isSymbolicLink(), false)
    assert.match(readFileSync(symlinkShortcutPath, 'utf8'), /^Exec=\/usr\/bin\/qaxbrowser-dsh-debug %u$/m)

    // Running --auto a second time is idempotent and preserves original backups.
    const secondAuto = integrateQaxbrowserLauncher({ ...baseOpts, auto: true, env: { HOME: homeDir } })
    assert.equal(secondAuto.skipped, false)
    assert.equal(readFileSync(userShadowPath, 'utf8'), updatedUserShadow)
    assert.equal(readFileSync(desktopShortcutPath, 'utf8'), updatedDesktop)

    // Status inspection reports all managed files + UKUI warning without touching panel.conf.
    const statusBeforeRestore = inspectQaxbrowserIntegration({ ...baseOpts, env: { HOME: homeDir } })
    assert.equal(statusBeforeRestore.integrated, true)
    assert.equal(statusBeforeRestore.disabled, false)
    assert.equal(statusBeforeRestore.managedShadowFiles.length, 2)
    assert.equal(statusBeforeRestore.updatedDesktopShortcuts.length, 2)
    assert.equal(statusBeforeRestore.ukuiPanelWarnings.length, 1)
    assert.equal(readFileSync(ukuiPanelPath, 'utf8'), originalUkuiPanel)

    // 3. --restore restores pre-existing user shadow, Desktop shortcut, symlink shortcut, removes created shadow, and writes .disabled.
    const restoreResult = restoreQaxbrowserLauncher({ ...baseOpts, env: { HOME: homeDir } })
    assert.equal(restoreResult.restored, true)
    assert.equal(existsSync(join(backupDir, '.disabled')), true)
    assert.equal(readFileSync(userShadowPath, 'utf8'), preExistingUserShadow)
    assert.equal(statSync(userShadowPath).mode & 0o777, 0o640)
    assert.equal(existsSync(newShadowPath), false)
    assert.equal(readFileSync(desktopShortcutPath, 'utf8'), originalDesktopShortcut)
    assert.equal(statSync(desktopShortcutPath).mode & 0o777, 0o755)
    assert.equal(lstatSync(symlinkShortcutPath).isSymbolicLink(), true)
    assert.equal(readlinkSync(symlinkShortcutPath), symlinkTarget)
    assert.equal(readFileSync(ukuiPanelPath, 'utf8'), originalUkuiPanel)

    // 4. Subsequent --auto respects .disabled sentinel!
    const skippedAfterRestore = integrateQaxbrowserLauncher({ ...baseOpts, auto: true, env: { HOME: homeDir } })
    assert.equal(skippedAfterRestore.skipped, true)
    assert.equal(skippedAfterRestore.reason, 'disabled-by-user')
    assert.equal(existsSync(newShadowPath), false)
    assert.equal(readFileSync(desktopShortcutPath, 'utf8'), originalDesktopShortcut)

    // 5. Explicit --enable removes .disabled and re-applies integration cleanly.
    const reenabled = integrateQaxbrowserLauncher({ ...baseOpts, auto: false, env: { HOME: homeDir } })
    assert.equal(reenabled.skipped, false)
    assert.equal(existsSync(join(backupDir, '.disabled')), false)
    assert.equal(existsSync(newShadowPath), true)
    assert.equal(readFileSync(ukuiPanelPath, 'utf8'), originalUkuiPanel)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('launch-qaxbrowser-debug.sh passes through to $BROWSER (even with empty args) when CDP is already ready', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qax-cdp-ready-'))
  const cdp = await startMockCdpServer()
  try {
    const logFile = join(root, 'argv.log')
    const fakeBrowser = makeFakeBrowserRecorder(root, 'qaxbrowser-safe-stable', logFile)
    const env = {
      ...process.env,
      HOME: join(root, 'home'),
      DSH_QAX_BIN: fakeBrowser,
      DSH_QAX_CDP_PORT: String(cdp.port),
      // Verify intranet HTTP proxy env vars never hijack loopback 127.0.0.1 CDP probes.
      http_proxy: 'http://127.0.0.1:1',
      HTTP_PROXY: 'http://127.0.0.1:1',
    }
    mkdirSync(env.HOME, { recursive: true })

    // Empty args: MUST NOT silently exit 0; must exec $BROWSER so Chromium focuses existing window.
    const emptyRes = await runCommandAsync('bash', [LAUNCH_SCRIPT], { env })
    assert.equal(emptyRes.status, 0, `Empty-args passthrough failed: ${emptyRes.stderr}`)
    const emptyArgsLines = readFileSync(logFile, 'utf8').trim().split('\n')
    assert.deepEqual(emptyArgsLines, ['INVOKED'])

    // With URL arg: passes URL directly without duplicate CDP or isolated flags.
    const urlRes = await runCommandAsync('bash', [LAUNCH_SCRIPT, 'https://oa.intranet.local/inbox'], { env })
    assert.equal(urlRes.status, 0, `URL passthrough failed: ${urlRes.stderr}`)
    const urlArgsLines = readFileSync(logFile, 'utf8').trim().split('\n')
    assert.deepEqual(urlArgsLines, ['https://oa.intranet.local/inbox', 'INVOKED'])
  } finally {
    await cdp.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('launch-qaxbrowser-debug.sh never silently launches isolated profile when non-CDP QiAnXin (including qaxbrowser) is running', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qax-running-nocdp-'))
  const unusedPort = await getUnusedPort()
  let runningBrowser = null
  try {
    const signalLog = join(root, 'signals.log')
    const invokeLog = join(root, 'argv.log')
    // Name the running binary plain `qaxbrowser` (no `-safe`) to verify Bug 1 fix.
    const runningBin = makeFakeRunningBrowser(root, 'qaxbrowser', { signalLog })
    runningBrowser = await spawnReadyProcess(runningBin, ['--existing-session'])

    const fakeRecorder = makeFakeBrowserRecorder(root, 'qaxbrowser-safe-stable', invokeLog)
    const env = {
      ...process.env,
      HOME: join(root, 'home'),
      DSH_QAX_BIN: fakeRecorder,
      DSH_QAX_CDP_PORT: String(unusedPort),
    }
    mkdirSync(env.HOME, { recursive: true })

    const res = await runCommandAsync('bash', [LAUNCH_SCRIPT, 'https://oa.intranet.local/doc'], { env })
    assert.equal(res.status, 0, `Unexpected exit status: ${res.stderr}`)
    assert.match(res.stderr, /未开启本机 CDP|没有开启|127\.0\.0\.1/)

    const invoked = readFileSync(invokeLog, 'utf8').trim().split('\n')
    assert.deepEqual(invoked, ['https://oa.intranet.local/doc', 'INVOKED'])
    assert.ok(!invoked.some(arg => arg.includes('--user-data-dir')), 'must never silently enable --user-data-dir')
    assert.ok(!invoked.some(arg => arg.includes('qaxbrowser-dsh-cdp')), 'must never spawn isolated profile')
    assert.ok(!invoked.some(arg => arg.includes('--remote-allow-origins')), 'must never pass --remote-allow-origins')
  } finally {
    forceKillQuietly(runningBrowser)
    rmSync(root, { recursive: true, force: true })
  }
})

test('launch-qaxbrowser-debug.sh launches REAL default profile with loopback CDP and excludes helper/renderer processes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qax-fresh-default-'))
  const unusedPort = await getUnusedPort()
  let fakeRenderer = null
  let fakeMcp = null
  try {
    // Spawn processes that MUST be ignored by running-browser detection:
    // 1) A Chromium child process with `--type=renderer`
    // 2) A helper script named `dsh-qaxbrowser-mcp`
    const rendererBin = makeFakeRunningBrowser(root, 'qaxbrowser-safe-stable', { signalLog: join(root, 'r.log') })
    fakeRenderer = await spawnReadyProcess(rendererBin, ['--type=renderer'])
    const mcpHelperBin = makeFakeRunningBrowser(root, 'dsh-qaxbrowser-mcp', { signalLog: join(root, 'm.log') })
    fakeMcp = await spawnReadyProcess(mcpHelperBin, [])

    const invokeLog = join(root, 'argv.log')
    const fakeBrowser = makeFakeBrowserRecorder(root, 'mock-qax-launcher-target', invokeLog)
    const env = {
      ...process.env,
      HOME: join(root, 'home'),
      DSH_QAX_BIN: fakeBrowser,
      DSH_QAX_CDP_PORT: String(unusedPort),
    }
    mkdirSync(env.HOME, { recursive: true })

    const res = await runCommandAsync('bash', [LAUNCH_SCRIPT, 'https://oa.intranet.local'], { env })
    assert.equal(res.status, 0, `Fresh launch failed: ${res.stderr}`)

    const invoked = readFileSync(invokeLog, 'utf8').trim().split('\n')
    assert.deepEqual(invoked, [
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${unusedPort}`,
      'https://oa.intranet.local',
      'INVOKED',
    ])
    assert.ok(!invoked.some(arg => arg.includes('--user-data-dir')), 'fresh default launch must use REAL default profile')
    assert.ok(!invoked.some(arg => arg.includes('--remote-allow-origins')), 'must NEVER pass --remote-allow-origins')
  } finally {
    forceKillQuietly(fakeRenderer)
    forceKillQuietly(fakeMcp)
    rmSync(root, { recursive: true, force: true })
  }
})

test('launch-qaxbrowser-debug.sh --isolated explicitly launches isolated profile without touching running browser', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qax-isolated-'))
  const unusedPort = await getUnusedPort()
  let runningBrowser = null
  try {
    const runningBin = makeFakeRunningBrowser(root, 'qaxbrowser-safe-stable', { signalLog: join(root, 'sig.log') })
    runningBrowser = await spawnReadyProcess(runningBin, [])

    const invokeLog = join(root, 'argv.log')
    const fakeBrowser = makeFakeBrowserRecorder(root, 'mock-qax-bin', invokeLog)
    const homeDir = join(root, 'home')
    mkdirSync(homeDir, { recursive: true })
    const env = {
      ...process.env,
      HOME: homeDir,
      DSH_QAX_BIN: fakeBrowser,
      DSH_QAX_CDP_PORT: String(unusedPort),
    }

    const res = await runCommandAsync('bash', [LAUNCH_SCRIPT, '--isolated', 'https://oa.intranet.local'], { env })
    assert.equal(res.status, 0, `Isolated launch failed: ${res.stderr}`)

    const invoked = readFileSync(invokeLog, 'utf8').trim().split('\n')
    const expectedProfile = join(homeDir, '.config', 'qaxbrowser-dsh-cdp')
    assert.deepEqual(invoked, [
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${unusedPort}`,
      `--user-data-dir=${expectedProfile}`,
      'https://oa.intranet.local',
      'INVOKED',
    ])
    assert.ok(!invoked.some(arg => arg.includes('--remote-allow-origins')))
    // Running browser must still be alive!
    assert.doesNotThrow(() => process.kill(runningBrowser.pid, 0))
  } finally {
    forceKillQuietly(runningBrowser)
    rmSync(root, { recursive: true, force: true })
  }
})

test('launch-qaxbrowser-debug.sh --restart-with-cdp gracefully sends SIGTERM and relaunches with --restore-last-session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qax-restart-ok-'))
  const unusedPort = await getUnusedPort()
  let runningBrowser = null
  try {
    const signalLog = join(root, 'signals.log')
    const runningBin = makeFakeRunningBrowser(root, 'qaxbrowser-safe-stable', { ignoreTerm: false, signalLog })
    runningBrowser = await spawnReadyProcess(runningBin, ['--normal-window'])

    const invokeLog = join(root, 'argv.log')
    const fakeBrowser = makeFakeBrowserRecorder(root, 'mock-qax-relaunch', invokeLog)
    const homeDir = join(root, 'home')
    mkdirSync(homeDir, { recursive: true })
    const env = {
      ...process.env,
      HOME: homeDir,
      DSH_QAX_BIN: fakeBrowser,
      DSH_QAX_CDP_PORT: String(unusedPort),
      DSH_QAX_RESTART_TIMEOUT_SEC: '5',
    }

    const res = await runCommandAsync('bash', [LAUNCH_SCRIPT, '--restart-with-cdp', 'https://oa.intranet.local/resume'], { env })
    assert.equal(res.status, 0, `Graceful restart failed: ${res.stderr}`)
    assert.match(readFileSync(signalLog, 'utf8'), /SIGTERM_EXITED/)

    const invoked = readFileSync(invokeLog, 'utf8').trim().split('\n')
    assert.deepEqual(invoked, [
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${unusedPort}`,
      '--restore-last-session',
      'https://oa.intranet.local/resume',
      'INVOKED',
    ])
    assert.ok(!invoked.some(arg => arg.includes('--user-data-dir')))
    assert.ok(!invoked.some(arg => arg.includes('--remote-allow-origins')))
  } finally {
    forceKillQuietly(runningBrowser)
    rmSync(root, { recursive: true, force: true })
  }
})

test('launch-qaxbrowser-debug.sh --restart-with-cdp aborts cleanly without SIGKILL when browser blocks exit (e.g. beforeunload)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qax-restart-abort-'))
  const unusedPort = await getUnusedPort()
  let stubbornBrowser = null
  try {
    const signalLog = join(root, 'signals.log')
    const stubbornBin = makeFakeRunningBrowser(root, 'qaxbrowser-safe', { ignoreTerm: true, signalLog })
    stubbornBrowser = await spawnReadyProcess(stubbornBin, [])

    const invokeLog = join(root, 'argv.log')
    const fakeBrowser = makeFakeBrowserRecorder(root, 'mock-qax-relaunch', invokeLog)
    const homeDir = join(root, 'home')
    mkdirSync(homeDir, { recursive: true })
    const env = {
      ...process.env,
      HOME: homeDir,
      DSH_QAX_BIN: fakeBrowser,
      DSH_QAX_CDP_PORT: String(unusedPort),
      DSH_QAX_RESTART_TIMEOUT_SEC: '1',
    }

    const res = await runCommandAsync('bash', [LAUNCH_SCRIPT, '--restart-with-cdp'], { env })
    assert.notEqual(res.status, 0, 'Must abort with non-zero status when browser does not exit cleanly')
    assert.match(res.stderr, /未完全退出|未强制结束/)
    assert.match(readFileSync(signalLog, 'utf8'), /SIGTERM_IGNORED/)
    assert.equal(existsSync(invokeLog), false, 'Must not launch a second browser after aborting restart')

    // Process MUST STILL BE ALIVE — proving SIGKILL was NEVER sent!
    await delay(100)
    assert.doesNotThrow(() => process.kill(stubbornBrowser.pid, 0), 'Must NEVER send SIGKILL to stubborn browser')
  } finally {
    forceKillQuietly(stubbornBrowser)
    rmSync(root, { recursive: true, force: true })
  }
})

test('launch-qaxbrowser-debug.sh delegates --integration-status, --enable-default, --restore-default to integrate-qaxbrowser-launcher.mjs', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qax-delegate-'))
  try {
    const homeDir = join(root, 'home')
    const xdgDataHome = join(homeDir, '.local', 'share')
    const xdgConfigHome = join(homeDir, '.config')
    mkdirSync(join(xdgConfigHome, 'ukui'), { recursive: true })
    writeFileSync(
      join(xdgConfigHome, 'ukui', 'panel.conf'),
      'apps\\1\\desktop=/usr/share/applications/qaxbrowser-safe-stable.desktop\n',
    )
    const env = {
      ...process.env,
      HOME: homeDir,
      XDG_DATA_HOME: xdgDataHome,
      XDG_CONFIG_HOME: xdgConfigHome,
      DSH_QAX_NODE: process.execPath,
    }

    const statusJson = execFileSync('bash', [LAUNCH_SCRIPT, '--integration-status'], { env, encoding: 'utf8' })
    const status = JSON.parse(statusJson)
    assert.equal(status.disabled, false)
    assert.equal(status.ukuiPanelWarnings.length, 1)

    execFileSync('bash', [LAUNCH_SCRIPT, '--restore-default'], { env, encoding: 'utf8' })
    const disabledStatus = JSON.parse(execFileSync('bash', [LAUNCH_SCRIPT, '--integration-status'], { env, encoding: 'utf8' }))
    assert.equal(disabledStatus.disabled, true)

    execFileSync('bash', [LAUNCH_SCRIPT, '--enable-default'], { env, encoding: 'utf8' })
    const enabledStatus = JSON.parse(execFileSync('bash', [LAUNCH_SCRIPT, '--integration-status'], { env, encoding: 'utf8' }))
    assert.equal(enabledStatus.disabled, false)

    // Direct CLI check on integrate-qaxbrowser-launcher.mjs --auto stays silent on stdout.
    const autoStdout = execFileSync(process.execPath, [INTEGRATE_SCRIPT, '--auto'], { env, encoding: 'utf8' })
    assert.equal(autoStdout, '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('kylin-launcher.sh invokes integrate-qaxbrowser-launcher.mjs --auto silently and respects DSH_QAX_INTEGRATE_LAUNCHER=0', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-kylin-launcher-hook-'))
  try {
    mkdirSync(join(root, 'resources/config'), { recursive: true })
    mkdirSync(join(root, 'resources/qaxbrowser-mcp'), { recursive: true })
    mkdirSync(join(root, 'resources/runtime/primary-runtime/dependencies/node/bin'), { recursive: true })
    writeFileSync(
      join(root, 'resources/config/proxy-root-ca.crt'),
      '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
    )
    const hookLog = join(root, 'hook.log')
    // Stub bundled node that logs script invocations.
    writeFileSync(
      join(root, 'resources/runtime/primary-runtime/dependencies/node/bin/node'),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(hookLog)}
printf 'NOISY_STDOUT_MUST_BE_SUPPRESSED\\n'
`,
      { mode: 0o755 },
    )
    writeFileSync(join(root, 'resources/qaxbrowser-mcp/integrate-qaxbrowser-launcher.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 })
    writeFileSync(
      join(root, 'deepseek-harness-kylin.bin'),
      '#!/usr/bin/env bash\nprintf "BIN_OK:%s\\n" "$*"\n',
      { mode: 0o755 },
    )
    const launcher = join(root, 'deepseek-harness-kylin')
    writeFileSync(launcher, readFileSync(KYLIN_LAUNCHER), { mode: 0o755 })

    // Enabled by default: calls integrate-qaxbrowser-launcher.mjs --auto without polluting stdout.
    const outEnabled = execFileSync('bash', [launcher, '--hello'], {
      env: { ...process.env, DISPLAY: '', DSH_ENABLE_GPU: '1', DSH_KYLIN_SKIP_QAX_SEED: '1', NODE_EXTRA_CA_CERTS: '' },
      encoding: 'utf8',
    })
    assert.equal(outEnabled, 'BIN_OK:--hello\n')
    assert.match(readFileSync(hookLog, 'utf8'), /integrate-qaxbrowser-launcher\.mjs --auto --wrapper/)

    // Opt-out via DSH_QAX_INTEGRATE_LAUNCHER=0 skips hook completely.
    rmSync(hookLog, { force: true })
    const outDisabled = execFileSync('bash', [launcher, '--hello'], {
      env: {
        ...process.env,
        DISPLAY: '',
        DSH_ENABLE_GPU: '1',
        DSH_KYLIN_SKIP_QAX_SEED: '1',
        DSH_QAX_INTEGRATE_LAUNCHER: '0',
        NODE_EXTRA_CA_CERTS: '',
      },
      encoding: 'utf8',
    })
    assert.equal(outDisabled, 'BIN_OK:--hello\n')
    assert.equal(existsSync(hookLog), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('launch-qaxbrowser-debug.sh guards SingletonLock against PID reuse, ignores non-exec argv matches, and excludes custom DSH_QAX_USER_DATA_DIR', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qax-singleton-'))
  const unusedPort = await getUnusedPort()
  let unrelatedProc = null
  let editorLikeProc = null
  let customIsoProc = null
  let realQaxProc = null
  try {
    const homeDir = join(root, 'home')
    const profileDir = join(homeDir, '.config', 'qaxbrowser-safe-stable')
    const customIsolatedDir = join(homeDir, '.config', 'qax-custom-isolated')
    mkdirSync(profileDir, { recursive: true })
    mkdirSync(customIsolatedDir, { recursive: true })

    // 1. Stale SingletonLock pointing to a dead PID -> ignored.
    const lockPath = join(profileDir, 'SingletonLock')
    symlinkSync('kylin-arm64-host-999999', lockPath)

    // 2. PID-reuse guard: live SingletonLock pointing to an UNRELATED process -> MUST be ignored and NEVER sent SIGTERM!
    const unrelatedSigLog = join(root, 'unrelated-sig.log')
    const unrelatedBin = makeFakeRunningBrowser(root, 'unrelated-ukui-panel', { signalLog: unrelatedSigLog })
    unrelatedProc = await spawnReadyProcess(unrelatedBin, [])
    rmSync(lockPath, { force: true })
    symlinkSync(`kylin-arm64-host-${unrelatedProc.pid}`, lockPath)

    // 3. Non-exec argument false-positive guard: process whose arg1 is `/usr/bin/qaxbrowser` (like `vim /usr/bin/qaxbrowser`).
    const editorSigLog = join(root, 'editor-sig.log')
    const editorBin = makeFakeRunningBrowser(root, 'unrelated-editor', { signalLog: editorSigLog })
    editorLikeProc = await spawnReadyProcess(editorBin, ['/usr/bin/qaxbrowser', '/usr/bin/qaxbrowser-safe-stable'])

    // 4. Custom DSH_QAX_USER_DATA_DIR process + its SingletonLock must be excluded from default-profile detection.
    const customIsoSigLog = join(root, 'custom-iso-sig.log')
    const customIsoBin = makeFakeRunningBrowser(root, 'qaxbrowser-safe-stable', { signalLog: customIsoSigLog })
    customIsoProc = await spawnReadyProcess(customIsoBin, [`--user-data-dir=${customIsolatedDir}`])
    symlinkSync(`kylin-arm64-host-${customIsoProc.pid}`, join(customIsolatedDir, 'SingletonLock'))

    const invokeLog = join(root, 'argv.log')
    const fakeBrowser = makeFakeBrowserRecorder(root, 'mock-browser-bin', invokeLog)
    const env = {
      ...process.env,
      HOME: homeDir,
      DSH_QAX_BIN: fakeBrowser,
      DSH_QAX_CDP_PORT: String(unusedPort),
      DSH_QAX_USER_DATA_DIR: customIsolatedDir,
    }

    // Fresh launch must NOT treat unrelatedProc, editorLikeProc, or customIsoProc as a running default QiAnXin Browser.
    const freshRes = await runCommandAsync('bash', [LAUNCH_SCRIPT], { env })
    assert.equal(freshRes.status, 0, freshRes.stderr)
    assert.deepEqual(readFileSync(invokeLog, 'utf8').trim().split('\n'), [
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${unusedPort}`,
      'INVOKED',
    ])

    // Even under --restart-with-cdp, none of unrelatedProc / editorLikeProc / customIsoProc may receive SIGTERM!
    const restartRes = await runCommandAsync('bash', [LAUNCH_SCRIPT, '--restart-with-cdp'], { env })
    assert.equal(restartRes.status, 0, restartRes.stderr)
    assert.doesNotThrow(() => process.kill(unrelatedProc.pid, 0))
    assert.doesNotThrow(() => process.kill(editorLikeProc.pid, 0))
    assert.doesNotThrow(() => process.kill(customIsoProc.pid, 0))
    assert.equal(existsSync(unrelatedSigLog), false)
    assert.equal(existsSync(editorSigLog), false)
    assert.equal(existsSync(customIsoSigLog), false)

    // 5. Positive case: live SingletonLock pointing to a genuine QiAnXin browser binary IS detected.
    rmSync(lockPath, { force: true })
    const realQaxBin = makeFakeRunningBrowser(root, 'qaxbrowser', { signalLog: join(root, 'real-sig.log') })
    realQaxProc = await spawnReadyProcess(realQaxBin, [])
    symlinkSync(`kylin-arm64-host-${realQaxProc.pid}`, lockPath)

    const runningRes = await runCommandAsync('bash', [LAUNCH_SCRIPT, 'https://oa.intranet.local'], { env })
    assert.equal(runningRes.status, 0, runningRes.stderr)
    assert.deepEqual(readFileSync(invokeLog, 'utf8').trim().split('\n'), [
      'https://oa.intranet.local',
      'INVOKED',
    ])
  } finally {
    forceKillQuietly(unrelatedProc)
    forceKillQuietly(editorLikeProc)
    forceKillQuietly(customIsoProc)
    forceKillQuietly(realQaxProc)
    rmSync(root, { recursive: true, force: true })
  }
})

test('Node 24 loopback CDP probe and dsh-qaxbrowser-mcp.sh stay immune to NODE_USE_ENV_PROXY=1 + HTTP_PROXY', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qax-proxy-safe-'))
  const cdp = await startMockCdpServer()
  try {
    // 1. Test launch-qaxbrowser-debug.sh Node fallback probe (no curl on PATH) under NODE_USE_ENV_PROXY=1 + dead HTTP_PROXY.
    const noCurlBin = join(root, 'bin')
    mkdirSync(noCurlBin, { recursive: true })
    for (const tool of ['bash', 'dirname', 'readlink', 'ps', 'sort', 'id', 'tr', 'mkdir']) {
      for (const candidate of [`/bin/${tool}`, `/usr/bin/${tool}`]) {
        if (existsSync(candidate)) {
          symlinkSync(candidate, join(noCurlBin, tool))
          break
        }
      }
    }
    const logFile = join(root, 'argv.log')
    const fakeBrowser = makeFakeBrowserRecorder(root, 'qaxbrowser-safe-stable', logFile)
    const homeDir = join(root, 'home')
    mkdirSync(homeDir, { recursive: true })

    const res = await runCommandAsync('/bin/bash', [LAUNCH_SCRIPT], {
      env: {
        PATH: noCurlBin,
        HOME: homeDir,
        DSH_QAX_BIN: fakeBrowser,
        DSH_QAX_CDP_PORT: String(cdp.port),
        DSH_QAX_NODE: process.execPath,
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: 'http://127.0.0.1:1',
        http_proxy: 'http://127.0.0.1:1',
        NO_PROXY: '',
        no_proxy: '',
      },
    })
    assert.equal(res.status, 0, `Node fallback CDP probe failed under NODE_USE_ENV_PROXY=1: ${res.stderr}`)
    assert.deepEqual(readFileSync(logFile, 'utf8').trim().split('\n'), ['INVOKED'])

    // 2. Test dsh-qaxbrowser-mcp.sh exports NODE_USE_ENV_PROXY=0 by default (preserving HTTP_PROXY),
    //    and leaves NODE_USE_ENV_PROXY untouched when DSH_QAX_ALLOW_REMOTE_CDP=1.
    const mockApp = join(root, 'app')
    const mockMcpDir = join(mockApp, 'resources/qaxbrowser-mcp')
    const mockNodeDir = join(mockApp, 'resources/runtime/primary-runtime/dependencies/node/bin')
    mkdirSync(mockMcpDir, { recursive: true })
    mkdirSync(mockNodeDir, { recursive: true })
    writeFileSync(join(mockMcpDir, 'dsh-qaxbrowser-mcp.sh'), readFileSync(MCP_LAUNCHER_SCRIPT), { mode: 0o755 })
    writeFileSync(join(mockMcpDir, 'qaxbrowser-mcp.mjs'), '// stub\n')
    writeFileSync(
      join(mockNodeDir, 'node'),
      '#!/usr/bin/env bash\nprintf "NODE_USE_ENV_PROXY=%s\\nHTTP_PROXY=%s\\n" "${NODE_USE_ENV_PROXY:-}" "${HTTP_PROXY:-}"\n',
      { mode: 0o755 },
    )
    const defaultOut = execFileSync('bash', [join(mockMcpDir, 'dsh-qaxbrowser-mcp.sh')], {
      env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://proxy.corp:8080', DSH_QAX_ALLOW_REMOTE_CDP: '0' },
      encoding: 'utf8',
    })
    assert.equal(defaultOut, 'NODE_USE_ENV_PROXY=0\nHTTP_PROXY=http://proxy.corp:8080\n')

    const remoteOut = execFileSync('bash', [join(mockMcpDir, 'dsh-qaxbrowser-mcp.sh')], {
      env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://proxy.corp:8080', DSH_QAX_ALLOW_REMOTE_CDP: '1' },
      encoding: 'utf8',
    })
    assert.equal(remoteOut, 'NODE_USE_ENV_PROXY=1\nHTTP_PROXY=http://proxy.corp:8080\n')
  } finally {
    await cdp.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('integrate-qaxbrowser-launcher skips XDG_DESKTOP_DIR="$HOME/" and zero-pads restore-map.tsv modes', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qax-low-fixes-'))
  try {
    const homeDir = join(root, 'home')
    const systemAppsDir = join(root, 'usr-share-applications')
    const xdgDataHome = join(homeDir, '.local', 'share')
    const xdgConfigHome = join(homeDir, '.config')
    const userAppsDir = join(xdgDataHome, 'applications')
    const backupDir = join(xdgDataHome, 'dsh-qaxbrowser-backup')
    mkdirSync(systemAppsDir, { recursive: true })
    mkdirSync(userAppsDir, { recursive: true })
    mkdirSync(xdgConfigHome, { recursive: true })

    // Per xdg-user-dirs spec, XDG_DESKTOP_DIR="$HOME/" means disabled; must NOT rewrite files directly inside $HOME.
    writeFileSync(join(xdgConfigHome, 'user-dirs.dirs'), 'XDG_DESKTOP_DIR="$HOME/"\n')
    const homeStrayDesktop = join(homeDir, 'qaxbrowser-safe-stable.desktop')
    const strayContent = '[Desktop Entry]\nName=Stray\nExec=/usr/bin/qaxbrowser-safe-stable %U\n'
    writeFileSync(homeStrayDesktop, strayContent)

    // System entry + pre-existing user shadow with octal mode 0060 (2 digits unpadded) to verify 3-digit zero-padding.
    writeFileSync(join(systemAppsDir, 'qaxbrowser-safe-stable.desktop'), SAMPLE_SYSTEM_DESKTOP)
    const userShadow = join(userAppsDir, 'qaxbrowser-safe-stable.desktop')
    writeFileSync(userShadow, SAMPLE_SYSTEM_DESKTOP)
    chmodSync(userShadow, 0o600)

    const res = integrateQaxbrowserLauncher({
      homeDir,
      xdgDataHome,
      xdgConfigHome,
      systemAppsDir,
      userAppsDir,
      backupDir,
      auto: false,
      env: { HOME: homeDir },
    })
    assert.equal(res.updatedDesktopShortcuts.length, 0)
    assert.equal(readFileSync(homeStrayDesktop, 'utf8'), strayContent)

    const restoreMap = readFileSync(join(backupDir, 'restore-map.tsv'), 'utf8').trim()
    const fields = restoreMap.split('\t')
    assert.match(fields[3], /^[0-7]{3}$/)
    assert.equal(fields[3], '600')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('deb-postrm.sh restore_user_qax_shortcuts restores valid shortcuts and rejects traversal, out-of-backup reads, dir symlinks, and setuid modes', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qax-postrm-sec-'))
  try {
    const homeDir = join(root, 'home')
    const outsideDir = join(root, 'outside')
    const userAppsDir = join(homeDir, '.local', 'share', 'applications')
    const backupDir = join(homeDir, '.local', 'share', 'dsh-qaxbrowser-backup')
    const desktopDir = join(homeDir, 'Desktop')
    mkdirSync(userAppsDir, { recursive: true })
    mkdirSync(join(backupDir, 'desktop'), { recursive: true })
    mkdirSync(desktopDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    // 1. Legitimate backed-up Desktop shortcut (restored via final line WITHOUT trailing newline).
    const validDesktop = join(desktopDir, 'qaxbrowser-safe-stable.desktop')
    const validBackup = join(backupDir, 'desktop', 'valid-qax.desktop')
    writeFileSync(validDesktop, `${MANAGED_MARKER}\n[Desktop Entry]\nExec=/usr/bin/qaxbrowser-dsh-debug %U\n`, { mode: 0o644 })
    writeFileSync(validBackup, '[Desktop Entry]\nExec=/usr/bin/qaxbrowser-safe-stable %U\n')

    // 2. Legitimate created shadow copy (existed_before=0 -> removed).
    const createdShadow = join(userAppsDir, 'QaxBrowser.desktop')
    writeFileSync(createdShadow, `${MANAGED_MARKER}\n[Desktop Entry]\nExec=/usr/bin/qaxbrowser-dsh-debug %u\n`)

    // 3. ATTACK: out-of-backup backup_or_link (simulating /etc/shadow read + delete).
    const secretFile = join(outsideDir, 'etc-shadow-sim')
    writeFileSync(secretFile, 'SECRET_ROOT_CONTENT\n')
    const exfilTarget = join(desktopDir, 'exfil.desktop')
    const exfilOrig = `${MANAGED_MARKER}\n[Desktop Entry]\nExec=/usr/bin/qaxbrowser-dsh-debug\n`
    writeFileSync(exfilTarget, exfilOrig)

    // 4. ATTACK: `..` path traversal in target_path & backup_or_link.
    const outsideVictim = join(outsideDir, 'victim.desktop')
    const victimOrig = `${MANAGED_MARKER}\n[Desktop Entry]\nExec=/usr/bin/qaxbrowser-dsh-debug\n`
    writeFileSync(outsideVictim, victimOrig)
    const dotdotTarget = join(homeDir, 'Desktop', '..', '..', 'outside', 'victim.desktop')
    const dotdotBackup = join(backupDir, '..', '..', '..', 'outside', 'etc-shadow-sim')

    // 5. ATTACK: intermediate directory symlink escaping $HOME.
    const symlinkDir = join(homeDir, 'escaped-dir')
    symlinkSync(outsideDir, symlinkDir)
    const viaSymlinkTarget = join(symlinkDir, 'victim.desktop')

    // 6. ATTACK: setuid mode_octal (4755) on otherwise valid backup row.
    const setuidTarget = join(desktopDir, 'setuid.desktop')
    const setuidBackup = join(backupDir, 'desktop', 'setuid-bak.desktop')
    const setuidOrig = `${MANAGED_MARKER}\n[Desktop Entry]\nExec=/usr/bin/qaxbrowser-dsh-debug\n`
    writeFileSync(setuidTarget, setuidOrig, { mode: 0o644 })
    chmodSync(setuidTarget, 0o644)
    writeFileSync(setuidBackup, '[Desktop Entry]\nExec=/usr/bin/qaxbrowser\n')

    // Write restore-map.tsv WITHOUT trailing newline on the last valid entry to test EOF handling too.
    const rows = [
      `shadow\t0\t0\t644\t${createdShadow}\t-`,
      `desktop\t1\t0\t644\t${exfilTarget}\t${secretFile}`,
      `desktop\t0\t0\t644\t${dotdotTarget}\t-`,
      `desktop\t1\t0\t644\t${exfilTarget}\t${dotdotBackup}`,
      `desktop\t0\t0\t644\t${viaSymlinkTarget}\t-`,
      `desktop\t1\t0\t4755\t${setuidTarget}\t${setuidBackup}`,
      `desktop\t1\t0\t755\t${validDesktop}\t${validBackup}`,
    ].join('\n')
    writeFileSync(join(backupDir, 'restore-map.tsv'), rows)

    execFileSync('bash', ['-c', 'source "$1"; restore_user_qax_shortcuts "$2"', '_', DEB_POSTRM, homeDir], {
      encoding: 'utf8',
    })

    // Valid entries restored cleanly!
    assert.equal(existsSync(createdShadow), false, 'created shadow file must be removed')
    assert.equal(readFileSync(validDesktop, 'utf8'), '[Desktop Entry]\nExec=/usr/bin/qaxbrowser-safe-stable %U\n')
    assert.equal(statSync(validDesktop).mode & 0o777, 0o755)
    assert.equal(existsSync(validBackup), false, 'consumed valid backup should be cleaned up')

    // Every single attack MUST be blocked!
    assert.equal(existsSync(secretFile), true, 'out-of-backup secret file must NEVER be deleted')
    assert.equal(readFileSync(secretFile, 'utf8'), 'SECRET_ROOT_CONTENT\n')
    assert.equal(readFileSync(exfilTarget, 'utf8'), exfilOrig, 'out-of-backup secret must NEVER be copied into target')
    assert.equal(existsSync(outsideVictim), true, 'outside file via .. or dir symlink must NEVER be deleted')
    assert.equal(readFileSync(outsideVictim, 'utf8'), victimOrig)
    assert.equal(statSync(setuidTarget).mode & 0o7777, 0o644, 'setuid 4755 mode_octal must NEVER be applied')
    assert.equal(readFileSync(setuidTarget, 'utf8'), setuidOrig, 'row with invalid setuid mode_octal must be rejected')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('deb maintainer scripts avoid electron-builder FpmTarget ${[a-zA-Z]+} macro collisions', () => {
  for (const scriptPath of [DEB_POSTINSTALL, DEB_POSTRM]) {
    const source = readFileSync(scriptPath, 'utf8')
    const matches = source.match(/\$\{[a-zA-Z]+\}/gu) ?? []
    assert.deepEqual(
      matches,
      [],
      `${scriptPath} contains bare \${var} expansions that app-builder-lib FpmTarget treats as macros: ${matches.join(', ')}`,
    )
  }
})
