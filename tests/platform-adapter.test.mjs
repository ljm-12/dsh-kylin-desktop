import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { runInNewContext } from 'node:vm'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertReadySharpElectronArm64Config,
  patchOfficialDesktop,
  readSharpElectronArm64Config,
} from '../scripts/patch-official-desktop.mjs'

test('Linux ARM64 extension matches pinned official 0.4.0-rc.2 source and is idempotent',
  { skip: !process.env.DSH_TEST_SOURCE }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-official-adapter-test-'))
    try {
      const files = [
        'apps/desktop/scripts/desktop-build-paths.mjs',
        'apps/desktop/scripts/desktop-build-paths.d.mts',
        'apps/desktop/scripts/electron-builder-config.mjs',
        'apps/desktop/scripts/package-target.ts',
        'apps/desktop/scripts/retain-desktop-ci.ts',
        'apps/desktop/scripts/runtime-file-policy.ts',
        'apps/desktop/scripts/prepare-dsh.ts',
        'apps/desktop/cli/dsh',
        'apps/desktop/src/main.ts',
      ]
      for (const file of files) {
        const original = execFileSync('git', ['-C', process.env.DSH_TEST_SOURCE, 'show', `HEAD:${file}`])
        mkdirSync(join(root, file, '..'), { recursive: true })
        writeFileSync(join(root, file), original)
      }
      const sharpConfig = readSharpElectronArm64Config()
      patchOfficialDesktop(root, sharpConfig)
      const retention = readFileSync(join(root, 'apps/desktop/scripts/retain-desktop-ci.ts'), 'utf8')
      assert.equal(retention.match(/if \(target === 'linux-arm64'\)/g)?.length, 2)
      const builderConfig = readFileSync(join(root, 'apps/desktop/scripts/electron-builder-config.mjs'), 'utf8')
      assert.ok(builderConfig.includes("'**/@deepseek-ai/node-addon-system-linux-*/bin/landlock-run'"))
      const prepareDsh = readFileSync(join(root, 'apps/desktop/scripts/prepare-dsh.ts'), 'utf8')
      assert.ok(prepareDsh.includes("else if (targetName === 'linux-arm64')"))
      assert.ok(prepareDsh.includes(sharpConfig.url))
      const cli = readFileSync(join(root, 'apps/desktop/cli/dsh'), 'utf8')
      assert.ok(cli.includes('NODE_EXTRA_CA_CERTS'))
      assert.ok(cli.includes('deepseek-harness-kylin.bin'))
      const policySource = stripTypeScriptTypes(
        readFileSync(join(root, 'apps/desktop/scripts/runtime-file-policy.ts'), 'utf8'),
      ).replace('export function', 'function')
      const policyContext = {}
      runInNewContext(`${policySource}\nglobalThis.desktopRuntimeFileExclusion = desktopRuntimeFileExclusion;`, policyContext)
      for (const entry of ['sharp', '@img/sharp-linux-arm64', '@img/sharp-libvips-linux-arm64']) {
        assert.ok(policyContext.desktopRuntimeFileExclusion(entry, { platform: 'linux', arch: 'arm64' }, 'linux-arm64-glibc'))
      }
      assert.equal(
        policyContext.desktopRuntimeFileExclusion('@deepseek-ai/libreoffice-kit-linux-arm64-glibc/prebuilds.json',
          { platform: 'linux', arch: 'arm64' }, 'linux-arm64-glibc'),
        undefined,
      )
      const once = files.map(file => readFileSync(join(root, file), 'utf8'))
      patchOfficialDesktop(root, sharpConfig)
      assert.deepEqual(files.map(file => readFileSync(join(root, file), 'utf8')), once)
      const { resolveDesktopBuildTarget, desktopTargetPlatform, unpackedDesktopPaths } = await import(join(root, files[0]))
      assert.equal(resolveDesktopBuildTarget({}, 'linux', 'arm64'), 'linux-arm64')
      assert.equal(resolveDesktopBuildTarget({}, 'linux', 'x64'), 'linux-x64')
      assert.deepEqual(desktopTargetPlatform('linux-arm64'), { platform: 'linux', arch: 'arm64' })
      assert.equal(unpackedDesktopPaths('/out', 'linux-arm64').executable, '/out/linux-arm64-unpacked/deepseek-harness')
      assert.throws(() => resolveDesktopBuildTarget({}, 'freebsd', 'x64'), /unsupported/)
      assert.equal(resolveDesktopBuildTarget({}, 'darwin', 'x64'), 'mac-x64')
      writeFileSync(join(root, files[0]), 'unsupported upstream rewrite')
      assert.throws(() => patchOfficialDesktop(root, sharpConfig), /Unsupported official source/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

test('sharp-electron ARM64 config validator rejects placeholder integrity and accepts SHA-512 SRI', () => {
  const valid = {
    name: '@dsh-kylin/sharp-electron-arm64',
    version: '0.35.4-electron.1',
    url: 'https://github.com/ljm-12/dsh-kylin-desktop/releases/download/tag/archive.tgz',
    integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
  }
  assert.deepEqual(assertReadySharpElectronArm64Config(valid), valid)
  assert.throws(() => assertReadySharpElectronArm64Config({ ...valid, integrity: 'PENDING_PREBUILD_WORKFLOW' }), /not finalized/)
  assert.throws(() => assertReadySharpElectronArm64Config({ ...valid, url: 'http://insecure.example/a.tgz' }), /HTTPS/)
})

test('Kylin launcher preserves display/GPU compatibility, trust and caller arguments', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-launcher-test-'))
  try {
    mkdirSync(join(root, 'resources/config'), { recursive: true })
    const ca = join(realpathSync(root), 'resources/config/proxy-root-ca.crt')
    writeFileSync(ca, readFileSync(new URL('../config/proxy-root-ca.crt', import.meta.url)))
    const binary = join(root, 'deepseek-harness-kylin.bin')
    writeFileSync(binary, '#!/bin/bash\nprintf "%s\\n" "$NODE_EXTRA_CA_CERTS" "intranet=$DSH_INTRANET_MODE" "proxy=$NO_PROXY" "gdk=$GDK_BACKEND" "$@"\n', { mode: 0o755 })
    const launcher = join(root, 'deepseek-harness-kylin')
    writeFileSync(launcher, readFileSync(new URL('../build/kylin-launcher.sh', import.meta.url)), { mode: 0o755 })
    const env = { ...process.env, DISPLAY: ':99', NODE_EXTRA_CA_CERTS: '', DSH_INTRANET_MODE: '', NO_PROXY: 'existing.local', GDK_BACKEND: '', DSH_ENABLE_GPU: '', DSH_KYLIN_NO_SANDBOX: '' }
    const run = env => execFileSync('bash', [launcher, 'a b'], { env, encoding: 'utf8' })
    const result = run(env)
    assert.ok(result.startsWith(ca + '\n'))
    assert.equal(result, ca + '\nintranet=\nproxy=existing.local\ngdk=x11\n--disable-gpu\n--disable-accelerated-video-decode\n--ozone-platform=x11\na b\n')
    assert.doesNotMatch(result, /--no-sandbox/)
    assert.match(run({ ...env, DSH_KYLIN_NO_SANDBOX: '1' }), /--no-sandbox\n/)
    assert.doesNotMatch(run({ ...env, DISPLAY: '', DSH_ENABLE_GPU: '1' }), /--ozone-platform|--disable-gpu|--disable-accelerated-video-decode/)
    assert.match(run({ ...env, GDK_BACKEND: 'existing-backend' }), /gdk=existing-backend\n/)
    assert.match(run({ ...env, DSH_INTRANET_MODE: '0' }), /intranet=0\n/)
    const other = join(root, 'custom.pem')
    writeFileSync(other, readFileSync(ca))
    assert.ok(run({ ...env, NODE_EXTRA_CA_CERTS: other }).startsWith(other + '\n'))
    assert.throws(() => run({ ...env, NODE_EXTRA_CA_CERTS: join(root, 'missing.pem') }))
    writeFileSync(other, '-----BEGIN PRIVATE KEY-----')
    assert.throws(() => run({ ...env, NODE_EXTRA_CA_CERTS: other }))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
