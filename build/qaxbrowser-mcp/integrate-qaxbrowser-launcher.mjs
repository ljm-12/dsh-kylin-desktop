#!/usr/bin/env node
/**
 * Reversible, user-level QiAnXin Browser launcher integration for DeepSeek Harness Kylin.
 *
 * Shadows system `/usr/share/applications/*qax*.desktop` entries into
 * `~/.local/share/applications/` and updates user Desktop shortcuts (with full backups)
 * so normal launches open QiAnXin Browser's REAL default profile with local-only CDP
 * (`127.0.0.1:9222`). Never modifies `/usr/bin`, `/usr/share/applications/`, or UKUI
 * `panel*.conf` files.
 */

import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const MANAGED_MARKER = '# Managed by DeepSeek Harness Kylin (qaxbrowser-dsh-cdp)'
export const DEFAULT_WRAPPER_PATH = '/usr/bin/qaxbrowser-dsh-debug'

const EXCLUDED_DESKTOP_BASENAME = 'qaxbrowser-dsh-debug.desktop'
const MANIFEST_FILENAME = 'manifest.json'
const RESTORE_MAP_FILENAME = 'restore-map.tsv'
const DISABLED_FILENAME = '.disabled'

function resolvePaths(options = {}) {
  const env = options.env ?? process.env
  const homeDir = resolve(options.homeDir ?? env.HOME ?? homedir())
  const xdgDataHome = options.xdgDataHome
    ? resolve(options.xdgDataHome)
    : (env.XDG_DATA_HOME?.trim() ? resolve(env.XDG_DATA_HOME.trim()) : join(homeDir, '.local', 'share'))
  const xdgConfigHome = options.xdgConfigHome
    ? resolve(options.xdgConfigHome)
    : (env.XDG_CONFIG_HOME?.trim() ? resolve(env.XDG_CONFIG_HOME.trim()) : join(homeDir, '.config'))
  const systemAppsDir = resolve(options.systemAppsDir ?? '/usr/share/applications')
  const userAppsDir = resolve(options.userAppsDir ?? join(xdgDataHome, 'applications'))
  const backupDir = resolve(options.backupDir ?? join(xdgDataHome, 'dsh-qaxbrowser-backup'))
  const ukuiConfigDir = resolve(options.ukuiConfigDir ?? join(xdgConfigHome, 'ukui'))
  const wrapperPath = options.wrapperPath ?? DEFAULT_WRAPPER_PATH

  return {
    env,
    homeDir,
    xdgDataHome,
    xdgConfigHome,
    systemAppsDir,
    userAppsDir,
    backupDir,
    disabledPath: join(backupDir, DISABLED_FILENAME),
    manifestPath: join(backupDir, MANIFEST_FILENAME),
    restoreMapPath: join(backupDir, RESTORE_MAP_FILENAME),
    ukuiConfigDir,
    wrapperPath,
  }
}

export function isCandidateQaxDesktopFile(filename) {
  const lower = String(filename).toLowerCase()
  return lower.endsWith('.desktop') && lower.includes('qax') && lower !== EXCLUDED_DESKTOP_BASENAME
}

export function hasManagedMarker(content) {
  return content.split(/\r?\n/u).some(line => line.trim() === MANAGED_MARKER)
}

function splitDesktopExecTokens(execValue) {
  const tokens = []
  let i = 0
  const len = execValue.length
  while (i < len) {
    while (i < len && (execValue[i] === ' ' || execValue[i] === '\t')) i++
    if (i >= len) break
    const start = i
    let value = ''
    let quote = null
    while (i < len) {
      const ch = execValue[i]
      if (quote) {
        if (ch === '\\' && quote === '"' && i + 1 < len) {
          value += execValue[i + 1]
          i += 2
          continue
        }
        if (ch === quote) {
          quote = null
          i++
          continue
        }
        value += ch
        i++
      } else {
        if (ch === ' ' || ch === '\t') break
        if (ch === '"' || ch === "'") {
          quote = ch
          i++
          continue
        }
        if (ch === '\\' && i + 1 < len) {
          value += execValue[i + 1]
          i += 2
          continue
        }
        value += ch
        i++
      }
    }
    tokens.push({ start, end: i, value, raw: execValue.slice(start, i) })
  }
  return tokens
}

