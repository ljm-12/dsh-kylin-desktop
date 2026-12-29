import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { linuxTrayReplacements } from './linux-tray-adapter.mjs'

export const sharpElectronConfigUrl = new URL('../config/sharp-electron-arm64.json', import.meta.url)

export function readSharpElectronArm64Config() {
  const config = JSON.parse(readFileSync(sharpElectronConfigUrl, 'utf8'))
  for (const field of ['name', 'version', 'url', 'integrity']) {
    if (typeof config[field] !== 'string' || !config[field]) {
      throw new Error(`Invalid sharp-electron ARM64 config: missing ${field}`)
    }
  }
  return config
}

export function assertReadySharpElectronArm64Config(config = readSharpElectronArm64Config()) {
  if (!/^https:\/\/.+/.test(config.url)) {
    throw new Error(`sharp-electron ARM64 config requires an HTTPS release URL, found: ${config.url}`)
  }
  if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(config.integrity)) {
    throw new Error(
      'sharp-electron ARM64 prebuild integrity is not finalized in config/sharp-electron-arm64.json. '
      + 'Run the "Build sharp-electron Linux ARM64" workflow first and update config/sharp-electron-arm64.json with its SHA-512 integrity.',
    )
  }
  return config
}

const upstreamSharpElectronBlock = `      if (targetName === 'linux-x64') {
        await downloadRuntimeNpmPackage({
          name: '@janhapke/sharp-electron', version: '0.35.4-electron.1',
          url: 'https://registry.npmjs.org/@janhapke/sharp-electron/-/sharp-electron-0.35.4-electron.1.tgz',
          integrity: 'sha512-a8G1T2Cs+SND8Be61gJspHNoUXXVQujbfnHr1+a6IxsPgDNSId58LjiL+HMPg0pCxyMY7aC8U/INRWRp7G7RXQ==',
        }, join(DSH_OUTPUT_ROOT, 'node_modules', 'sharp'), BUILD_PATHS.downloads)
      }`

export function sharpElectronPrepareReplacement(config = readSharpElectronArm64Config()) {
  return [
    upstreamSharpElectronBlock,
    `${upstreamSharpElectronBlock} else if (targetName === 'linux-arm64') {
        await downloadRuntimeNpmPackage({
          name: ${JSON.stringify(config.name)}, version: ${JSON.stringify(config.version)},
          url: ${JSON.stringify(config.url)},
          integrity: ${JSON.stringify(config.integrity)},
        }, join(DSH_OUTPUT_ROOT, 'node_modules', 'sharp'), BUILD_PATHS.downloads)
      }`,
  ]
}

