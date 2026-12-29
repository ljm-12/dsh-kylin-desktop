#!/usr/bin/env node
/**
 * One-time, non-destructive seeder that pre-registers the bundled offline QiAnXin
 * Chrome-102 CDP MCP server (`qaxbrowser`) in the Desktop profile's cordis.patch.yml.
 *
 * Writes a `.kylin-qaxbrowser-seeded` marker inside the profile directory after the
 * first run so user edits (disabling or removing `qaxbrowser` in Settings) are always respected.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const MARKER_FILENAME = '.kylin-qaxbrowser-seeded'
const PATCH_FILENAME = 'cordis.patch.yml'

function resolveDshHome(env = process.env) {
  const configured = env.DSH_HOME?.trim()
  if (configured) return resolve(configured)
  return join(homedir(), '.dsh')
}

function buildQaxServerConfig(command) {
  return {
    transport: 'stdio',
    command,
    args: [],
  }
}

function yamlQuote(value) {
  return JSON.stringify(String(value))
}

function buildServerBlock(indent, command) {
  return [
    `${indent}qaxbrowser:`,
    `${indent}  transport: stdio`,
    `${indent}  command: ${yamlQuote(command)}`,
    `${indent}  args: []`,
  ].join('\n')
}

function buildManagerEntry(command) {
  return [
    '- id: mcp-manager',
    '  config:',
    '    servers:',
    buildServerBlock('      ', command),
  ].join('\n')
}

/** Merge `qaxbrowser` into an existing cordis.patch.yml string, or return null if unsafe/already present. */
export function mergeQaxIntoPatchText(rawText, command) {
  const trimmed = rawText.trim()
  // Empty file or upstream default template containing only comments and `[]`.
  const uncommented = rawText
    .split('\n')
    .filter(line => !/^\s*#/u.test(line))
    .join('\n')
    .trim()

  if (!uncommented || uncommented === '[]') {
    const header = rawText
      .split('\n')
      .filter(line => /^\s*#/u.test(line))
      .join('\n')
    return `${header ? `${header}\n` : ''}${buildManagerEntry(command)}\n`
  }

  // Already configured under any key mentioning qaxbrowser or dsh-qaxbrowser-mcp.
  if (/(?:^|\s)qaxbrowser\s*:|"qaxbrowser"\s*:|dsh-qaxbrowser-mcp/mu.test(rawText)) {
    return null
  }

  // JSON-encoded YAML array (used by some automated tests / tools).
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (!Array.isArray(parsed)) return null
      const existing = parsed.find(entry => entry && typeof entry === 'object' && entry.id === 'mcp-manager')
      if (existing) {
        existing.config = existing.config && typeof existing.config === 'object' ? existing.config : {}
        existing.config.servers = existing.config.servers && typeof existing.config.servers === 'object' ? existing.config.servers : {}
        if (!existing.config.servers.qaxbrowser) {
          existing.config.servers.qaxbrowser = buildQaxServerConfig(command)
        }
      } else {
        parsed.push({
          id: 'mcp-manager',
          config: { servers: { qaxbrowser: buildQaxServerConfig(command) } },
        })
      }
      return `${JSON.stringify(parsed, null, 2)}\n`
    } catch {
      return null
    }
  }

  // Standard top-level YAML sequence (`- ...`).
  if (!/^\s*-\s+/mu.test(uncommented)) return null

  const lines = rawText.split('\n')
  const managerIndex = lines.findIndex(line => /^-\s+id:\s*['"]?mcp-manager['"]?\s*$/u.test(line))
  if (managerIndex === -1) {
    const suffix = rawText.endsWith('\n') ? '' : '\n'
    return `${rawText}${suffix}${buildManagerEntry(command)}\n`
  }

  // Locate the extent of the `- id: mcp-manager` item (until next top-level `- ` item).
  let managerEnd = lines.length
  for (let i = managerIndex + 1; i < lines.length; i++) {
    if (/^-\s+/u.test(lines[i])) {
      managerEnd = i
      break
    }
  }

  // Look for `servers:` inside the `mcp-manager` item.
  for (let i = managerIndex + 1; i < managerEnd; i++) {
    const emptyMap = lines[i].match(/^(\s*)servers:\s*\{\s*\}\s*$/u)
    if (emptyMap) {
      const childIndent = `${emptyMap[1]}  `
      lines.splice(i, 1, `${emptyMap[1]}servers:`, buildServerBlock(childIndent, command))
      return `${lines.join('\n').replace(/\n*$/u, '')}\n`
    }
    const blockMap = lines[i].match(/^(\s*)servers:\s*$/u)
    if (blockMap) {
      let childIndent = `${blockMap[1]}  `
      for (let j = i + 1; j < managerEnd; j++) {
        if (lines[j].trim() === '' || /^\s*#/u.test(lines[j])) continue
        const nextMatch = lines[j].match(/^(\s+)/u)
        if (nextMatch && nextMatch[1].length > blockMap[1].length) {
          childIndent = nextMatch[1]
        }
        break
      }
      lines.splice(i + 1, 0, buildServerBlock(childIndent, command))
      return `${lines.join('\n').replace(/\n*$/u, '')}\n`
    }
  }

  // `mcp-manager` exists without a `servers:` key; look for `config:`.
  for (let i = managerIndex + 1; i < managerEnd; i++) {
    const emptyConfig = lines[i].match(/^(\s*)config:\s*\{\s*\}\s*$/u)
    if (emptyConfig) {
      const serversIndent = `${emptyConfig[1]}  `
      lines.splice(i, 1, `${emptyConfig[1]}config:`, `${serversIndent}servers:`, buildServerBlock(`${serversIndent}  `, command))
      return `${lines.join('\n').replace(/\n*$/u, '')}\n`
    }
    const blockConfig = lines[i].match(/^(\s*)config:\s*$/u)
    if (blockConfig) {
      const serversIndent = `${blockConfig[1]}  `
      lines.splice(i + 1, 0, `${serversIndent}servers:`, buildServerBlock(`${serversIndent}  `, command))
      return `${lines.join('\n').replace(/\n*$/u, '')}\n`
    }
  }

  // `mcp-manager` has no `config:` line yet (e.g. only `id: mcp-manager`).
  lines.splice(managerIndex + 1, 0, '  config:', '    servers:', buildServerBlock('      ', command))
  return `${lines.join('\n').replace(/\n*$/u, '')}\n`
}

export function seedQaxBrowserMcp(options = {}) {
  const env = options.env ?? process.env
  if (env.DSH_KYLIN_SKIP_QAX_SEED === '1') return { seeded: false, reason: 'skipped-by-env' }
  const dshHome = options.dshHome ?? resolveDshHome(env)
  const profileDir = join(dshHome, 'profiles', 'desktop')
  const markerPath = join(profileDir, MARKER_FILENAME)
  if (existsSync(markerPath)) return { seeded: false, reason: 'already-seeded' }

  const command = options.command ?? '/usr/bin/dsh-qaxbrowser-mcp'
  const patchPath = join(profileDir, PATCH_FILENAME)
  mkdirSync(dirname(patchPath), { recursive: true })

  const existing = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  const updated = mergeQaxIntoPatchText(existing, command)
  if (updated !== null) {
    writeFileSync(patchPath, updated, { mode: 0o600 })
  }
  writeFileSync(markerPath, `seeded=${new Date().toISOString()}\ncommand=${command}\n`, { mode: 0o600 })
  return { seeded: updated !== null, patchPath, command }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const command = process.argv[2] || (existsSync('/usr/bin/dsh-qaxbrowser-mcp') ? '/usr/bin/dsh-qaxbrowser-mcp' : undefined)
  try {
    seedQaxBrowserMcp({ command })
  } catch (error) {
    process.stderr.write(`qaxbrowser-mcp seed warning: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}
