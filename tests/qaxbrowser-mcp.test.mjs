import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  QaxBrowserController,
  TOOLS,
  createMessageHandler,
  defaultIsPidAlive,
  detectRunningBrowser,
  ensureLoopbackNoProxy,
  getCandidateProfileDirs,
  inspectLauncherIntegrationStatus,
  inspectSingletonLock,
  isQaxBrowserMainProcess,
  isZombieProcStatus,
  readDevToolsActivePort,
} from '../build/qaxbrowser-mcp/qaxbrowser-mcp.mjs'
import {
  mergeQaxIntoPatchText,
  seedQaxBrowserMcp,
} from '../build/qaxbrowser-mcp/seed-qaxbrowser-mcp.mjs'

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** Minimal RFC6455 server frame encoder (unmasked text frame). */
function encodeWsText(text) {
  const payload = Buffer.from(text, 'utf8')
  let header
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length])
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  return Buffer.concat([header, payload])
}

/** Minimal RFC6455 client frame decoder (masked frames from Node WebSocket). */
function decodeWsFrames(buffer) {
  const messages = []
  let offset = 0
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f
    const masked = (buffer[offset + 1] & 0x80) !== 0
    let len = buffer[offset + 1] & 0x7f
    let pos = offset + 2
    if (len === 126) {
      if (pos + 2 > buffer.length) break
      len = buffer.readUInt16BE(pos)
      pos += 2
    } else if (len === 127) {
      if (pos + 8 > buffer.length) break
      len = Number(buffer.readBigUInt64BE(pos))
      pos += 8
    }
    const maskLen = masked ? 4 : 0
    if (pos + maskLen + len > buffer.length) break
    const mask = masked ? buffer.subarray(pos, pos + 4) : null
    const data = Buffer.from(buffer.subarray(pos + maskLen, pos + maskLen + len))
    if (mask) {
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3]
    }
    messages.push({ opcode, text: data.toString('utf8') })
    offset = pos + maskLen + len
  }
  return { messages, remaining: buffer.subarray(offset) }
}

/** Start a local mock Chrome 102 CDP HTTP + WebSocket server. */
async function startMockChrome102Cdp() {
  const calls = []
  const tabs = [
    { id: 'TAB-1', type: 'page', title: '内网办公系统', url: 'http://oa.intranet.local/home' },
  ]
  const pageSockets = new Set()
  const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
  let port = 0

  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/json/version') {
      res.end(JSON.stringify({
        Browser: 'Chrome/102.0.5005.200',
        'Protocol-Version': '1.3',
        'User-Agent': 'Mozilla/5.0 (X11; Linux aarch64) Chrome/102.0.5005.200 Qaxbrowser',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock-browser`,
      }))
      return
    }
    if (req.url === '/json/list') {
      res.end(JSON.stringify(tabs.map(t => ({
        ...t,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.id}`,
      }))))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1').update(`${key}${WS_MAGIC}`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    const isPage = req.url?.startsWith('/devtools/page/')
    if (isPage) pageSockets.add(socket)
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const { messages, remaining } = decodeWsFrames(buf)
      buf = remaining
      for (const frame of messages) {
        if (frame.opcode === 0x8) {
          socket.end()
          return
        }
        if (frame.opcode !== 0x1) continue
        const msg = JSON.parse(frame.text)
        calls.push({ url: req.url, method: msg.method, params: msg.params })
        const reply = (result) => socket.write(encodeWsText(JSON.stringify({ id: msg.id, result })))

        if (msg.method === 'Target.createTarget') {
          const id = `TAB-${tabs.length + 1}`
          tabs.push({ id, type: 'page', title: 'New Tab', url: msg.params.url })
          reply({ targetId: id })
        } else if (msg.method === 'Target.activateTarget') {
          reply({})
        } else if (msg.method === 'Target.closeTarget') {
          const idx = tabs.findIndex(t => t.id === msg.params.targetId)
          if (idx >= 0) tabs.splice(idx, 1)
          reply({ success: true })
        } else if (msg.method === 'Page.navigate') {
          tabs[0].url = msg.params.url
          reply({ frameId: 'F1' })
          socket.write(encodeWsText(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 1 } })))
        } else if (msg.method === 'Page.getNavigationHistory') {
          reply({ currentIndex: 1, entries: [{ id: 10, url: 'http://oa.intranet.local/login' }, { id: 11, url: tabs[0].url }] })
        } else if (msg.method === 'Page.navigateToHistoryEntry') {
          reply({})
          socket.write(encodeWsText(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 2 } })))
        } else if (msg.method === 'Page.getLayoutMetrics') {
          reply({ cssContentSize: { width: 1280, height: 2400 } })
        } else if (msg.method === 'Page.captureScreenshot') {
          reply({ data: pngBase64 })
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = msg.params.expression ?? ''
          if (msg.params.returnByValue === false) {
            reply({ result: { type: 'object', objectId: 'OBJ-FILE-INPUT' } })
          } else if (expr.includes('__dshCdpRefs') && expr.includes('interactiveSelector')) {
            reply({
              result: {
                value: {
                  title: '内网办公系统',
                  url: tabs[0].url,
                  readyState: 'complete',
                  viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
                  text: '待办审批 3 条',
                  truncatedElements: false,
                  elements: [
                    { ref: 'e1', tag: 'input', type: 'text', label: '检索关键词', x: 200, y: 120, w: 180, h: 32 },
                    { ref: 'e2', tag: 'button', label: '提交审批', x: 420, y: 120, w: 96, h: 32, frame: 'mainFrame' },
                  ],
                },
              },
            })
          } else if (expr.includes('frameOffsetsForWindow')) {
            reply({ result: { value: { tag: 'button', type: '', x: 420, y: 120, width: 96, height: 32, disabled: false } } })
          } else if (expr.includes('selectedValue')) {
            reply({ result: { value: { selectedValue: 'dept-1', selectedLabel: '信息技术部' } } })
          } else if (expr.includes('scrollHeight')) {
            reply({ result: { value: { scrollX: 0, scrollY: 600, scrollHeight: 2400 } } })
          } else if (expr.includes('urlIncludes')) {
            reply({ result: { value: true } })
          } else if (expr.includes('readyState')) {
            reply({ result: { value: { title: '内网办公系统', url: tabs[0].url, readyState: 'complete' } } })
          } else {
            reply({ result: { value: { answer: 42 } } })
          }
        } else {
          reply({})
        }
      }
    })
    socket.on('close', () => pageSockets.delete(socket))
  })

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  port = server.address().port
  return {
    cdpUrl: `http://127.0.0.1:${port}`,
    calls,
    emitDialog: (dialog) => {
      for (const s of pageSockets) {
        s.write(encodeWsText(JSON.stringify({ method: 'Page.javascriptDialogOpening', params: dialog })))
      }
    },
    close: async () => {
      for (const s of pageSockets) s.destroy()
      await new Promise(resolveClose => server.close(resolveClose))
    },
  }
}

