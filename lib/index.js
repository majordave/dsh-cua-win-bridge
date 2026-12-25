/**
 * @file dsh-cua-win-bridge — Puente MCP stdio hacia `cua-mcp` en Windows (WSL → node.exe)
 * con soporte nativo de `elicitation/create` conectado a `ctx.userQuestions.ask(...)`.
 *
 * Características:
 *   - Cero dependencias externas (solo built-ins de Node.js).
 *   - No modifica DSH ni `dsh-mcp-client`.
 *   - Declara `capabilities: { elicitation: { form: {} } }` al conectar con `cua-mcp`.
 *   - Aísla una conexión `cua-mcp` por sesión/agente de DSH (lazy spawn, cierre en `agent/disposed`).
 *   - Preguntas de aprobación siempre sin `wait` ni `timeoutMs` (fuera de `continued`).
 *   - Admite imágenes de capturas vía `ctx.attachments.saveImages(...)` cuando el modelo soporta imagen.
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpStdioClient } from './stdio-client.js'
import { handleElicitationRequest } from './elicitation.js'
import { resolveWindowsAppIcon } from './app-icon.js'

export const name = 'dsh-cua-win-bridge'
export const inject = ['tools']

const DEFAULTS = Object.freeze({
  enabled: true,
  toolPrefix: 'cua_win_',
  command: '/mnt/c/Program Files/nodejs/node.exe',
  env: {
    DSH_CUA_CONSENT: 'elicit',
    WSLENV: 'DSH_HOME:DSH_CUA_CONSENT',
  },
  cwd: undefined,
  callTimeoutMs: 120000,
  initTimeoutMs: 30000,
  closeTimeoutMs: 5000,
})

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const DSH_BIN = ['node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js']

/** Return the plugin's parent directory when it holds the Windows DSH installation. */
export function detectInstallDir(pluginRoot = PLUGIN_ROOT) {
  const parent = dirname(pluginRoot)
  return existsSync(join(parent, ...DSH_BIN)) ? parent : undefined
}

function toWindowsPath(path) {
  const drive = path.match(/^\/mnt\/([a-z])(?:\/(.*))?$/i)
  const windows = drive ? `${drive[1].toUpperCase()}:\\${drive[2] ?? ''}` : path
  return windows.replace(/\//g, '\\').replace(/\\+$/, '')
}

export function resolveConfig(raw = {}) {
  const found = raw.installDir || process.env.DSH_CUA_WIN_DIR || detectInstallDir()
  const installDir = found ? toWindowsPath(found) : undefined
  const env = {
    ...DEFAULTS.env,
    ...(installDir ? { DSH_HOME: `${installDir}\\.dsh-home` } : {}),
    ...(raw.env ?? {}),
  }
  const defaultArgs = installDir
    ? [[installDir, ...DSH_BIN].join('\\'), '--profile', 'cua-mcp']
    : undefined
  return {
    enabled: raw.enabled ?? DEFAULTS.enabled,
    toolPrefix: typeof raw.toolPrefix === 'string' ? raw.toolPrefix : DEFAULTS.toolPrefix,
    command: raw.command ?? DEFAULTS.command,
    args: Array.isArray(raw.args) ? raw.args : defaultArgs,
    env,
    cwd: raw.cwd ?? DEFAULTS.cwd,
    callTimeoutMs: raw.callTimeoutMs ?? DEFAULTS.callTimeoutMs,
    initTimeoutMs: raw.initTimeoutMs ?? DEFAULTS.initTimeoutMs,
    closeTimeoutMs: raw.closeTimeoutMs ?? DEFAULTS.closeTimeoutMs,
  }
}

function projectText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      if (block.type === 'text') return typeof block.text === 'string' ? block.text : ''
      if (block.type === 'image') {
        return `[image: ${block.mimeType ?? 'unknown'}]`
      }
      return `[${String(block.type ?? 'block')}]`
    })
    .filter(Boolean)
    .join('\n')
}

