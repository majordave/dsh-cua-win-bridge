import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { extractAppNameFromPrompt } from '../lib/app-icon.js'
import { buildUserQuestionsFromElicitation, handleElicitationRequest } from '../lib/elicitation.js'
import { apply } from '../lib/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

function createMockServerScript() {
  const path = join(tmpdir(), `mock-cua-mcp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`)
  const code = `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
let clientCaps = null
let pendingElicit = new Map()
let eid = 100
let state = { counter: 0 }
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')

rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.id !== undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error')) && !msg.method) {
    const cb = pendingElicit.get(msg.id)
    if (cb) { pendingElicit.delete(msg.id); cb(msg) }
    return
  }
  if (msg.method === 'initialize') {
    clientCaps = msg.params?.capabilities ?? {}
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-cua-mcp', version: '0.1.0' } } })
    return
  }
  if (msg.method === 'notifications/initialized') return
  if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'cua_get_api_reference' }, { name: 'cua_run_code' }, { name: 'cua_reset' }] } })
    return
  }
  if (msg.method === 'tools/call') {
    if (msg.params?.name === 'cua_get_api_reference') {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'caps=' + JSON.stringify(clientCaps) }] } })
      return
    }
    if (msg.params?.name === 'cua_run_code') {
      state.counter++
      const reqId = eid++
      pendingElicit.set(reqId, (resp) => {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ counter: state.counter, elicitResult: resp.result }) }]
          }
        })
      })
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'elicitation/create',
        params: {
          mode: 'form',
          message: 'Allow computer use to launch if needed, read, capture, and control Notepad?\\n\\nOnce allowed, the agent can view and operate this app.',
          requestedSchema: {
            type: 'object',
            properties: {
              decision: {
                type: 'string',
                title: 'Decision',
                enum: ['Allow for this session', 'Deny', 'Always allow', 'Always deny']
              }
            },
            required: ['decision']
          }
        }
      })
    }
  }
})
`
  writeFileSync(path, code, 'utf8')
  return path
}

test('extractAppNameFromPrompt extracts app display names and ignores system input', () => {
  assert.equal(
    extractAppNameFromPrompt('Allow computer use to launch if needed, read, capture, and control Notepad?'),
    'Notepad',
  )
  assert.equal(
    extractAppNameFromPrompt('Allow computer use to control Microsoft Edge?'),
    'Microsoft Edge',
  )
  assert.equal(
    extractAppNameFromPrompt('Allow computer use to control the system mouse and keyboard?'),
    undefined,
  )
})

test('buildUserQuestionsFromElicitation emits cua-app-access with subject, icon, display, and remember', () => {
  const built = buildUserQuestionsFromElicitation(
    {
      mode: 'form',
      message: 'Allow computer use to launch if needed, read, capture, and control Notepad?\n\nScope details here.',
      requestedSchema: {
        type: 'object',
        properties: {
          decision: {
            type: 'string',
            title: 'Decision',
            enum: ['Allow for this session', 'Deny', 'Always allow', 'Always deny'],
          },
        },
        required: ['decision'],
      },
    },
    { subject: { name: 'Notepad', icon: 'data:image/png;base64,AAA=' } },
  )
  assert.equal(built.error, undefined)
  assert.equal(built.appName, 'Notepad')
  assert.equal(built.questions.length, 1)
  const q = built.questions[0]
  assert.equal(q.id, 'cua-app-access')
  assert.equal(q.intent.kind, 'approval')
  assert.deepEqual(q.intent.subject, { name: 'Notepad', icon: 'data:image/png;base64,AAA=' })
  assert.deepEqual(q.intent.remember, { approve: 'Always allow', reject: 'Always deny' })
  assert.equal(q.intent.display.approve.es, 'Permitir')
  assert.deepEqual(
    built.mapAnswer({ answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] }),
    { action: 'accept', content: { decision: 'Allow for this session' } },
  )
  assert.deepEqual(
    built.mapAnswer({ answers: [{ id: 'cua-app-access', selected: ['Always deny'] }] }),
    { action: 'accept', content: { decision: 'Always deny' } },
  )
})

test('handleElicitationRequest classifies system input as cua-system-input and omits wait/timeout', async () => {
  let seenRequest = null
  const res = await handleElicitationRequest({
    userQuestions: {
      async ask(req) {
        seenRequest = req
        const err = new Error('cancelled')
        err.code = 'ASK_CANCELLED'
        throw err
      },
    },
    agent: { id: 'a1' },
    params: {
      mode: 'form',
      message: 'Allow computer use to control the system mouse and keyboard?',
      requestedSchema: {
        type: 'object',
        properties: { decision: { type: 'string', enum: ['Allow for this session', 'Deny'] } },
        required: ['decision'],
      },
    },
  })
  assert.equal('wait' in seenRequest, false)
  assert.equal('timeoutMs' in seenRequest, false)
  assert.equal('timeout' in seenRequest, false)
  assert.equal(seenRequest.questions[0].id, 'cua-system-input')
  assert.equal(seenRequest.questions[0].intent.subject, undefined)
  assert.deepEqual(res, { action: 'cancel' })
})

