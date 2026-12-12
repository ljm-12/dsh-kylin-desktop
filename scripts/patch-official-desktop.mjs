import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { linuxTrayReplacements } from './linux-tray-adapter.mjs'
import { linuxWindowReplacements } from './linux-window-adapter.mjs'

// RC.5 supplies its own resolver before LibreOfficeKit checks for a native engine.
export const officeResolver = 'packages/document/office-kit/src/locate.ts'
export const officeProbe = 'lstatSync(join(directory, name), { throwIfNoEntry: false })'
export const officeChange = [officeProbe + ' !== undefined', officeProbe + ' != null']

export function patchOfficialDesktop(root) {
  function edit(file, changes) {
    const path = resolve(root, file)
    let source = readFileSync(path, 'utf8')
    for (const [before, after, count = 1] of changes) {
      if (source.split(after).length === count + 1) continue
      if (source.split(before).length !== count + 1) throw new Error(`Unsupported official source: ${file}: ${before}`)
      source = source.replaceAll(before, () => after)
    }
    writeFileSync(path, source)
    console.log(`Kylin platform adapter: ${file}`)
  }
  edit('apps/desktop/scripts/desktop-build-paths.mjs', [
    ["new Set(['mac-arm64', 'mac-x64', 'win-x64'])", "new Set(['mac-arm64', 'mac-x64', 'win-x64', 'linux-arm64'])"],
    ["'win-x64': { platform: 'win32', arch: 'x64' },",
      "'win-x64': { platform: 'win32', arch: 'x64' },\n    'linux-arm64': { platform: 'linux', arch: 'arm64' },"],
  ])
  edit('apps/desktop/scripts/desktop-build-paths.d.mts', [
    ["import type { DesktopAutoUpdateTarget }", "import type { DesktopAutoUpdateTarget as OfficialDesktopTarget }"],
    ["export interface DesktopTargetBuildPaths", "type DesktopAutoUpdateTarget = OfficialDesktopTarget | 'linux-arm64'\n\nexport interface DesktopTargetBuildPaths"],
    // Official publishing callers pass only signed targets and cannot consume Linux.
    ["export function desktopTargetPlatform(target: DesktopAutoUpdateTarget): {",
      "export function desktopTargetPlatform<T extends DesktopAutoUpdateTarget>(target: T): {"],
    ["readonly platform: 'darwin' | 'win32'", "readonly platform: T extends 'linux-arm64' ? 'linux' : 'darwin' | 'win32'"],
  ])
  edit('apps/desktop/scripts/prepare-runtime.ts', [
    ["platform === 'win32' ? 'electron.exe' : 'Electron.app/Contents/MacOS/Electron'", "platform === 'win32' ? 'electron.exe' : platform === 'linux' ? 'electron' : 'Electron.app/Contents/MacOS/Electron'"],
  ])
  edit('apps/desktop/scripts/prepare-cli.ts', [
    ["platform: 'darwin' | 'win32'", "platform: 'darwin' | 'win32' | 'linux'"],
    ["platform === 'darwin') chmodSync", "platform !== 'win32') chmodSync"],
  ])
  edit('apps/desktop/scripts/prepare-dsh.ts', [
    ["process.platform === 'win32' ? 'electron.exe' : 'Electron.app/Contents/MacOS/Electron'",
      "process.platform === 'win32' ? 'electron.exe' : process.platform === 'linux' ? 'electron' : 'Electron.app/Contents/MacOS/Electron'"],
  ])
  edit('apps/desktop/scripts/development-project.ts', [
    ["readonly target: DesktopAutoUpdateTarget", "readonly target: DesktopAutoUpdateTarget | 'linux-arm64'"],
  ])
  edit('apps/desktop/scripts/electron-builder-config.mjs', [
    ["const policy = packagesMacOS && unsigned ? undefined : resolveDesktopPolicyEnvironment(env)",
      "const policy = resolvedPlatform === 'linux' || (packagesMacOS && unsigned) ? undefined : resolveDesktopPolicyEnvironment(env)"],
    ["const update = unsigned ? undefined : resolveDesktopAutoUpdateConfig(env, resolvedPlatform, resolvedArch)",
      "const update = unsigned || resolvedPlatform === 'linux' ? undefined : resolveDesktopAutoUpdateConfig(env, resolvedPlatform, resolvedArch)"],
  ])
  // Official signed-release retention has no Linux feed. Our workflow uploads the deb.
  edit('apps/desktop/scripts/retain-desktop-ci.ts', [
    ["const target = resolveDesktopBuildTarget(env)",
      "const target = resolveDesktopBuildTarget(env)\n  if (target === 'linux-arm64') throw new Error('Linux packages use the Kylin artifact workflow')", 2],
  ])
  // The official POSIX CLI launcher currently has a macOS bundle path.
  edit('apps/desktop/cli/dsh', [
    ['ELECTRON_RUN_AS_NODE=1 exec "$resources/../MacOS/DeepSeek Harness"',
      'export NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-$resources/config/proxy-root-ca.crt}"\nELECTRON_RUN_AS_NODE=1 exec "$resources/../deepseek-harness-kylin.bin"'],
  ])
  edit(officeResolver, [officeChange])
  edit('apps/desktop/src/main.ts', linuxTrayReplacements)
  for (const [file, changes] of linuxWindowReplacements) edit(file, changes)
  copyFileSync(new URL('../build/kylin-process-tree.ts', import.meta.url), resolve(root, 'apps/desktop/src/kylin-process-tree.ts'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('usage: patch-official-desktop.mjs <official-source>')
  patchOfficialDesktop(resolve(process.argv[2]))
}