// Extend official Linux x64 support to Linux ARM64 and hook Kylin worker cleanup;
// all other runtime, shell UI, caption, tray, and product behavior stays upstream.
export function patchOfficialDesktop(root, sharpConfig = readSharpElectronArm64Config()) {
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
    ["'linux-x64': { platform: 'linux', arch: 'x64' },",
      "'linux-x64': { platform: 'linux', arch: 'x64' },\n  'linux-arm64': { platform: 'linux', arch: 'arm64' },"],
    ["'win-x64': 'win-unpacked', 'win-arm64': 'win-arm64-unpacked', 'linux-x64': 'linux-unpacked',",
      "'win-x64': 'win-unpacked', 'win-arm64': 'win-arm64-unpacked', 'linux-x64': 'linux-unpacked', 'linux-arm64': 'linux-arm64-unpacked',"],
  ])
  edit('apps/desktop/scripts/desktop-build-paths.d.mts', [
    ["export type DesktopBuildTarget = DesktopAutoUpdateTarget | 'linux-x64'",
      "export type DesktopBuildTarget = DesktopAutoUpdateTarget | 'linux-x64' | 'linux-arm64'"],
    ["readonly platform: T extends 'linux-x64' ? 'linux' : T extends 'win-x64' | 'win-arm64' ? 'win32' : 'darwin'",
      "readonly platform: T extends 'linux-x64' | 'linux-arm64' ? 'linux' : T extends 'win-x64' | 'win-arm64' ? 'win32' : 'darwin'"],
  ])
  edit('apps/desktop/scripts/electron-builder-config.mjs', [
    ['const policy = !packagesWindows && unsigned ? undefined : resolveDesktopPolicyEnvironment(env)',
      "const policy = target === 'linux-arm64' || (!packagesWindows && unsigned) ? undefined : resolveDesktopPolicyEnvironment(env)"],
    ["'**/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run'",
      "'**/@deepseek-ai/node-addon-system-linux-*/bin/landlock-run'"],
    ['const update = unsigned ? undefined : resolveDesktopAutoUpdateConfig(env, resolvedPlatform, resolvedArch)',
      "const update = unsigned || target === 'linux-arm64' ? undefined : resolveDesktopAutoUpdateConfig(env, resolvedPlatform, resolvedArch)"],
  ])
  // Official signed-release retention and auto-update package targets have no Linux ARM64 feed;
  // our workflow uploads the Kylin ARM64 deb directly.
  edit('apps/desktop/scripts/package-target.ts', [
    ['export type DesktopPackageTargetName = DesktopBuildTarget',
      "export type DesktopPackageTargetName = Exclude<DesktopBuildTarget, 'linux-arm64'>"],
    ['  readonly name: DesktopBuildTarget',
      '  readonly name: DesktopPackageTargetName'],
    ['const TARGETS: Record<DesktopBuildTarget, DesktopPackageTarget> = {',
      'const TARGETS: Record<DesktopPackageTargetName, DesktopPackageTarget> = {'],
    ['function isTargetName(value: string): value is DesktopBuildTarget {',
      'function isTargetName(value: string): value is DesktopPackageTargetName {'],
    ['function hostTargetName(platform: NodeJS.Platform, arch: string): DesktopBuildTarget {',
      'function hostTargetName(platform: NodeJS.Platform, arch: string): DesktopPackageTargetName {'],
  ])
  edit('apps/desktop/scripts/retain-desktop-ci.ts', [
    ['const target = resolveDesktopBuildTarget(env)',
      "const target = resolveDesktopBuildTarget(env)\n  if (target === 'linux-arm64') throw new Error('Linux ARM64 packages use the Kylin artifact workflow')", 2],
  ])
  // Exclude unpatched sharp/libvips on linux-arm64 just as upstream does on linux-x64
  // to avoid the Linux Electron GLib symbol collision (electron/electron#46323).
  edit('apps/desktop/scripts/runtime-file-policy.ts', [
    ["if (target.platform === 'linux' && target.arch === 'x64' && ['sharp', '@img/sharp-linux-x64', '@img/sharp-libvips-linux-x64'].includes(name)) {",
      "if (target.platform === 'linux' && (target.arch === 'x64' || target.arch === 'arm64') && ['sharp', `@img/sharp-linux-${target.arch}`, `@img/sharp-libvips-linux-${target.arch}`].includes(name)) {"],
  ])
  edit('apps/desktop/scripts/prepare-dsh.ts', [
    sharpElectronPrepareReplacement(sharpConfig),
  ])
  // Point the official Linux CLI launcher at the Kylin executable and bundled CA.
  edit('apps/desktop/cli/dsh', [
    ['Linux) executable="$resources/../deepseek-harness" ;;',
      'Linux) export NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-$resources/config/proxy-root-ca.crt}"; executable="$resources/../deepseek-harness-kylin.bin" ;;'],
  ])
  edit('apps/desktop/src/main.ts', linuxTrayReplacements)
  copyFileSync(new URL('../build/kylin-process-tree.ts', import.meta.url), resolve(root, 'apps/desktop/src/kylin-process-tree.ts'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('usage: patch-official-desktop.mjs <official-source>')
  patchOfficialDesktop(resolve(process.argv[2]))
}