test('client.js registers conversation.composer slot and delegates to conversation.approval.card', () => {
  const src = readFileSync(join(__dirname, '..', 'lib', 'client.js'), 'utf8')
  let loaded = null
  vm.runInNewContext(src, {
    window: {
      __ModuleLoader__: {
        load(spec) {
          loaded = spec
        },
      },
    },
  })
  assert.equal(loaded.id, 'dsh-cua-win-bridge')
  const mod = loaded.factory(() => ({}))
  assert.deepEqual(Array.from(mod.inject), ['slots', 'locale'])

  let registered = null
  let Component = null
  mod.apply({
    locale: { resolveText: (t) => t.es ?? t.en },
    slots: {
      inject(slotName, fn) {
        assert.equal(slotName, 'conversation.composer')
        fn()
      },
      register(opts, comp) {
        registered = opts
        Component = comp
      },
    },
  })

  const answered = []
  const pending = {
    kind: 'question',
    key: 'req-1',
    snapshot: () => ({ channel: 'live', closed: false }),
    answer: (payload) => answered.push(payload),
    questions: [
      {
        id: 'cua-app-access',
        question: 'Allow?',
        detail: 'Detail',
        intent: {
          kind: 'approval',
          approve: 'Allow for this session',
          reject: 'Deny',
          remember: { approve: 'Always allow', reject: 'Always deny' },
          subject: { name: 'Notepad', icon: 'data:image/png;base64,AAA=' },
          display: {
            question: { en: 'EN Q', es: 'ES Q' },
            detail: { en: 'EN D', es: 'ES D' },
            approve: { en: 'Allow', es: 'Permitir' },
          },
        },
      },
    ],
  }

  const matched = registered.select({ pendingInteraction: pending })
  assert.ok(matched)

  let cardCall = null
  Component({
    matched,
    resolveText: (t) => t.es ?? t.en,
    renderFactorySlot: (slot, props) => {
      cardCall = { slot, props }
      return cardCall
    },
  })

  assert.equal(cardCall.slot, 'conversation.approval.card')
  assert.equal(cardCall.props.title, 'ES Q')
  assert.equal(cardCall.props.allowLabel, 'Permitir')
  assert.equal(cardCall.props.warning.label, 'Riesgos')
  assert.equal(cardCall.props.subject.name, 'Notepad')
  assert.equal(cardCall.props.subject.icon, 'data:image/png;base64,AAA=')
  assert.equal(cardCall.props.canAnswer(), true)

  cardCall.props.onAllow()
  cardCall.props.remember.onReject()
  assert.deepEqual(JSON.parse(JSON.stringify(answered)), [
    { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] },
    { answers: [{ id: 'cua-app-access', selected: ['Always deny'] }] },
  ])
})

test('end-to-end plugin isolates sessions and forwards elicitation decision', async () => {
  const mockPath = createMockServerScript()
  const tools = new Map()
  const events = new Map()
  const cleanups = []
  let askCount = 0

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    get(svc) {
      if (svc === 'userQuestions') {
        return {
          async ask(req) {
            askCount++
            assert.equal(req.questions[0].id, 'cua-app-access')
            return { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] }
          },
        }
      }
      return undefined
    },
    on(event, fn) {
      events.set(event, fn)
      return () => events.delete(event)
    },
    effect(fn) {
      cleanups.push(fn())
    },
  }

  apply(ctx, {
    command: process.execPath,
    args: [mockPath],
    env: {},
    toolPrefix: 'cua_win_',
    initTimeoutMs: 5000,
    callTimeoutMs: 5000,
    closeTimeoutMs: 2000,
  })

  try {
    const agentA = { id: 'agent-A' }
    const agentB = { id: 'agent-B' }
    const signal = new AbortController().signal

    const runA1 = await tools.get('cua_win_run_code').execute({ code: '1', description: 'a1' }, { agent: agentA, signal })
    const runB1 = await tools.get('cua_win_run_code').execute({ code: '1', description: 'b1' }, { agent: agentB, signal })
    const runA2 = await tools.get('cua_win_run_code').execute({ code: '2', description: 'a2' }, { agent: agentA, signal })

    assert.equal(askCount, 3)
    assert.equal(JSON.parse(runA1.content[0].text).counter, 1)
    assert.equal(JSON.parse(runB1.content[0].text).counter, 1)
    assert.equal(JSON.parse(runA2.content[0].text).counter, 2)
  } finally {
    for (const c of cleanups) await c?.()
    try { unlinkSync(mockPath) } catch {}
  }
})
