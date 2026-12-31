// Exact Kylin Linux quit-cleanup hook against the pinned official desktop main process.
// Official 0.4.0-rc.2 already provides Linux tray, taskbar icon, custom caption, and close behavior;
// Kylin adds only post-Host detached worker cleanup with PID-reuse protection.
export const linuxTrayReplacements = [
  [
    "import { DesktopTray } from './tray.ts'",
    "import { DesktopTray } from './tray.ts'\nimport { KylinProcessTree } from './kylin-process-tree.ts'",
  ],
  [
    'let focusPrimaryWindow = (_secondLaunch?: boolean): void => {}',
    "const kylinProcesses = process.platform === 'linux' ? new KylinProcessTree() : undefined\nlet focusPrimaryWindow = (_secondLaunch?: boolean): void => {}",
  ],
  [
    '      .then(() => { app.quit() })',
    "      .then(async () => {\n        if (kylinProcesses !== undefined) {\n          try { await kylinProcesses.stop() }\n          catch (error) { console.error('desktop worker cleanup failed', error) }\n        }\n        app.quit()\n      })",
  ],
]

export function patchLinuxTray(source) {
  for (const [before, after] of linuxTrayReplacements) {
    if (source.includes(after)) continue
    if (source.split(before).length !== 2) throw new Error('Unsupported official Linux tray source')
    source = source.replace(before, after)
  }
  return source
}