async function resolveImageAdmission(ctx, exec) {
  const attachments = ctx.get?.('attachments')
  if (!attachments) return { reason: 'no attachment store is mounted' }
  const routed = exec.agent?.session?.requestHeader?.()?.config
  const provider = routed?.provider ?? exec.agent?.options?.provider
  const model = routed?.model ?? exec.agent?.options?.model
  const llm = ctx.get?.('llm')
  if (!provider || !model || !llm) return { reason: 'current model route could not be resolved' }
  try {
    const info = await llm.resolveModelInfo(provider, model, exec.signal)
    if (!Array.isArray(info?.inputModalities) || !info.inputModalities.includes('image')) {
      return { reason: `model "${model}" does not declare image input` }
    }
  } catch {
    return { reason: 'current model route could not be verified' }
  }
  if (exec.signal?.aborted) return { reason: 'tool call was cancelled before image storage' }
  return { attachments }
}

async function projectBlocksWithImages(ctx, exec, content) {
  if (!Array.isArray(content) || content.length === 0) return [{ type: 'text', text: '' }]
  const imageIndexes = []
  const decoded = []
  for (let i = 0; i < content.length; i++) {
    const block = content[i]
    if (block?.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
      imageIndexes.push(i)
      decoded.push({ data: Buffer.from(block.data, 'base64'), mediaType: block.mimeType })
    }
  }
  if (decoded.length === 0) {
    return [{ type: 'text', text: projectText(content) }]
  }

  const admission = await resolveImageAdmission(ctx, exec)
  if (!admission.attachments) {
    const fallback = content
      .map((block) => {
        if (block?.type === 'text') return block.text ?? ''
        if (block?.type === 'image') return `[image unavailable: ${block.mimeType ?? 'unknown'}; ${admission.reason}]`
        return `[${String(block?.type ?? 'block')}]`
      })
      .filter(Boolean)
      .join('\n')
    return [{ type: 'text', text: fallback }]
  }

  try {
    const refs = await admission.attachments.saveImages(decoded)
    const refByIndex = new Map(imageIndexes.map((idx, offset) => [idx, refs[offset]]))
    const out = []
    let textBuf = []
    const flushText = () => {
      if (textBuf.length > 0) {
        out.push({ type: 'text', text: textBuf.join('\n') })
        textBuf = []
      }
    }
    for (let i = 0; i < content.length; i++) {
      const block = content[i]
      if (refByIndex.has(i)) {
        flushText()
        out.push({ type: 'image', attachment: refByIndex.get(i) })
      } else if (block?.type === 'text' && typeof block.text === 'string') {
        textBuf.push(block.text)
      } else if (block?.type === 'image') {
        textBuf.push(`[image unavailable: ${block.mimeType ?? 'unknown'}]`)
      } else if (block) {
        textBuf.push(`[${String(block.type ?? 'block')}]`)
      }
    }
    flushText()
    return out.length > 0 ? out : [{ type: 'text', text: '' }]
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return [
      {
        type: 'text',
        text: `${projectText(content)}\n[image storage failed: ${msg}]`.trim(),
      },
    ]
  }
}

function makeOutputSchema(rawName) {
  return {
    schema: {
      type: 'object',
      properties: {
        content: {
          type: 'array',
          items: {},
          description: 'MCP content blocks returned by cua-mcp.',
        },
      },
      required: ['content'],
      additionalProperties: false,
    },
    render(_args, value) {
      return [{ type: 'text', text: projectText(value?.content) || `(${rawName} returned no content)` }]
    },
  }
}

function createBridgeTool(ctx, sessionManager, { publicName, rawName, description, parameters }) {
  const projections = new WeakMap()
  return {
    name: publicName,
    description,
    parameters,
    output: makeOutputSchema(rawName),
    async execute(args, exec) {
      const mcpResult = await sessionManager.callTool(exec, rawName, args ?? {})
      const content = Array.isArray(mcpResult?.content) ? mcpResult.content : []
      if (mcpResult?.isError === true) {
        const err = new Error(projectText(content) || `${rawName} failed`)
        err.code = 'CUA_WIN_TOOL_ERROR'
        throw err
      }
      const projected = await projectBlocksWithImages(ctx, exec, content)
      const value = { content }
      projections.set(exec, { value, content: projected })
      return value
    },
    projectContent(exec, result) {
      const entry = projections.get(exec)
      if (!entry) return undefined
      projections.delete(exec)
      if (result?.isError) return undefined
      return entry.content
    },
  }
}

