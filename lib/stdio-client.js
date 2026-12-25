/**
 * Minimal zero-dependency MCP JSON-RPC 2.0 client over stdio.
 * Declares `capabilities: { elicitation: { form: {} } }` and routes incoming
 * `elicitation/create` server requests to the supplied callback.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const PROTOCOL_VERSION = '2025-03-26'
const MAX_STDERR_BYTES = 4096

export class McpStdioClient {
  constructor({
    command,
    args = [],
    env = {},
    cwd,
    initTimeoutMs = 30000,
    closeTimeoutMs = 5000,
    clientInfo = { name: 'dsh-cua-win-bridge', version: '0.1.0' },
    onElicitation,
    onClose,
    logger,
  }) {
    this.command = command
    this.args = args
    this.env = env
    this.cwd = cwd
    this.initTimeoutMs = initTimeoutMs
    this.closeTimeoutMs = closeTimeoutMs
    this.clientInfo = clientInfo
    this.onElicitation = onElicitation
    this.onClose = onClose
    this.logger = logger

    this.proc = null
    this.rl = null
    this.nextId = 1
    this.pending = new Map()
    this.stderrTail = ''
    this.closed = false
    this.readyPromise = null
    this.serverCapabilities = null
    this.inFlightAbort = new AbortController()
  }

  isAlive() {
    return !this.closed && this.proc !== null && this.proc.exitCode === null && !this.proc.killed
  }

  connect() {
    if (this.readyPromise) return this.readyPromise
    this.readyPromise = this._startAndInitialize().catch((err) => {
      this.close().catch(() => {})
      throw err
    })
    return this.readyPromise
  }

  async _startAndInitialize() {
    const childEnv = { ...process.env, ...this.env }
    const proc = spawn(this.command, this.args, {
      env: childEnv,
      ...(this.cwd ? { cwd: this.cwd } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.proc = proc

    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_BYTES)
    })

    proc.on('error', (err) => {
      this._handleExit(err)
    })
    proc.on('close', (code, signal) => {
      const detail = this.stderrTail.trim()
      const suffix = detail ? ` | stderr: ${detail.slice(-500)}` : ''
      this._handleExit(new Error(`cua-mcp exited (code=${code}, signal=${signal})${suffix}`))
    })

    proc.stdin.on('error', (err) => {
      if (!this.closed) {
        this.logger?.warn?.(`dsh-cua-win-bridge: stdin error: ${err.message}`)
      }
    })

    this.rl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
    this.rl.on('line', (line) => this._handleLine(line))

    const initResult = await this.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          elicitation: { form: {} },
        },
        clientInfo: this.clientInfo,
      },
      { timeoutMs: this.initTimeoutMs },
    )
    this.serverCapabilities = initResult?.capabilities ?? {}
    this.notify('notifications/initialized')
    return initResult
  }

  _handleExit(error) {
    if (this.closed) return
    this.closed = true
    this.inFlightAbort.abort(error)
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      entry.cleanup()
      entry.reject(error)
    }
    this.rl?.close()
    this.rl = null
    this.onClose?.(error)
  }

  _send(msg) {
    if (this.closed || !this.proc || !this.proc.stdin.writable) {
      throw new Error('MCP stdio transport is closed')
    }
    this.proc.stdin.write(JSON.stringify(msg) + '\n')
  }

  notify(method, params) {
    const msg = { jsonrpc: '2.0', method }
    if (params !== undefined) msg.params = params
    this._send(msg)
  }

  request(method, params, { timeoutMs = 120000, signal } = {}) {
    if (this.closed) {
      return Promise.reject(new Error('MCP stdio transport is closed'))
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error('Aborted'))
    }

    const id = this.nextId++
    return new Promise((resolve, reject) => {
      let timer
      const onAbort = () => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        cleanup()
        try {
          this.notify('notifications/cancelled', { requestId: id, reason: 'Caller cancelled' })
        } catch {
          // ignore if transport already closed
        }
        reject(signal.reason ?? new Error(`MCP request "${method}" aborted`))
      }
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.has(id)) return
          this.pending.delete(id)
          cleanup()
          try {
            this.notify('notifications/cancelled', { requestId: id, reason: 'Request timed out' })
          } catch {
            // ignore
          }
          reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        timer.unref?.()
      }

      if (signal) signal.addEventListener('abort', onAbort, { once: true })

      this.pending.set(id, { resolve, reject, cleanup })
      try {
        const msg = { jsonrpc: '2.0', id, method }
        if (params !== undefined) msg.params = params
        this._send(msg)
      } catch (err) {
        this.pending.delete(id)
        cleanup()
        reject(err)
      }
    })
  }

  async _handleLine(line) {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      this.logger?.warn?.(`dsh-cua-win-bridge: ignoring non-JSON stdout line: ${trimmed.slice(0, 160)}`)
      return
    }

    // Response to one of our outgoing requests.
    if (msg.id !== undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error')) && !msg.method) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      entry.cleanup()
      if (msg.error) {
        const err = new Error(msg.error.message || `MCP error ${msg.error.code}`)
        err.code = msg.error.code
        err.data = msg.error.data
        entry.reject(err)
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    // Incoming request from server (e.g. elicitation/create).
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'elicitation/create') {
        try {
          const result = this.onElicitation
            ? await this.onElicitation(msg.params, this.inFlightAbort.signal)
            : { action: 'cancel' }
          if (!this.closed) {
            this._send({ jsonrpc: '2.0', id: msg.id, result })
          }
        } catch (err) {
          if (!this.closed) {
            this._send({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32603,
                message: err instanceof Error ? err.message : String(err),
              },
            })
          }
        }
        return
      }

      if (msg.method === 'ping') {
        if (!this.closed) this._send({ jsonrpc: '2.0', id: msg.id, result: {} })
        return
      }

      if (!this.closed) {
        this._send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        })
      }
      return
    }

    // Notifications are ignored safely.
  }

  async listTools(options) {
    await this.connect()
    const res = await this.request('tools/list', {}, options)
    return Array.isArray(res?.tools) ? res.tools : []
  }

  async callTool(name, args = {}, options) {
    await this.connect()
    return this.request('tools/call', { name, arguments: args }, options)
  }

  async close() {
    if (this.closed) return
    this.closed = true
    const err = new Error('MCP stdio transport closed')
    this.inFlightAbort.abort(err)
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      entry.cleanup()
      entry.reject(err)
    }
    this.rl?.close()
    this.rl = null
    const proc = this.proc
    this.proc = null
    if (!proc) return

    try {
      proc.stdin.end()
    } catch {
      // ignore
    }

    await new Promise((resolve) => {
      if (proc.exitCode !== null || proc.killed) return resolve()
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch {
          // ignore
        }
        resolve()
      }, this.closeTimeoutMs)
      timer.unref?.()
      proc.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}
