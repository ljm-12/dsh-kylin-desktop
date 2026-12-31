import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { patchLinuxTray } from './linux-tray-adapter.mjs'

export const officialTag = 'dsh-v0.4.0-rc.2'
export const officialCommit = '29eacede0b60be1d4943f53ab40854d55a207ffd'
export const allowedFiles = new Set([
  'apps/desktop/scripts/desktop-build-paths.mjs',
  'apps/desktop/scripts/desktop-build-paths.d.mts',
  'apps/desktop/scripts/electron-builder-config.mjs',
  'apps/desktop/scripts/package-target.ts',
  'apps/desktop/scripts/retain-desktop-ci.ts',
  'apps/desktop/scripts/runtime-file-policy.ts',
  'apps/desktop/scripts/prepare-dsh.ts',
  'apps/desktop/cli/dsh',
  'apps/desktop/src/main.ts',
])

export function assertAllowedChanges(files) {
  const unsupported = files.filter(file => !allowedFiles.has(file))
  assert.equal(unsupported.length, 0, `Official runtime/UI outside the Kylin ARM64 adapters must remain unchanged: ${unsupported.join(', ')}`)
}

export function verifyOfficialSource(source) {
  const git = args => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim()
  assert.equal(git(['rev-parse', 'HEAD']), officialCommit, `official source must use the pinned ${officialTag} commit`)
  const files = git(['diff', '--name-only', 'HEAD']).split('\n').filter(Boolean)
  assertAllowedChanges(files)
  if (files.includes('apps/desktop/src/main.ts')) {
    const original = execFileSync('git', ['-C', source, 'show', 'HEAD:apps/desktop/src/main.ts'], { encoding: 'utf8' })
    const expected = patchLinuxTray(original)
    assert.equal(readFileSync(resolve(source, 'apps/desktop/src/main.ts'), 'utf8'), expected,
      'Only the exact Kylin worker-cleanup hook is permitted in apps/desktop/src/main.ts')
  }
  const runtime = readFileSync(resolve(source, 'apps/desktop/scripts/prepare-runtime.ts'), 'utf8')
  assert.match(runtime, /const \{ version \} = require\('electron\/package\.json'\)/)
  assert.doesNotMatch(runtime, /officialElectronVersion/, 'use the official Electron dependency without a Linux override')
  // Reject added non-ignored runtime/source files other than the Kylin process cleanup module.
  const additions = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)
  assert.ok(additions.every(file => file === 'apps/desktop/src/kylin-process-tree.ts'), 'unexpected files in official checkout')
  if (files.includes('apps/desktop/src/main.ts')) {
    assert.deepEqual(readFileSync(resolve(source, 'apps/desktop/src/kylin-process-tree.ts')),
      readFileSync(new URL('../build/kylin-process-tree.ts', import.meta.url)), 'Linux process cleanup must match the packaging adapter')
  }
  console.log(`Official source verified (${officialTag}): ${files.length} platform files; main.ts hook checked exactly`)
  return [...files, ...additions]
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  verifyOfficialSource(resolve(process.argv[2]))
}