class SessionManager {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.sessions = new Map()
  }

  _keyOf(exec) {
    return exec.agent ?? '__shared__'
  }

  _getOrCreate(agent) {
    const key = agent ?? '__shared__'
    let entry = this.sessions.get(key)
    if (entry && entry.client.isAlive()) return entry

    // Clean up stale closed client if present.
    if (entry) {
      entry.client.close().catch(() => {})
      this.sessions.delete(key)
    }

    const session = {
      key,
      client: null,
      active: null,
      queue: Promise.resolve(),
    }

    session.client = new McpStdioClient({
      command: this.config.command,
      args: this.config.args,
      env: this.config.env,
      cwd: this.config.cwd,
      initTimeoutMs: this.config.initTimeoutMs,
      closeTimeoutMs: this.config.closeTimeoutMs,
      logger: this.ctx.logger,
      onElicitation: (params, transportSignal) => {
        const active = session.active
        const signal = active?.signal
          ? AbortSignal.any([active.signal, transportSignal])
          : transportSignal
        return handleElicitationRequest({
          userQuestions: this.ctx.get?.('userQuestions'),
          agent: active?.agent ?? (key === '__shared__' ? undefined : key),
          signal,
          params,
          resolveIcon: (appName) => resolveWindowsAppIcon(appName),
          logger: this.ctx.logger,
        })
      },
      onClose: () => {
        if (this.sessions.get(key) === session) {
          this.sessions.delete(key)
        }
      },
    })

    this.sessions.set(key, session)
    return session
  }

  callTool(exec, toolName, args) {
    const session = this._getOrCreate(exec.agent)
    const run = async () => {
      session.active = { agent: exec.agent, signal: exec.signal }
      try {
        return await session.client.callTool(toolName, args, {
          timeoutMs: this.config.callTimeoutMs,
          signal: exec.signal,
        })
      } finally {
        session.active = null
      }
    }
    const next = session.queue.then(run, run)
    session.queue = next.catch(() => {})
    return next
  }

  async disposeAgent(agent) {
    const entry = this.sessions.get(agent)
    if (!entry) return
    this.sessions.delete(agent)
    await entry.client.close()
  }

  async disposeAll() {
    const all = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.allSettled(all.map((entry) => entry.client.close()))
  }
}

export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) {
    ctx.logger?.info?.(`${name}: disabled by config`)
    return
  }

  if (!config.args) {
    ctx.logger?.warn?.(`${name}: Windows DSH installation not found; set installDir or DSH_CUA_WIN_DIR`)
    return
  }

  const manager = new SessionManager(ctx, config)
  const prefix = config.toolPrefix

  const toolSpecs = [
    {
      publicName: `${prefix}get_api_reference`,
      rawName: 'cua_get_api_reference',
      description:
        'Return the complete Windows `cua` API reference that every ' +
        `${prefix}run_code` +
        ' program must follow. Call it before the first program of a conversation. Read-only; does not launch or control apps.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      publicName: `${prefix}run_code`,
      rawName: 'cua_run_code',
      description:
        'Execute a JavaScript/TypeScript program against the Windows `cua` object via cua-mcp (with interactive approval cards in DSH via elicitation). State persists per DSH session.',
      parameters: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description: 'Program source using the global `cua` object and `inspect(...values)`.',
          },
          description: {
            type: 'string',
            description: 'Short description of what this program does on the Windows desktop.',
          },
        },
        required: ['code', 'description'],
        additionalProperties: false,
      },
    },
    {
      publicName: `${prefix}reset`,
      rawName: 'cua_reset',
      description:
        'Reset the Windows `cua` program environment for this DSH session (clears retained variables, app/window handles). Existing permission grants are unaffected.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  ]

  const disposers = toolSpecs.map((spec) =>
    ctx.tools.register(createBridgeTool(ctx, manager, spec)),
  )

  const offDisposed = ctx.on?.('agent/disposed', ({ agent }) => {
    manager.disposeAgent(agent).catch((err) => {
      ctx.logger?.warn?.(`${name}: failed to dispose agent session: ${String(err)}`)
    })
  })

  ctx.effect?.(
    () => async () => {
      offDisposed?.()
      for (const dispose of disposers) dispose?.()
      await manager.disposeAll()
    },
    `${name}.lifecycle`,
  )
}
