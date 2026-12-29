import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  QaxBrowserController,
  TOOLS,
  createMessageHandler,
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