test('qaxbrowser MCP enforces loopback CDP URL by default and exposes complete Chrome-102 tool catalog', () => {
  assert.throws(() => new QaxBrowserController({ cdpUrl: 'http://192.168.1.50:9222' }), /non-loopback/)
  assert.ok(TOOLS.length >= 16)
  for (const tool of TOOLS) {
    assert.match(tool.name, /^browser_[a-z_]+$/)
    assert.equal(tool.inputSchema.type, 'object')
  }
  const launchTool = TOOLS.find(t => t.name === 'browser_launch')
  assert.ok(launchTool)
  assert.equal(launchTool.inputSchema.properties.restart.type, 'boolean')
  assert.match(launchTool.inputSchema.properties.restart.description, /confirmation/i)
  assert.match(launchTool.inputSchema.properties.isolated.description, /default false/i)
  assert.ok(TOOLS.some(t => t.name === 'browser_status'))
})

test('qaxbrowser MCP speaks JSON-RPC 2.0 and executes Chrome 102 CDP 1.3 tools end-to-end', async () => {
  const mock = await startMockChrome102Cdp()
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-qax-mcp-test-'))
  const uploadPath = join(scratch, 'report.docx')
  writeFileSync(uploadPath, 'fake docx')
  const controller = new QaxBrowserController({ cdpUrl: mock.cdpUrl })
  const handle = createMessageHandler(controller)
  try {
    // Notifications return null
    assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)

    const init = await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    })
    assert.equal(init.result.protocolVersion, '2025-03-26')
    assert.equal(init.result.serverInfo.name, 'dsh-qaxbrowser-mcp')
    assert.match(init.result.instructions, /real default profile/i)
    assert.match(init.result.instructions, /restart: true/)
    assert.match(init.result.instructions, /--restore-last-session/)

    const listed = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    assert.equal(listed.result.tools.length, TOOLS.length)

    const call = async (name, args = {}) => {
      const res = await handle({ jsonrpc: '2.0', id: Math.random(), method: 'tools/call', params: { name, arguments: args } })
      assert.ok(!res.error, `unexpected RPC error: ${JSON.stringify(res.error)}`)
      assert.ok(!res.result.isError, `unexpected tool error for ${name}: ${JSON.stringify(res.result)}`)
      return res.result
    }

    const status = JSON.parse((await call('browser_status')).content[0].text)
    assert.equal(status.connected, true)
    assert.equal(status.browser, 'Chrome/102.0.5005.200')
    assert.equal(status.protocolVersion, '1.3')

    const tabs = JSON.parse((await call('browser_list_tabs')).content[0].text)
    assert.equal(tabs.tabs.length, 1)
    assert.equal(tabs.tabs[0].title, '内网办公系统')

    const opened = JSON.parse((await call('browser_open_tab', { url: 'http://oa.intranet.local/tasks' })).content[0].text)
    assert.equal(opened.targetId, 'TAB-2')
    await call('browser_select_tab', { index: 1 })
    await call('browser_close_tab', { targetId: 'TAB-2' })

    const nav = JSON.parse((await call('browser_navigate', { url: 'http://oa.intranet.local/approve' })).content[0].text)
    assert.equal(nav.url, 'http://oa.intranet.local/approve')
    await call('browser_navigate', { action: 'back' })

    const snap = JSON.parse((await call('browser_snapshot')).content[0].text)
    assert.equal(snap.elements.length, 2)
    assert.equal(snap.elements[1].frame, 'mainFrame')

    await call('browser_click', { ref: 'e2' })
    assert.ok(mock.calls.some(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed' && c.params.x === 420 && c.params.y === 120))

    await call('browser_fill', { ref: 'e1', text: '麒麟测试公文', pressEnter: true })
    assert.ok(mock.calls.some(c => c.method === 'Input.insertText' && c.params.text === '麒麟测试公文'))

    const selected = JSON.parse((await call('browser_select', { selector: '#dept', label: '信息技术部' })).content[0].text)
    assert.equal(selected.selectedValue, 'dept-1')

    await call('browser_scroll', { direction: 'down', amount: 600 })
    await call('browser_upload_file', { selector: 'input[type="file"]', files: [uploadPath] })
    assert.ok(mock.calls.some(c => c.method === 'DOM.setFileInputFiles' && c.params.objectId === 'OBJ-FILE-INPUT' && c.params.files[0] === uploadPath))

    const shot = await call('browser_screenshot', { fullPage: true })
    assert.equal(shot.content[0].type, 'image')
    assert.equal(shot.content[0].mimeType, 'image/png')
    assert.ok(Buffer.from(shot.content[0].data, 'base64').subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])))

    mock.emitDialog({ type: 'confirm', message: '确认提交审批？', url: 'http://oa.intranet.local/approve' })
    await new Promise(resolveDelay => setTimeout(resolveDelay, 50))
    const handled = JSON.parse((await call('browser_handle_dialog', { accept: true })).content[0].text)
    assert.equal(handled.dialog.message, '确认提交审批？')
    assert.ok(mock.calls.some(c => c.method === 'Page.handleJavaScriptDialog' && c.params.accept === true))

    const evaluated = JSON.parse((await call('browser_eval', { expression: '({ answer: 42 })' })).content[0].text)
    assert.deepEqual(evaluated.value, { answer: 42 })

    // Unknown tool returns isError: true instead of crashing JSON-RPC
    const unknown = await handle({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } })
    assert.equal(unknown.result.isError, true)
  } finally {
    controller.closePageSession()
    await mock.close()
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('qaxbrowser MCP stdio entrypoint responds cleanly over stdin/stdout', () => {
  const script = fileURLToPath(new URL('../build/qaxbrowser-mcp/qaxbrowser-mcp.mjs', import.meta.url))
  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cli', version: '1' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
  ].join('\n') + '\n'
  const out = execFileSync(process.execPath, [script], { input, encoding: 'utf8', timeout: 10000 })
  const replies = out.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(replies.length, 3)
  assert.equal(replies[0].id, 1)
  assert.equal(replies[0].result.serverInfo.name, 'dsh-qaxbrowser-mcp')
  assert.deepEqual(replies[1].result, {})
  assert.equal(replies[2].result.tools.length, TOOLS.length)
})