function formatDesktopExecToken(token) {
  if (!/[\s"'`$\\;&|<>()*?#~=%]/u.test(token)) return token
  const escaped = token.replace(/([\\"`$])/gu, '\\$1')
  return `"${escaped}"`
}

function isWrapperExecutable(executableToken, wrapperPath) {
  if (!executableToken) return false
  if (executableToken === wrapperPath || executableToken === DEFAULT_WRAPPER_PATH) return true
  const base = basename(executableToken).toLowerCase()
  return base === 'qaxbrowser-dsh-debug' || base === 'launch-qaxbrowser-debug.sh'
}

function isQaxBrowserExecutable(executableToken) {
  if (!executableToken) return false
  const base = basename(executableToken).toLowerCase()
  if (/(?:dsh-qaxbrowser|qaxbrowser-dsh-debug|launch-qaxbrowser-debug|qaxbrowser-mcp|seed-qaxbrowser|integrate-qaxbrowser|uninstall|remove|updater)/iu.test(base)) {
    return false
  }
  if (/^qaxbrowser(?:-(?:safe(?:-[a-z0-9._-]+)?|stable|beta|dev|browser))?$/iu.test(base)) {
    return true
  }
  if (executableToken.toLowerCase().includes('/qianxin.com/qaxbrowser/') && base.startsWith('qaxbrowser')) {
    return true
  }
  return false
}

function findCommandTokenIndex(tokens) {
  if (tokens.length === 0) return -1
  let idx = 0
  const firstBase = basename(tokens[0].value)
  if (firstBase === 'env') {
    idx = 1
    while (idx < tokens.length) {
      const val = tokens[idx].value
      if (val === '--') {
        idx++
        break
      }
      if (val === '-u' || val === '--unset' || val === '-C' || val === '--chdir') {
        idx += 2
        continue
      }
      if (val.startsWith('-')) {
        idx++
        continue
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(val)) {
        idx++
        continue
      }
      break
    }
  }
  return idx < tokens.length ? idx : -1
}

/**
 * Rewrite all QiAnXin Browser `Exec=` lines in a `.desktop` file to invoke `wrapperPath`
 * while preserving flags (`--incognito`, `--new-window`, etc.), field codes (`%U`, `%u`, `%F`, `%f`),
 * localized metadata, icons, MIME types, and any leading shebang.
 */
export function rewriteDesktopEntry(rawContent, options = {}) {
  const wrapperPath = options.wrapperPath ?? DEFAULT_WRAPPER_PATH
  const newline = rawContent.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingNewline = rawContent.endsWith('\n')
  const lines = rawContent.replace(/\r\n/gu, '\n').split('\n')
  if (hadTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  let matchedExecCount = 0
  const rewrittenLines = lines.map((line) => {
    const match = line.match(/^(\s*Exec\s*=\s*)(.*)$/u)
    if (!match) return line
    const prefix = match[1]
    const execValue = match[2]
    const tokens = splitDesktopExecTokens(execValue)
    const cmdIndex = findCommandTokenIndex(tokens)
    if (cmdIndex === -1) return line
    const cmdToken = tokens[cmdIndex]
    const isWrapper = isWrapperExecutable(cmdToken.value, wrapperPath)
    const isQax = isQaxBrowserExecutable(cmdToken.value)
    if (!isWrapper && !isQax) return line

    matchedExecCount++
    const replacement = formatDesktopExecToken(wrapperPath)
    if (cmdToken.raw === replacement) return line
    const nextValue = `${execValue.slice(0, cmdToken.start)}${replacement}${execValue.slice(cmdToken.end)}`
    return `${prefix}${nextValue}`
  })

  if (matchedExecCount === 0) {
    return {
      matched: false,
      changed: false,
      rewrittenExecCount: 0,
      content: rawContent,
    }
  }

  if (!rewrittenLines.some(line => line.trim() === MANAGED_MARKER)) {
    const insertIndex = rewrittenLines[0]?.startsWith('#!') ? 1 : 0
    rewrittenLines.splice(insertIndex, 0, MANAGED_MARKER)
  }

  const content = `${rewrittenLines.join(newline)}${hadTrailingNewline ? newline : ''}`
  return {
    matched: true,
    changed: content !== rawContent,
    rewrittenExecCount: matchedExecCount,
    content,
  }
}

export function discoverDesktopDirs(options = {}) {
  const { homeDir, xdgConfigHome } = resolvePaths(options)
  const candidates = []

  if (Array.isArray(options.desktopDirs)) {
    for (const dir of options.desktopDirs) {
      if (dir) candidates.push(resolve(dir))
    }
  } else {
    const userDirsFile = join(xdgConfigHome, 'user-dirs.dirs')
    if (existsSync(userDirsFile)) {
      try {
        const text = readFileSync(userDirsFile, 'utf8')
        const match = text.match(/^\s*XDG_DESKTOP_DIR\s*=\s*(.+?)\s*$/mu)
        if (match) {
          let rawDir = match[1].trim()
          if (
            (rawDir.startsWith('"') && rawDir.endsWith('"'))
            || (rawDir.startsWith("'") && rawDir.endsWith("'"))
          ) {
            rawDir = rawDir.slice(1, -1)
          }
          rawDir = rawDir
            .replace(/^\$\{HOME\}(?=\/|$)/u, homeDir)
            .replace(/^\$HOME(?=\/|$)/u, homeDir)
          if (rawDir) {
            const resolvedDesktop = resolve(rawDir)
            if (resolvedDesktop !== homeDir) {
              candidates.push(resolvedDesktop)
            }
          }
        }
      } catch {
        // Ignore unreadable user-dirs.dirs; fall back to standard locations.
      }
    }
    candidates.push(join(homeDir, '桌面'))
    candidates.push(join(homeDir, 'Desktop'))
  }

  const seen = new Set()
  const existing = []
  for (const dir of candidates) {
    if (!existsSync(dir)) continue
    let key
    try {
      if (!statSync(dir).isDirectory()) continue
      key = realpathSync(dir)
    } catch {
      continue
    }
    if (seen.has(key)) continue
    seen.add(key)
    existing.push(dir)
  }
  return existing
}

export function inspectUkuiPanelPins(options = {}) {
  const { ukuiConfigDir } = resolvePaths(options)
  const warnings = []
  if (!existsSync(ukuiConfigDir)) return warnings

  let entries
  try {
    entries = readdirSync(ukuiConfigDir)
  } catch {
    return warnings
  }

  for (const name of entries.sort()) {
    if (!/^panel.*\.conf$/iu.test(name)) continue
    const filePath = join(ukuiConfigDir, name)
    let text
    try {
      if (!statSync(filePath).isFile()) continue
      text = readFileSync(filePath, 'utf8')
    } catch {
      continue
    }
    const lines = text.split(/\r?\n/u)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (/^\s*#/u.test(line)) continue
      const matches = line.match(/\/usr\/share\/applications\/[^\s"'=;,]*qax[^\s"'=;,]*\.desktop/giu)
      if (!matches) continue
      for (const desktopPath of matches) {
        if (basename(desktopPath).toLowerCase() === EXCLUDED_DESKTOP_BASENAME) continue
        warnings.push({
          file: filePath,
          lineNumber: i + 1,
          desktopPath,
          line: line.trim(),
        })
      }
    }
  }
  return warnings
}

function readManifest(manifestPath) {
  if (!existsSync(manifestPath)) {
    return { version: 1, entries: {} }
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
      return { version: 1, ...parsed }
    }
  } catch {
    // Fall back to empty manifest if corrupted.
  }
  return { version: 1, entries: {} }
}

function writeManifestAndRestoreMap(manifestPath, restoreMapPath, manifest) {
  mkdirSync(dirname(manifestPath), { recursive: true })
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    ...manifest,
  }
  writeFileSync(manifestPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })

  const rows = []
  for (const entry of Object.values(payload.entries)) {
    const fields = [
      entry.kind ?? 'shadow',
      entry.existedBefore ? '1' : '0',
      entry.wasSymlink ? '1' : '0',
      entry.mode != null ? (Number(entry.mode) & 0o777).toString(8).padStart(3, '0') : '-',
      entry.targetPath || '-',
      (entry.wasSymlink ? entry.symlinkTarget : entry.backupPath) || '-',
    ]
    if (fields.some(value => /[\t\r\n]/u.test(value))) continue
    rows.push(fields.join('\t'))
  }
  writeFileSync(restoreMapPath, rows.length > 0 ? `${rows.join('\n')}\n` : '', { mode: 0o600 })
}

function makeDesktopBackupPath(backupDir, targetPath) {
  const hash = createHash('sha256').update(targetPath).digest('hex').slice(0, 12)
  return join(backupDir, 'desktop', `${hash}-${basename(targetPath)}`)
}

function safeReadExistingFile(filePath) {
  const lstat = lstatSync(filePath)
  const wasSymlink = lstat.isSymbolicLink()
  const symlinkTarget = wasSymlink ? readlinkSync(filePath) : null
  const stat = statSync(filePath)
  if (!stat.isFile()) return null
  const content = readFileSync(filePath, 'utf8')
  const mode = stat.mode & 0o777
  return { wasSymlink, symlinkTarget, content, mode }
}

function writeFileReplacingSymlink(targetPath, content, mode) {
  mkdirSync(dirname(targetPath), { recursive: true })
  let isSymlink = false
  try {
    isSymlink = lstatSync(targetPath).isSymbolicLink()
  } catch {
    isSymlink = false
  }
  if (isSymlink) {
    unlinkSync(targetPath)
  }
  writeFileSync(targetPath, content, { mode })
  chmodSync(targetPath, mode)
}

function listCandidateDesktopFiles(dir) {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir)
      .filter(isCandidateQaxDesktopFile)
      .sort()
      .map(name => join(dir, name))
  } catch {
    return []
  }
}

/**
 * Enable reversible user-level QiAnXin Browser launcher integration.
 *
 * When `options.auto` is true, respects `DSH_QAX_INTEGRATE_LAUNCHER=0` and `${backupDir}/.disabled`.
 * When `options.auto` is false (explicit `--enable`), removes `.disabled` first.
 */
export function integrateQaxbrowserLauncher(options = {}) {
  const paths = resolvePaths(options)
  const isAuto = Boolean(options.auto)

  if (isAuto && paths.env.DSH_QAX_INTEGRATE_LAUNCHER === '0') {
    return {
      skipped: true,
      reason: 'disabled-by-env',
      managedShadowFiles: [],
      updatedDesktopShortcuts: [],
      ukuiPanelWarnings: inspectUkuiPanelPins(options),
    }
  }

  if (isAuto && existsSync(paths.disabledPath)) {
    return {
      skipped: true,
      reason: 'disabled-by-user',
      managedShadowFiles: [],
      updatedDesktopShortcuts: [],
      ukuiPanelWarnings: inspectUkuiPanelPins(options),
    }
  }

  if (!isAuto && existsSync(paths.disabledPath)) {
    unlinkSync(paths.disabledPath)
  }

  const manifest = readManifest(paths.manifestPath)
  manifest.wrapperPath = paths.wrapperPath

  const managedShadowFiles = []
  const updatedDesktopShortcuts = []
  let touchedAny = false

  // 1. Scan system `/usr/share/applications/*qax*.desktop` and create/update user shadows.
  const systemFiles = listCandidateDesktopFiles(paths.systemAppsDir)
  for (const sourcePath of systemFiles) {
    let sourceContent
    try {
      if (!statSync(sourcePath).isFile()) continue
      sourceContent = readFileSync(sourcePath, 'utf8')
    } catch {
      continue
    }

    const systemRewritten = rewriteDesktopEntry(sourceContent, { wrapperPath: paths.wrapperPath })
    if (!systemRewritten.matched) continue

    const targetPath = join(paths.userAppsDir, basename(sourcePath))
    const existingEntry = manifest.entries[targetPath]
    const targetExists = existsSync(targetPath) || (() => {
      try {
        lstatSync(targetPath)
        return true
      } catch {
        return false
      }
    })()

    let finalContent = systemRewritten.content
    let targetMode = existingEntry?.mode ?? 0o644

    if (targetExists) {
      let existingInfo = null
      try {
        existingInfo = safeReadExistingFile(targetPath)
      } catch {
        existingInfo = null
      }

      if (existingInfo) {
        targetMode = existingInfo.mode
        if (!hasManagedMarker(existingInfo.content)) {
          // Pre-existing user-authored file: back it up once before overwriting.
          let backupPath = existingEntry?.backupPath ?? null
          if (!existingInfo.wasSymlink) {
            backupPath = join(paths.backupDir, 'applications', basename(sourcePath))
            if (!existsSync(backupPath)) {
              mkdirSync(dirname(backupPath), { recursive: true })
              copyFileSync(targetPath, backupPath)
            }
          }
          manifest.entries[targetPath] = {
            kind: 'shadow',
            targetPath,
            sourcePath,
            existedBefore: true,
            wasSymlink: existingInfo.wasSymlink,
            symlinkTarget: existingInfo.symlinkTarget,
            backupPath,
            mode: existingInfo.mode,
          }
          const userRewritten = rewriteDesktopEntry(existingInfo.content, { wrapperPath: paths.wrapperPath })
          if (userRewritten.matched) {
            finalContent = userRewritten.content
          }
        } else {
          // Already managed by us; preserve existing backup metadata if any.
          if (existingEntry?.existedBefore && existingEntry.backupPath && existsSync(existingEntry.backupPath)) {
            const backedUpContent = readFileSync(existingEntry.backupPath, 'utf8')
            const fromBackup = rewriteDesktopEntry(backedUpContent, { wrapperPath: paths.wrapperPath })
            if (fromBackup.matched) {
              finalContent = fromBackup.content
            }
          } else if (!existingEntry) {
            manifest.entries[targetPath] = {
              kind: 'shadow',
              targetPath,
              sourcePath,
              existedBefore: false,
              wasSymlink: false,
              symlinkTarget: null,
              backupPath: null,
              mode: existingInfo.mode,
            }
          }
        }

        if (existingInfo.wasSymlink || existingInfo.content !== finalContent) {
          writeFileReplacingSymlink(targetPath, finalContent, targetMode)
        }
      } else {
        writeFileReplacingSymlink(targetPath, finalContent, targetMode)
      }
    } else {
      if (!existingEntry) {
        manifest.entries[targetPath] = {
          kind: 'shadow',
          targetPath,
          sourcePath,
          existedBefore: false,
          wasSymlink: false,
          symlinkTarget: null,
          backupPath: null,
          mode: targetMode,
        }
      }
      writeFileReplacingSymlink(targetPath, finalContent, targetMode)
    }

    managedShadowFiles.push(targetPath)
    touchedAny = true
  }

  // 2. Scan user Desktop directories (`~/桌面`, `~/Desktop`, `XDG_DESKTOP_DIR`).
  const desktopDirs = discoverDesktopDirs(options)
  for (const desktopDir of desktopDirs) {
    const shortcuts = listCandidateDesktopFiles(desktopDir)
    for (const targetPath of shortcuts) {
      let existingInfo
      try {
        existingInfo = safeReadExistingFile(targetPath)
      } catch {
        continue
      }
      if (!existingInfo) continue

      const existingEntry = manifest.entries[targetPath]
      const alreadyManaged = hasManagedMarker(existingInfo.content)

      if (!alreadyManaged) {
        const rewritten = rewriteDesktopEntry(existingInfo.content, { wrapperPath: paths.wrapperPath })
        if (!rewritten.matched) continue

        let backupPath = existingEntry?.backupPath ?? null
        if (!existingInfo.wasSymlink) {
          backupPath = makeDesktopBackupPath(paths.backupDir, targetPath)
          if (!existsSync(backupPath)) {
            mkdirSync(dirname(backupPath), { recursive: true })
            copyFileSync(targetPath, backupPath)
          }
        }
        manifest.entries[targetPath] = {
          kind: 'desktop',
          targetPath,
          existedBefore: true,
          wasSymlink: existingInfo.wasSymlink,
          symlinkTarget: existingInfo.symlinkTarget,
          backupPath,
          mode: existingInfo.mode,
        }
        writeFileReplacingSymlink(targetPath, rewritten.content, existingInfo.mode)
        updatedDesktopShortcuts.push(targetPath)
        touchedAny = true
      } else {
        let baseContent = existingInfo.content
        if (existingEntry?.backupPath && existsSync(existingEntry.backupPath)) {
          baseContent = readFileSync(existingEntry.backupPath, 'utf8')
        }
        const rewritten = rewriteDesktopEntry(baseContent, { wrapperPath: paths.wrapperPath })
        if (!rewritten.matched) continue
        if (existingInfo.wasSymlink || existingInfo.content !== rewritten.content) {
          writeFileReplacingSymlink(targetPath, rewritten.content, existingEntry?.mode ?? existingInfo.mode)
        }
        updatedDesktopShortcuts.push(targetPath)
        touchedAny = true
      }
    }
  }

  if (touchedAny) {
    writeManifestAndRestoreMap(paths.manifestPath, paths.restoreMapPath, manifest)
  }

  return {
    skipped: false,
    backupDir: paths.backupDir,
    wrapperPath: paths.wrapperPath,
    managedShadowFiles,
    updatedDesktopShortcuts,
    ukuiPanelWarnings: inspectUkuiPanelPins(options),
  }
}

/**
 * Restore all backed-up user `.desktop` files and Desktop shortcuts, remove created
 * managed shadow files, and write `${backupDir}/.disabled` so `--auto` stays disabled.
 */
export function restoreQaxbrowserLauncher(options = {}) {
  const paths = resolvePaths(options)
  mkdirSync(paths.backupDir, { recursive: true })
  writeFileSync(paths.disabledPath, `disabled=${new Date().toISOString()}\n`, { mode: 0o600 })

  const manifest = readManifest(paths.manifestPath)
  const restoredFiles = []
  const removedShadowFiles = []
  const handledTargets = new Set()

  for (const entry of Object.values(manifest.entries)) {
    const targetPath = entry.targetPath
    if (!targetPath) continue
    handledTargets.add(targetPath)

    const targetHasLstat = (() => {
      try {
        lstatSync(targetPath)
        return true
      } catch {
        return false
      }
    })()

    if (entry.wasSymlink && entry.symlinkTarget) {
      if (targetHasLstat) {
        let shouldReplace = true
        try {
          const lst = lstatSync(targetPath)
          if (!lst.isSymbolicLink() && statSync(targetPath).isFile()) {
            const current = readFileSync(targetPath, 'utf8')
            if (!hasManagedMarker(current)) shouldReplace = false
          }
        } catch {
          shouldReplace = false
        }
        if (shouldReplace) {
          unlinkSync(targetPath)
          symlinkSync(entry.symlinkTarget, targetPath)
          restoredFiles.push(targetPath)
        }
      } else {
        mkdirSync(dirname(targetPath), { recursive: true })
        symlinkSync(entry.symlinkTarget, targetPath)
        restoredFiles.push(targetPath)
      }
      continue
    }

    if (entry.existedBefore && entry.backupPath && existsSync(entry.backupPath)) {
      mkdirSync(dirname(targetPath), { recursive: true })
      const backupContent = readFileSync(entry.backupPath)
      let isSymlink = false
      try {
        isSymlink = lstatSync(targetPath).isSymbolicLink()
      } catch {
        isSymlink = false
      }
      if (isSymlink) unlinkSync(targetPath)
      writeFileSync(targetPath, backupContent)
      if (entry.mode != null) {
        chmodSync(targetPath, entry.mode)
      }
      rmSync(entry.backupPath, { force: true })
      restoredFiles.push(targetPath)
      continue
    }

    if (!entry.existedBefore && targetHasLstat) {
      try {
        const lst = lstatSync(targetPath)
        if (!lst.isSymbolicLink() && statSync(targetPath).isFile()) {
          const current = readFileSync(targetPath, 'utf8')
          if (hasManagedMarker(current)) {
            unlinkSync(targetPath)
            removedShadowFiles.push(targetPath)
          }
        }
      } catch {
        // Ignore unreadable target during restore.
      }
    }
  }

  // Fallback sweep: remove any unrecorded managed shadow copies in `~/.local/share/applications`.
  for (const shadowPath of listCandidateDesktopFiles(paths.userAppsDir)) {
    if (handledTargets.has(shadowPath)) continue
    try {
      const lst = lstatSync(shadowPath)
      if (lst.isSymbolicLink() || !statSync(shadowPath).isFile()) continue
      const current = readFileSync(shadowPath, 'utf8')
      if (!hasManagedMarker(current)) continue
      const fallbackBackup = join(paths.backupDir, 'applications', basename(shadowPath))
      if (existsSync(fallbackBackup)) {
        writeFileSync(shadowPath, readFileSync(fallbackBackup))
        rmSync(fallbackBackup, { force: true })
        restoredFiles.push(shadowPath)
      } else {
        unlinkSync(shadowPath)
        removedShadowFiles.push(shadowPath)
      }
    } catch {
      // Ignore unreadable files.
    }
  }

  rmSync(paths.manifestPath, { force: true })
  rmSync(paths.restoreMapPath, { force: true })

  return {
    restored: true,
    disabledPath: paths.disabledPath,
    restoredFiles,
    removedShadowFiles,
    ukuiPanelWarnings: inspectUkuiPanelPins(options),
  }
}

/**
 * Read-only inspection of current QiAnXin Browser launcher integration state,
 * including any hardcoded `/usr/share/applications/*qax*.desktop` UKUI panel pins.
 */
export function inspectQaxbrowserIntegration(options = {}) {
  const paths = resolvePaths(options)
  const manifest = readManifest(paths.manifestPath)
  const disabled = existsSync(paths.disabledPath)
  const envDisabled = paths.env.DSH_QAX_INTEGRATE_LAUNCHER === '0'

  const systemDesktopFiles = []
  for (const sourcePath of listCandidateDesktopFiles(paths.systemAppsDir)) {
    try {
      if (!statSync(sourcePath).isFile()) continue
      const content = readFileSync(sourcePath, 'utf8')
      if (rewriteDesktopEntry(content, { wrapperPath: paths.wrapperPath }).matched) {
        systemDesktopFiles.push(sourcePath)
      }
    } catch {
      // Skip unreadable files.
    }
  }

  const managedShadowFiles = []
  for (const shadowPath of listCandidateDesktopFiles(paths.userAppsDir)) {
    try {
      const info = safeReadExistingFile(shadowPath)
      if (!info || !hasManagedMarker(info.content)) continue
      const entry = manifest.entries[shadowPath]
      managedShadowFiles.push({
        path: shadowPath,
        basename: basename(shadowPath),
        hasBackup: Boolean(entry?.existedBefore && (entry.wasSymlink || (entry.backupPath && existsSync(entry.backupPath)))),
      })
    } catch {
      // Skip unreadable files.
    }
  }

  const updatedDesktopShortcuts = []
  const unmanagedDesktopShortcuts = []
  for (const desktopDir of discoverDesktopDirs(options)) {
    for (const shortcutPath of listCandidateDesktopFiles(desktopDir)) {
      try {
        const info = safeReadExistingFile(shortcutPath)
        if (!info) continue
        if (hasManagedMarker(info.content)) {
          const entry = manifest.entries[shortcutPath]
          updatedDesktopShortcuts.push({
            path: shortcutPath,
            basename: basename(shortcutPath),
            hasBackup: Boolean(entry?.existedBefore && (entry.wasSymlink || (entry.backupPath && existsSync(entry.backupPath)))),
          })
        } else if (rewriteDesktopEntry(info.content, { wrapperPath: paths.wrapperPath }).matched) {
          unmanagedDesktopShortcuts.push(shortcutPath)
        }
      } catch {
        // Skip unreadable files.
      }
    }
  }

  const ukuiPanelWarnings = inspectUkuiPanelPins(options)

  return {
    integrated: !disabled && (managedShadowFiles.length > 0 || updatedDesktopShortcuts.length > 0),
    disabled,
    envDisabled,
    backupDir: paths.backupDir,
    disabledMarkerPath: paths.disabledPath,
    wrapperPath: paths.wrapperPath,
    systemDesktopFiles,
    managedShadowFiles,
    updatedDesktopShortcuts,
    unmanagedDesktopShortcuts,
    ukuiPanelWarnings,
  }
}

function parseCliArgs(argv) {
  let mode = null
  let json = false
  let wrapperPath = DEFAULT_WRAPPER_PATH
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--enable' || arg === '--restore' || arg === '--status' || arg === '--auto') {
      if (mode) throw new Error(`Multiple modes specified: ${mode} and ${arg}`)
      mode = arg
    } else if (arg === '--json') {
      json = true
    } else if (arg === '--wrapper') {
      wrapperPath = argv[++i]
      if (!wrapperPath) throw new Error('--wrapper requires a path argument')
    } else if (arg === '--help' || arg === '-h') {
      return { mode: '--help', json: false, wrapperPath }
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return { mode: mode ?? '--status', json, wrapperPath }
}

function printUsage() {
  process.stdout.write([
    'Usage: integrate-qaxbrowser-launcher.mjs [--enable | --restore | --status | --auto] [--wrapper <path>] [--json]',
    '',
    'Options:',
    '  --enable   Create/update reversible user-level QiAnXin Browser shortcuts (removes .disabled)',
    '  --restore  Restore original user shortcuts, remove managed shadow files, and write .disabled',
    '  --status   Print JSON integration status and read-only UKUI taskbar pin checks',
    '  --auto     Run --enable idempotently unless DSH_QAX_INTEGRATE_LAUNCHER=0 or .disabled exists',
    '',
  ].join('\n'))
}

function runCli(argv) {
  const { mode, json, wrapperPath } = parseCliArgs(argv)
  if (mode === '--help') {
    printUsage()
    return
  }
  if (mode === '--status') {
    const status = inspectQaxbrowserIntegration({ wrapperPath })
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`)
    return
  }
  if (mode === '--auto') {
    const result = integrateQaxbrowserLauncher({ auto: true, wrapperPath })
    if (json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    }
    return
  }
  if (mode === '--enable') {
    const result = integrateQaxbrowserLauncher({ auto: false, wrapperPath })
    if (json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      process.stdout.write(
        `已启用奇安信浏览器用户级 AI 联动快捷方式：应用菜单影子 ${result.managedShadowFiles.length} 个，桌面快捷方式 ${result.updatedDesktopShortcuts.length} 个。\n`,
      )
      if (result.ukuiPanelWarnings.length > 0) {
        process.stderr.write(
          `提示：检测到 ${result.ukuiPanelWarnings.length} 条 UKUI 任务栏固定项仍直接指向系统 /usr/share/applications/ 下的奇安信 .desktop，请右键取消固定后从开始菜单重新固定一次。\n`,
        )
      }
    }
    return
  }
  if (mode === '--restore') {
    const result = restoreQaxbrowserLauncher({ wrapperPath })
    if (json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      process.stdout.write(
        `已恢复奇安信浏览器快捷方式：恢复备份 ${result.restoredFiles.length} 个，移除托管影子 ${result.removedShadowFiles.length} 个（已写入停用标记 ${result.disabledPath}）。\n`,
      )
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    runCli(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`integrate-qaxbrowser-launcher error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }
}
