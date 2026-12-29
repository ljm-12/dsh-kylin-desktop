import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyOfficialSource } from './verify-official-source.mjs'
import { validateProxyCaBundle } from './prepare-proxy-ca.mjs'
import { readSharpElectronArm64Config } from './patch-official-desktop.mjs'

const [source, root, tag] = process.argv.slice(2)
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const ca = join(root, 'config/proxy-root-ca.crt')
const certificates = validateProxyCaBundle(readFileSync(ca, 'utf8'))
const sharpElectronArm64 = readSharpElectronArm64Config()
const version = JSON.parse(readFileSync(join(source, 'package.json'))).version
const changes = execFileSync('git', ['-C', source, 'diff', '--binary', 'HEAD'])
const changedFiles = verifyOfficialSource(source)
let cleanupDiff
try { execFileSync('git', ['-C', source, 'diff', '--no-index', '--', '/dev/null', 'apps/desktop/src/kylin-process-tree.ts']) }
catch (error) { if (error.status !== 1) throw error; cleanupDiff = error.stdout }
writeFileSync(join(root, 'dist/UPSTREAM-PATCH.diff'), Buffer.concat([changes, cleanupDiff]))
const target = join(source, 'apps/desktop/.desktop-build/targets/linux-arm64')
const runtimePatches = JSON.parse(readFileSync(join(target, 'runtime-patches.json')))
copyFileSync(join(target, 'runtime-patches.diff'), join(root, 'dist/RUNTIME-PATCH.diff'))
writeFileSync(join(root, 'dist/BUILD-INFO.json'), JSON.stringify({
  sourceRepository: 'https://github.com/deepseek-ai/deepseek-harness',
  sourceRef: tag,
  sourceCommit: execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  repositoryVersion: version,
  debianRevision: process.env.DSH_BUILD_REVISION,
  packagingCommit: execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  desktop: 'official-apps-desktop',
  desktopAppearance: 'official-linux-frameless-caption-and-menus',
  productSource: 'official-linux-shell-with-kylin-arm64-build-and-worker-cleanup',
  modifiedOfficialFiles: changedFiles,
  desktopTransportSmoke: '40-compressed-rpc-replies-with-live-event-stream',
  desktopConnectionSmoke: 'materialized-and-final-asar-official-page-and-host-60s-unified-remote-mux',
  desktopLauncherSmoke: 'final-deb-official-linux-caption-drag-maximize-minimize-60s-remote-mux-taskbar-icon-status-notifier-tray-dismiss-restore-menu-quit',
  linuxTray: 'official-status-notifier-tray-with-kylin-worker-cleanup',
  qaxBrowserMcp: 'bundled-offline-cdp-1.3-chrome-102-mcp-stdio-server',
  officeEngine: 'official-native-libreoffice-kit-linux-arm64-glibc',
  sharpElectronArm64: {
    name: sharpElectronArm64.name,
    version: sharpElectronArm64.version,
    url: sharpElectronArm64.url,
    integrity: sharpElectronArm64.integrity,
    sharpElectronCommit: sharpElectronArm64.sharpElectronCommit,
  },
  electronVersion: createRequire(join(source, 'apps/desktop/package.json'))('electron/package.json').version,
  linuxProcessCleanup: 'graceful-host-shutdown-then-owned-descendants-term-kill-with-pid-reuse-check',
  linuxProcessCleanupSha256: hash(join(root, 'build/kylin-process-tree.ts')),
  websocketVersion: JSON.parse(readFileSync(join(target, 'dsh/node_modules/ws/package.json'))).version,
  websocketCompatibility: runtimePatches.some(entry => entry.path.endsWith('node_modules/ws/lib/sender.js'))
    ? 'kylin-empty-frame-patch' : 'upstream-empty-frame-fix',
  websocketCompatibilitySmoke: 'baseline-efault-first-ping-vs-30-fixed-ping-pong-cycles-and-data',
  platform: 'linux-arm64',
  launcherCompatibility: 'x11-when-display-present-gpu-disabled-by-default-explicit-sandbox-override',
  glibcMaximum: '2.28',
  proxyCaSha256: hash(ca),
  proxyCaCertificates: certificates.map(certificate => ({
    subject: certificate.subject,
    issuer: certificate.issuer,
    fingerprintSha256: certificate.fingerprint256,
    validTo: certificate.validTo,
  })),
  upstreamPatchSha256: hash(join(root, 'dist/UPSTREAM-PATCH.diff')),
  runtimePatchSha256: hash(join(root, 'dist/RUNTIME-PATCH.diff')),
  runtimePatches,
}, null, 2) + '\n')