test('seedQaxBrowserMcp seeds fresh, template, existing, and mcp-manager cordis.patch.yml safely once', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-qax-seed-test-'))
  try {
    // 1. Fresh home without cordis.patch.yml
    const home1 = join(scratch, 'home1')
    const res1 = seedQaxBrowserMcp({ dshHome: home1, command: '/usr/bin/dsh-qaxbrowser-mcp' })
    assert.equal(res1.seeded, true)
    const patch1 = readFileSync(join(home1, 'profiles/desktop/cordis.patch.yml'), 'utf8')
    assert.match(patch1, /^- id: mcp-manager$/m)
    assert.match(patch1, /command: "\/usr\/bin\/dsh-qaxbrowser-mcp"/)
    assert.ok(existsSync(join(home1, 'profiles/desktop/.kylin-qaxbrowser-seeded')))

    // 2. Respects user deletion once seeded (marker prevents re-adding)
    writeFileSync(join(home1, 'profiles/desktop/cordis.patch.yml'), '[]\n')
    const res1Again = seedQaxBrowserMcp({ dshHome: home1, command: '/usr/bin/dsh-qaxbrowser-mcp' })
    assert.equal(res1Again.seeded, false)
    assert.equal(res1Again.reason, 'already-seeded')
    assert.equal(readFileSync(join(home1, 'profiles/desktop/cordis.patch.yml'), 'utf8'), '[]\n')

    // 3. Upstream default commented empty template
    const mergedTemplate = mergeQaxIntoPatchText('# comment\n[]\n', '/usr/bin/dsh-qaxbrowser-mcp')
    assert.match(mergedTemplate, /^# comment\n- id: mcp-manager/m)

    // 4. Existing patch with other rows (no mcp-manager yet)
    const mergedOther = mergeQaxIntoPatchText('- id: webserver\n  config:\n    port: 0\n', '/usr/bin/dsh-qaxbrowser-mcp')
    assert.match(mergedOther, /^- id: webserver/m)
    assert.match(mergedOther, /^- id: mcp-manager/m)

    // 5. Existing mcp-manager with another server already configured
    const existingMcp = '- id: mcp-manager\n  config:\n    servers:\n      other:\n        transport: stdio\n        command: echo\n'
    const mergedExisting = mergeQaxIntoPatchText(existingMcp, '/usr/bin/dsh-qaxbrowser-mcp')
    assert.match(mergedExisting, /^\s+qaxbrowser:/m)
    assert.match(mergedExisting, /^\s+other:/m)

    // 6. Existing mcp-manager with empty servers: {}
    const mergedEmptyMap = mergeQaxIntoPatchText('- id: mcp-manager\n  config:\n    servers: {}\n', '/usr/bin/dsh-qaxbrowser-mcp')
    assert.doesNotMatch(mergedEmptyMap, /servers:\s*\{\}/)
    assert.match(mergedEmptyMap, /^\s+qaxbrowser:/m)

    // 7. Existing patch already containing qaxbrowser is untouched
    assert.equal(mergeQaxIntoPatchText(mergedExisting, '/usr/bin/dsh-qaxbrowser-mcp'), null)

    // 8. JSON-array patch format is supported
    const mergedJson = mergeQaxIntoPatchText('[{"id":"mcp-manager","config":{"servers":{"a":{"transport":"stdio","command":"echo"}}}}]', '/usr/bin/dsh-qaxbrowser-mcp')
    const parsedJson = JSON.parse(mergedJson)
    assert.equal(parsedJson[0].config.servers.a.command, 'echo')
    assert.equal(parsedJson[0].config.servers.qaxbrowser.command, '/usr/bin/dsh-qaxbrowser-mcp')

    // 9. DSH_KYLIN_SKIP_QAX_SEED=1 skips seeding
    const home2 = join(scratch, 'home2')
    const skipped = seedQaxBrowserMcp({ dshHome: home2, env: { DSH_KYLIN_SKIP_QAX_SEED: '1' } })
    assert.equal(skipped.seeded, false)
    assert.equal(skipped.reason, 'skipped-by-env')
    assert.equal(existsSync(join(home2, 'profiles/desktop/cordis.patch.yml')), false)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/** Helper creating an injectable mock fetch/WebSocket stack backed by an in-memory CDP mock. */
function createMockFetchForCdp({ port, tabs = [{ id: 'TAB-1', type: 'page', title: '内网门户', url: 'http://oa.local/' }], getReady = () => true }) {
  return async (url) => {
    const parsed = new URL(url)
    if (!getReady() || Number(parsed.port) !== port) {
      throw Object.assign(new Error(`connect ECONNREFUSED ${parsed.host}`), { code: 'ECONNREFUSED' })
    }
    if (parsed.pathname === '/json/version') {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          Browser: 'Chrome/102.0.5005.200',
          'Protocol-Version': '1.3',
          'User-Agent': 'Mozilla/5.0 Chrome/102.0.5005.200 Qaxbrowser',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
        }),
      }
    }
    if (parsed.pathname === '/json/list') {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => tabs.map(t => ({
          ...t,
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.id}`,
        })),
      }
    }
    return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({}) }
  }
}

test('DevToolsActivePort discovery finds active real profile port and excludes qaxbrowser-dsh-cdp', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-qax-discovery-'))
  try {
    const fakeHome = join(scratch, 'home')
    const realProfile = join(fakeHome, '.config', 'qaxbrowser-safe')
    const customQaxProfile = join(fakeHome, '.config', 'qax-enterprise')
    const isolatedProfile = join(fakeHome, '.config', 'qaxbrowser-dsh-cdp')
    mkdirSync(realProfile, { recursive: true })
    mkdirSync(customQaxProfile, { recursive: true })
    mkdirSync(isolatedProfile, { recursive: true })

    // Candidate dir discovery excludes qaxbrowser-dsh-cdp, honors DSH_QAX_PROFILE_DIR, and discovers *qax* dirs
    const explicitProfileDir = join(scratch, 'custom-profile-dir')
    const candidates = getCandidateProfileDirs({ homeDir: fakeHome, env: { DSH_QAX_PROFILE_DIR: explicitProfileDir } })
    assert.equal(candidates[0], explicitProfileDir)
    assert.ok(candidates.includes(realProfile))
    assert.ok(candidates.includes(customQaxProfile))
    assert.ok(!candidates.some(dir => dir.endsWith('qaxbrowser-dsh-cdp')))

    // Invalid DevToolsActivePort values are rejected
    const badProfile = join(scratch, 'bad-profile')
    mkdirSync(badProfile, { recursive: true })
    writeFileSync(join(badProfile, 'DevToolsActivePort'), '0\n/devtools/browser/bad\n')
    assert.equal(readDevToolsActivePort(badProfile), null)
    writeFileSync(join(badProfile, 'DevToolsActivePort'), '70000\n/devtools/browser/bad\n')
    assert.equal(readDevToolsActivePort(badProfile), null)
    writeFileSync(join(badProfile, 'DevToolsActivePort'), 'not-a-port\n')
    assert.equal(readDevToolsActivePort(badProfile), null)

    // Write live DevToolsActivePort in realProfile and isolatedProfile
    const discoveredPort = 19333
    writeFileSync(join(realProfile, 'DevToolsActivePort'), `${discoveredPort}\n/devtools/browser/real-id\n`)
    writeFileSync(join(isolatedProfile, 'DevToolsActivePort'), '19444\n/devtools/browser/iso-id\n')

    const parsed = readDevToolsActivePort(realProfile)
    assert.equal(parsed.port, discoveredPort)
    assert.equal(parsed.wsPath, '/devtools/browser/real-id')

    let spawnCount = 0
    const controller = new QaxBrowserController({
      cdpUrl: 'http://127.0.0.1:19222',
      explicitCdpUrl: false,
      homeDir: fakeHome,
      env: {},
      fetch: createMockFetchForCdp({ port: discoveredPort }),
      spawn: () => { spawnCount++; return { pid: 999, unref() {} } },
      detectRunningBrowser: () => ({ running: false, pids: [], processes: [], profileDir: null }),
    })

    const status = await controller.status()
    assert.equal(status.connected, true)
    assert.equal(status.cdpUrl, `http://127.0.0.1:${discoveredPort}`)
    assert.equal(status.port, discoveredPort)
    assert.equal(status.discoveredVia, 'DevToolsActivePort')
    assert.equal(status.profileDir, realProfile)

    const tabs = await controller.listTabs()
    assert.equal(tabs.tabs.length, 1)
    assert.equal(tabs.tabs[0].title, '内网门户')
    assert.equal(spawnCount, 0)

    // Explicit DSH_QAX_CDP_URL disables DevToolsActivePort fallback
    const strictController = new QaxBrowserController({
      cdpUrl: 'http://127.0.0.1:19222',
      explicitCdpUrl: true,
      homeDir: fakeHome,
      env: {},
      fetch: createMockFetchForCdp({ port: discoveredPort }),
      detectRunningBrowser: () => ({ running: false, pids: [], processes: [], profileDir: null }),
    })
    const strictStatus = await strictController.status()
    assert.equal(strictStatus.connected, false)
    assert.equal(strictStatus.discoveredVia, null)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('detectRunningBrowser matches main QiAnXin binaries via SingletonLock + proc while excluding helpers and MCP scripts', () => {
  // Positive matches
  assert.equal(isQaxBrowserMainProcess(['/usr/bin/qaxbrowser-safe-stable']), true)
  assert.equal(isQaxBrowserMainProcess(['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe', '--enable-crashpad']), true)
  assert.equal(isQaxBrowserMainProcess(['/usr/bin/qaxbrowser', 'http://oa.local']), true)
  assert.equal(isQaxBrowserMainProcess(['/opt/qianxin.com/qaxbrowser/qaxbrowser']), true)

  // Strictly excluded helper / child / MCP processes
  assert.equal(isQaxBrowserMainProcess(['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe', '--type=renderer']), false)
  assert.equal(isQaxBrowserMainProcess(['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe', '--type=gpu-process']), false)
  assert.equal(isQaxBrowserMainProcess(['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe', '--type=zygote']), false)
  assert.equal(isQaxBrowserMainProcess(['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe', '--type=utility']), false)
  assert.equal(isQaxBrowserMainProcess(['/bin/bash', '/usr/bin/qaxbrowser-dsh-debug']), false)
  assert.equal(isQaxBrowserMainProcess(['/bin/bash', '/usr/bin/dsh-qaxbrowser-mcp']), false)
  assert.equal(isQaxBrowserMainProcess(['/usr/bin/node', '/opt/dsh/qaxbrowser-mcp.mjs']), false)
  assert.equal(isQaxBrowserMainProcess(['/usr/bin/node', '/opt/dsh/seed-qaxbrowser-mcp.mjs']), false)
  assert.equal(isQaxBrowserMainProcess(['/usr/bin/node', '/opt/dsh/integrate-qaxbrowser-launcher.mjs', '--auto']), false)
  assert.equal(isQaxBrowserMainProcess(['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe', '--user-data-dir=/home/u/.config/qaxbrowser-dsh-cdp']), false)

  const scratch = mkdtempSync(join(tmpdir(), 'dsh-qax-lock-'))
  try {
    const profileDir = join(scratch, 'qaxbrowser-safe')
    mkdirSync(profileDir, { recursive: true })
    // Dangling SingletonLock symlink (just like real Chromium on Linux)
    symlinkSync('kylin-workstation-4242', join(profileDir, 'SingletonLock'))

    const lockLive = inspectSingletonLock(profileDir, {
      isPidAlive: pid => pid === 4242,
      readProcCmdline: pid => (pid === 4242 ? ['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe'] : null),
    })
    assert.equal(lockLive.alive, true)
    assert.equal(lockLive.pid, 4242)

    // PID reuse guard: if /proc/<pid>/cmdline belongs to another binary, lock is not treated as QiAnXin
    const lockReused = inspectSingletonLock(profileDir, {
      isPidAlive: pid => pid === 4242,
      readProcCmdline: () => ['/usr/sbin/sshd', '-D'],
    })
    assert.equal(lockReused.alive, false)

    const detected = detectRunningBrowser({
      profileDirs: [profileDir],
      isPidAlive: pid => pid === 4242,
      readProcCmdline: pid => (pid === 4242 ? ['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe'] : null),
      listProcesses: () => [
        { pid: 4242, argv: ['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe'] },
        { pid: 4243, argv: ['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe', '--type=renderer'] },
        { pid: 4244, argv: ['/usr/bin/node', '/opt/dsh/qaxbrowser-mcp.mjs'] },
        { pid: 4245, argv: ['/usr/bin/qaxbrowser'] },
      ],
    })
    assert.equal(detected.running, true)
    assert.deepEqual(detected.pids, [4242, 4245])
    assert.equal(detected.profileDir, profileDir)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('refuses silent isolated launch when QiAnXin is already running without CDP and reports launcher integration status', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-qax-running-'))
  try {
    const fakeHome = join(scratch, 'home')
    const appsDir = join(fakeHome, '.local', 'share', 'applications')
    const backupDir = join(fakeHome, '.local', 'share', 'dsh-qaxbrowser-backup')
    mkdirSync(appsDir, { recursive: true })
    writeFileSync(
      join(appsDir, 'qaxbrowser-safe-stable.desktop'),
      '# Managed by DeepSeek Harness Kylin (qaxbrowser-dsh-cdp)\n[Desktop Entry]\nExec=/usr/bin/qaxbrowser-dsh-debug %U\n',
    )

    let spawnCalls = 0
    const controller = new QaxBrowserController({
      cdpUrl: 'http://127.0.0.1:19222',
      autoLaunch: true,
      homeDir: fakeHome,
      env: {},
      profileDirs: [],
      fetch: createMockFetchForCdp({ port: 19222, getReady: () => false }),
      spawn: () => { spawnCalls++; return { pid: 100, unref() {} } },
      findBrowserExecutable: () => '/usr/bin/qaxbrowser-safe-stable',
      detectRunningBrowser: () => ({
        running: true,
        pids: [4242],
        processes: [{ pid: 4242, source: 'singleton-lock', profileDir: '/home/u/.config/qaxbrowser-safe' }],
        profileDir: '/home/u/.config/qaxbrowser-safe',
      }),
    })

    // status reports runningWithoutCdp + integrated launcher status
    const status = await controller.status()
    assert.equal(status.connected, false)
    assert.equal(status.runningWithoutCdp, true)
    assert.deepEqual(status.runningBrowser.pids, [4242])
    assert.equal(status.runningBrowser.profileDir, '/home/u/.config/qaxbrowser-safe')
    assert.equal(status.launcherIntegration.integrated, true)
    assert.equal(status.launcherIntegration.disabled, false)
    assert.equal(status.launcherIntegration.managedDesktopFiles.length, 1)

    // Writing .disabled marker flips integration status to disabled
    mkdirSync(backupDir, { recursive: true })
    writeFileSync(join(backupDir, '.disabled'), '1\n')
    const disabledStatus = inspectLauncherIntegrationStatus({ homeDir: fakeHome, env: {} })
    assert.equal(disabledStatus.integrated, false)
    assert.equal(disabledStatus.disabled, true)
    assert.equal(disabledStatus.disabledMarkerExists, true)

    // None of listTabs / snapshot / openTab / launch(default) may silently spawn an isolated browser
    const expectedPattern = /restart: true.*--restore-last-session.*isolated: true.*qaxbrowser-dsh-debug --enable-default/su
    await assert.rejects(() => controller.listTabs(), expectedPattern)
    await assert.rejects(() => controller.snapshot(), expectedPattern)
    await assert.rejects(() => controller.openTab({ url: 'http://oa.local' }), expectedPattern)
    await assert.rejects(() => controller.launch(), expectedPattern)
    assert.equal(spawnCalls, 0)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('auto-launches REAL default profile (no --user-data-dir, no --remote-allow-origins) when no QiAnXin Browser is running', async () => {
  let cdpReady = false
  const spawned = []
  const controller = new QaxBrowserController({
    cdpUrl: 'http://127.0.0.1:19222',
    autoLaunch: true,
    profileDirs: [],
    pollIntervalMs: 15,
    fetch: createMockFetchForCdp({ port: 19222, getReady: () => cdpReady }),
    findBrowserExecutable: () => '/usr/bin/qaxbrowser-safe-stable',
    detectRunningBrowser: () => ({ running: false, pids: [], processes: [], profileDir: null }),
    spawn: (executable, args) => {
      spawned.push({ executable, args })
      cdpReady = true
      return { pid: 8888, unref() {} }
    },
  })

  const tabs = await controller.listTabs()
  assert.equal(tabs.tabs.length, 1)
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].executable, '/usr/bin/qaxbrowser-safe-stable')
  assert.ok(spawned[0].args.includes('--remote-debugging-address=127.0.0.1'))
  assert.ok(spawned[0].args.includes('--remote-debugging-port=19222'))
  assert.ok(!spawned[0].args.some(a => a.startsWith('--user-data-dir=')))
  assert.ok(!spawned[0].args.some(a => a.startsWith('--remote-allow-origins')))
})

test('browser_launch({ restart: true }) sends SIGTERM only, waits for SingletonLock release, and relaunches default profile with --restore-last-session', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-qax-restart-'))
  try {
    const profileDir = join(scratch, 'qaxbrowser-safe')
    mkdirSync(profileDir, { recursive: true })
    const lockPath = join(profileDir, 'SingletonLock')
    symlinkSync('kylin-host-5555', lockPath)

    let browserAlive = true
    let cdpReady = false
    const signals = []
    const spawned = []

    const controller = new QaxBrowserController({
      cdpUrl: 'http://127.0.0.1:19222',
      profileDirs: [profileDir],
      pollIntervalMs: 15,
      fetch: createMockFetchForCdp({ port: 19222, getReady: () => cdpReady }),
      findBrowserExecutable: () => '/usr/bin/qaxbrowser-safe-stable',
      isPidAlive: pid => pid === 5555 && browserAlive,
      readProcCmdline: pid => (pid === 5555 && browserAlive ? ['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe'] : null),
      listProcesses: () => (browserAlive ? [{ pid: 5555, argv: ['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe'] }] : []),
      kill: (pid, signal) => {
        if (signal === 0) {
          if (pid === 5555 && browserAlive) return
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
        }
        signals.push({ pid, signal })
        if (pid === 5555 && signal === 'SIGTERM') {
          setTimeout(() => {
            browserAlive = false
            try { unlinkSync(lockPath) } catch {}
          }, 25)
        }
      },
      spawn: (executable, args) => {
        spawned.push({ executable, args })
        cdpReady = true
        return { pid: 5556, unref() {} }
      },
    })

    const res = await controller.launch({ restart: true, shutdownTimeoutMs: 2000 })
    assert.equal(res.launched, true)
    assert.equal(res.restarted, true)
    assert.equal(res.isolated, false)
    assert.equal(res.userDataDir, '(default browser profile)')

    assert.deepEqual(signals, [{ pid: 5555, signal: 'SIGTERM' }])
    assert.ok(!signals.some(s => s.signal === 'SIGKILL' || s.signal === 9))
    assert.equal(spawned.length, 1)
    assert.ok(spawned[0].args.includes('--remote-debugging-address=127.0.0.1'))
    assert.ok(spawned[0].args.includes('--remote-debugging-port=19222'))
    assert.ok(spawned[0].args.includes('--restore-last-session'))
    assert.ok(!spawned[0].args.some(a => a.startsWith('--user-data-dir=')))
    assert.ok(!spawned[0].args.some(a => a.startsWith('--remote-allow-origins')))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('browser_launch({ restart: true }) aborts cleanly without SIGKILL when shutdown times out (e.g. beforeunload dialog)', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-qax-timeout-'))
  try {
    const profileDir = join(scratch, 'qaxbrowser-safe')
    mkdirSync(profileDir, { recursive: true })
    symlinkSync('kylin-host-6666', join(profileDir, 'SingletonLock'))

    const signals = []
    let spawnCalls = 0
    const controller = new QaxBrowserController({
      cdpUrl: 'http://127.0.0.1:19222',
      profileDirs: [profileDir],
      pollIntervalMs: 15,
      fetch: createMockFetchForCdp({ port: 19222, getReady: () => false }),
      findBrowserExecutable: () => '/usr/bin/qaxbrowser-safe-stable',
      isPidAlive: pid => pid === 6666,
      readProcCmdline: pid => (pid === 6666 ? ['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe'] : null),
      listProcesses: () => [{ pid: 6666, argv: ['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe'] }],
      kill: (pid, signal) => {
        if (signal === 0) return
        signals.push({ pid, signal })
      },
      spawn: () => { spawnCalls++; return { pid: 9999, unref() {} } },
    })

    await assert.rejects(
      () => controller.launch({ restart: true, shutdownTimeoutMs: 120 }),
      /SIGTERM.*SIGKILL/u,
    )
    assert.deepEqual(signals, [{ pid: 6666, signal: 'SIGTERM' }])
    assert.ok(!signals.some(s => s.signal === 'SIGKILL' || s.signal === 9))
    assert.equal(spawnCalls, 0)

    // Also aborts if PID exits after SIGTERM but SingletonLock is not released before timeout
    let pid6666Alive = true
    const lockSignals = []
    let lockSpawnCalls = 0
    const lockTimeoutController = new QaxBrowserController({
      cdpUrl: 'http://127.0.0.1:19222',
      profileDirs: [profileDir],
      pollIntervalMs: 15,
      fetch: createMockFetchForCdp({ port: 19222, getReady: () => false }),
      findBrowserExecutable: () => '/usr/bin/qaxbrowser-safe-stable',
      isPidAlive: pid => pid === 6666 && pid6666Alive,
      readProcCmdline: pid => (pid === 6666 && pid6666Alive ? ['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe'] : null),
      listProcesses: () => (pid6666Alive ? [{ pid: 6666, argv: ['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe'] }] : []),
      kill: (pid, signal) => {
        if (signal === 0) {
          if (pid === 6666 && pid6666Alive) return
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
        }
        lockSignals.push({ pid, signal })
        if (pid === 6666 && signal === 'SIGTERM') pid6666Alive = false
      },
      spawn: () => { lockSpawnCalls++; return { pid: 9999, unref() {} } },
    })
    await assert.rejects(
      () => lockTimeoutController.launch({ restart: true, shutdownTimeoutMs: 100 }),
      /SingletonLock/u,
    )
    assert.deepEqual(lockSignals, [{ pid: 6666, signal: 'SIGTERM' }])
    assert.equal(lockSpawnCalls, 0)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('browser_launch({ isolated: true }) supports explicit opt-in without killing running browser or passing --remote-allow-origins', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-qax-isolated-'))
  try {
    const fakeHome = join(scratch, 'home')
    let cdpReady = false
    const signals = []
    const spawned = []

    const controller = new QaxBrowserController({
      cdpUrl: 'http://127.0.0.1:19222',
      homeDir: fakeHome,
      env: {},
      profileDirs: [],
      pollIntervalMs: 15,
      fetch: createMockFetchForCdp({ port: 19222, getReady: () => cdpReady }),
      findBrowserExecutable: () => '/usr/bin/qaxbrowser-safe-stable',
      detectRunningBrowser: () => ({ running: true, pids: [7777], processes: [{ pid: 7777 }], profileDir: '/home/u/.config/qaxbrowser-safe' }),
      kill: (pid, signal) => { signals.push({ pid, signal }) },
      spawn: (executable, args) => {
        spawned.push({ executable, args })
        cdpReady = true
        return { pid: 7778, unref() {} }
      },
    })

    const res = await controller.launch({ isolated: true })
    assert.equal(res.launched, true)
    assert.equal(res.isolated, true)
    assert.equal(res.restarted, false)
    assert.equal(res.userDataDir, join(fakeHome, '.config', 'qaxbrowser-dsh-cdp'))
    assert.equal(signals.length, 0)
    assert.equal(spawned.length, 1)
    assert.ok(spawned[0].args.includes('--remote-debugging-address=127.0.0.1'))
    assert.ok(spawned[0].args.includes('--remote-debugging-port=19222'))
    assert.ok(spawned[0].args.includes(`--user-data-dir=${join(fakeHome, '.config', 'qaxbrowser-dsh-cdp')}`))
    assert.ok(!spawned[0].args.some(a => a.startsWith('--remote-allow-origins')))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('defaultIsPidAlive and detectRunningBrowser reject cross-UID EPERM and Linux zombie (State: Z) processes', async () => {
  const epermKill = () => {
    throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' })
  }
  const okKill = () => {}

  assert.equal(defaultIsPidAlive(4242, epermKill), false)
  assert.equal(isZombieProcStatus('Name:\tqaxbrowser-safe\nState:\tZ (zombie)\n'), true)
  assert.equal(isZombieProcStatus('Name:\tqaxbrowser-safe\nState:\tS (sleeping)\n'), false)
  assert.equal(
    defaultIsPidAlive(4243, okKill, { readProcStatus: () => 'Name:\tqaxbrowser-safe\nState:\tZ (zombie)\n' }),
    false,
  )
  assert.equal(
    defaultIsPidAlive(4244, okKill, { readProcStatus: () => 'Name:\tqaxbrowser-safe\nState:\tS (sleeping)\n' }),
    true,
  )

  const scratch = mkdtempSync(join(tmpdir(), 'dsh-qax-zombie-eperm-'))
  try {
    // 1. Stale SingletonLock whose PID was reused by another UID (EPERM) with unreadable /proc/<pid>/cmdline (hidepid)
    const epermProfile = join(scratch, 'profile-eperm')
    mkdirSync(epermProfile, { recursive: true })
    symlinkSync('kylin-host-4242', join(epermProfile, 'SingletonLock'))

    const epermLock = inspectSingletonLock(epermProfile, {
      kill: epermKill,
      readProcCmdline: () => null,
    })
    assert.equal(epermLock.alive, false)
    const epermDetected = detectRunningBrowser({
      profileDirs: [epermProfile],
      kill: epermKill,
      readProcCmdline: () => null,
      listProcesses: () => [],
    })
    assert.equal(epermDetected.running, false)
    assert.deepEqual(epermDetected.pids, [])

    // 2. Stale SingletonLock pointing to a Linux zombie (kill(pid, 0) succeeds, /proc/<pid>/cmdline is empty, State: Z)
    const zombieProfile = join(scratch, 'profile-zombie')
    mkdirSync(zombieProfile, { recursive: true })
    const zombieLockPath = join(zombieProfile, 'SingletonLock')
    symlinkSync('kylin-host-4243', zombieLockPath)

    const zombieLock = inspectSingletonLock(zombieProfile, {
      kill: okKill,
      readProcCmdline: () => null,
      readProcStatus: () => 'Name:\tqaxbrowser-safe\nUmask:\t0022\nState:\tZ (zombie)\n',
    })
    assert.equal(zombieLock.alive, false)
    const zombieDetected = detectRunningBrowser({
      profileDirs: [zombieProfile],
      kill: okKill,
      readProcCmdline: () => null,
      readProcStatus: () => 'Name:\tqaxbrowser-safe\nState:\tZ (zombie)\n',
      listProcesses: () => [],
    })
    assert.equal(zombieDetected.running, false)

    // 3. Restart succeeds when browser transitions to a zombie (kill(pid, 0) still succeeds) and unlinks SingletonLock
    const restartProfile = join(scratch, 'profile-restart-zombie')
    mkdirSync(restartProfile, { recursive: true })
    const restartLockPath = join(restartProfile, 'SingletonLock')
    symlinkSync('kylin-host-5555', restartLockPath)

    let procState = 'S (sleeping)'
    let cdpReady = false
    const signals = []
    const spawned = []
    const controller = new QaxBrowserController({
      cdpUrl: 'http://127.0.0.1:19222',
      profileDirs: [restartProfile],
      pollIntervalMs: 15,
      fetch: createMockFetchForCdp({ port: 19222, getReady: () => cdpReady }),
      findBrowserExecutable: () => '/usr/bin/qaxbrowser-safe-stable',
      readProcCmdline: pid => (pid === 5555 && procState.startsWith('S') ? ['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe'] : null),
      readProcStatus: pid => (pid === 5555 ? `Name:\tqaxbrowser-safe\nState:\t${procState}\n` : null),
      listProcesses: () => (procState.startsWith('S') ? [{ pid: 5555, argv: ['/opt/qianxin.com/qaxbrowser/qaxbrowser-safe'] }] : []),
      kill: (pid, signal) => {
        if (signal === 0) return // Zombie still responds OK to kill(pid, 0) on Linux
        signals.push({ pid, signal })
        if (pid === 5555 && signal === 'SIGTERM') {
          setTimeout(() => {
            procState = 'Z (zombie)'
            try { unlinkSync(restartLockPath) } catch {}
          }, 20)
        }
      },
      spawn: (executable, args) => {
        spawned.push({ executable, args })
        cdpReady = true
        return { pid: 5556, unref() {} }
      },
    })

    const res = await controller.launch({ restart: true, shutdownTimeoutMs: 1000 })
    assert.equal(res.launched, true)
    assert.equal(res.restarted, true)
    assert.deepEqual(signals, [{ pid: 5555, signal: 'SIGTERM' }])
    assert.equal(spawned.length, 1)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('NODE_USE_ENV_PROXY=1 bypasses HTTP_PROXY for loopback CDP fetch and WebSocket even when no_proxy="" while preserving spawned browser env', async () => {
  // Unit tests for ensureLoopbackNoProxy
  const envWithEmptyLower = {
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: 'oa.intranet',
    no_proxy: '',
  }
  assert.equal(ensureLoopbackNoProxy(envWithEmptyLower), true)
  assert.equal(envWithEmptyLower.NO_PROXY, 'oa.intranet,127.0.0.1,localhost,::1')
  assert.equal(envWithEmptyLower.no_proxy, '127.0.0.1,localhost,::1')

  const envWithoutLower = { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:1' }
  assert.equal(ensureLoopbackNoProxy(envWithoutLower), true)
  assert.equal(envWithoutLower.NO_PROXY, '127.0.0.1,localhost,::1')
  assert.equal(Object.prototype.hasOwnProperty.call(envWithoutLower, 'no_proxy'), false)

  const envRemoteAllowed = { NODE_USE_ENV_PROXY: '1', DSH_QAX_ALLOW_REMOTE_CDP: '1', no_proxy: '' }
  assert.equal(ensureLoopbackNoProxy(envRemoteAllowed), false)
  assert.equal(envRemoteAllowed.no_proxy, '')

  // End-to-end stdio subprocess regression test with live mock CDP server and dead proxy
  const mock = await startMockChrome102Cdp()
  const mockPort = new URL(mock.cdpUrl).port
  const script = fileURLToPath(new URL('../build/qaxbrowser-mcp/qaxbrowser-mcp.mjs', import.meta.url))
  const execFileAsync = promisify(execFile)
  try {
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'proxy-test', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_status', arguments: {} } }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } }),
    ].join('\n') + '\n'

    const child = execFileAsync(process.execPath, [script], {
      encoding: 'utf8',
      timeout: 15000,
      env: {
        ...process.env,
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: 'http://127.0.0.1:1',
        http_proxy: 'http://127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1',
        https_proxy: 'http://127.0.0.1:1',
        NO_PROXY: 'oa.intranet',
        no_proxy: '',
        DSH_QAX_CDP_PORT: mockPort,
      },
    })
    child.child.stdin.end(input)
    const { stdout } = await child
    const replies = stdout.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(replies.length, 3)

    assert.equal(replies[1].result.isError, undefined)
    const status = JSON.parse(replies[1].result.content[0].text)
    assert.equal(status.connected, true)
    assert.equal(status.browser, 'Chrome/102.0.5005.200')

    assert.equal(replies[2].result.isError, undefined)
    const snap = JSON.parse(replies[2].result.content[0].text)
    assert.equal(snap.title, '内网办公系统')
    assert.equal(snap.elements.length, 2)

    // Verify controller snapshots original proxy env for spawned browsers
    const spawnedEnvs = []
    let ready = false
    const controller = new QaxBrowserController({
      cdpUrl: 'http://127.0.0.1:19222',
      profileDirs: [],
      pollIntervalMs: 15,
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: 'http://proxy.intranet.local:8080',
        NO_PROXY: 'oa.intranet',
        no_proxy: '',
      },
      fetch: createMockFetchForCdp({ port: 19222, getReady: () => ready }),
      findBrowserExecutable: () => '/usr/bin/qaxbrowser-safe-stable',
      detectRunningBrowser: () => ({ running: false, pids: [], processes: [], profileDir: null }),
      spawn: (_exe, _args, opts) => {
        spawnedEnvs.push(opts.env)
        ready = true
        return { pid: 9001, unref() {} }
      },
    })
    await controller.launch()
    assert.equal(spawnedEnvs.length, 1)
    assert.equal(spawnedEnvs[0].HTTP_PROXY, 'http://proxy.intranet.local:8080')
    assert.equal(spawnedEnvs[0].NO_PROXY, 'oa.intranet')
    assert.equal(spawnedEnvs[0].no_proxy, '')
  } finally {
    await mock.close()
  }
})
