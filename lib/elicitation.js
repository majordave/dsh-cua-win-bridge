/**
 * Translates MCP form elicitation requests (`elicitation/create`) into
 * DSH `ctx.userQuestions.ask(...)` calls and converts answers back to MCP results.
 *
 * Approval questions MUST be asked without `wait` or `timeoutMs` so they never
 * enter the `continued` projection (see @deepseek-ai/dsh-user-questions).
 */
import { extractAppNameFromPrompt } from './app-icon.js'

const DEFAULT_APPROVE_LABELS = ['Allow for this session', 'Allow', 'Approve']
const DEFAULT_REJECT_LABELS = ['Deny', 'Decline', 'Reject']
const DEFAULT_REMEMBER_APPROVE = 'Always allow'
const DEFAULT_REMEMBER_REJECT = 'Always deny'

const APP_ACCESS_DISPLAY = Object.freeze({
  question: {
    en: 'Allow the agent to control this application via Computer Use?',
    es: '¿Permitir que el agente controle esta aplicación mediante Computer Use?',
  },
  detail: {
    en: 'If you allow it, the agent can view and control this application. You can manage app permissions anytime in plugin settings.',
    es: 'Si lo permites, el agente podrá ver y controlar esta aplicación. Puedes gestionar los permisos de las aplicaciones en cualquier momento en la configuración del complemento.',
  },
  approve: {
    en: 'Allow',
    es: 'Permitir',
  },
})

const SYSTEM_INPUT_DISPLAY = Object.freeze({
  question: {
    en: 'Allow the agent to control the system mouse and keyboard?',
    es: '¿Permitir que el agente controle el ratón y el teclado del sistema?',
  },
  detail: {
    en: 'This interrupts your own mouse or keyboard input while the action runs. Pressing Stop cancels control immediately.',
    es: 'Esto puede interrumpir tu propio ratón o teclado mientras se ejecuta la acción. Pulsar Detener cancela el control de inmediato.',
  },
  approve: {
    en: 'Allow',
    es: 'Permitir',
  },
})

function splitMessage(raw) {
  const text = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : 'Approval required'
  const sep = text.indexOf('\n\n')
  if (sep === -1) return { question: text, detail: undefined }
  const question = text.slice(0, sep).trim()
  const detail = text.slice(sep + 2).trim()
  return {
    question: question || text,
    detail: detail || undefined,
  }
}

function classifyCuaApproval(question, labels) {
  const approve = DEFAULT_APPROVE_LABELS.find((l) => labels.includes(l))
  const reject = DEFAULT_REJECT_LABELS.find((l) => labels.includes(l))
  if (!approve || !reject) return undefined
  const hasRemember =
    labels.includes(DEFAULT_REMEMBER_APPROVE) && labels.includes(DEFAULT_REMEMBER_REJECT)

  const isSystemInput = /system mouse|system keyboard|mouse and keyboard|control the system/i.test(question)
  const appName = isSystemInput ? undefined : extractAppNameFromPrompt(question)
  const id = isSystemInput ? 'cua-system-input' : 'cua-app-access'
  const display = isSystemInput ? SYSTEM_INPUT_DISPLAY : APP_ACCESS_DISPLAY

  return {
    id,
    appName,
    intent: {
      kind: 'approval',
      approve,
      reject,
      ...(hasRemember
        ? {
            remember: {
              approve: DEFAULT_REMEMBER_APPROVE,
              reject: DEFAULT_REMEMBER_REJECT,
            },
          }
        : {}),
      display,
    },
  }
}

/**
 * Build a `ctx.userQuestions.ask` item list from an MCP `elicitation/create` payload.
 * Returns `{ questions, mapAnswer }` or `{ error }` if the form mode/schema is unsupported.
 */
export function buildUserQuestionsFromElicitation(params, { subject } = {}) {
  if (!params || typeof params !== 'object') {
    return { error: 'Invalid elicitation params' }
  }
  const mode = params.mode ?? 'form'
  if (mode !== 'form') {
    return { error: `Unsupported elicitation mode "${String(mode)}" (only "form" is supported)` }
  }
  const schema = params.requestedSchema
  if (!schema || typeof schema !== 'object' || schema.type !== 'object' || !schema.properties) {
    return { error: 'Unsupported elicitation requestedSchema (expected object with properties)' }
  }

  const { question, detail } = splitMessage(params.message)
  const entries = Object.entries(schema.properties)
  if (entries.length === 0) {
    return { error: 'Elicitation requestedSchema has no properties' }
  }

  // Fast path: standard cua-mcp single enum decision field.
  if (entries.length === 1) {
    const [fieldName, fieldSchema] = entries[0]
    if (
      fieldSchema &&
      typeof fieldSchema === 'object' &&
      Array.isArray(fieldSchema.enum) &&
      fieldSchema.enum.length > 0 &&
      fieldSchema.enum.every((v) => typeof v === 'string')
    ) {
      const labels = fieldSchema.enum
      const approval = classifyCuaApproval(question, labels)
      const qId = approval ? approval.id : `mcp-elicit-${fieldName}`
      const resolvedSubject =
        approval?.id === 'cua-app-access'
          ? (subject ?? (approval.appName ? { name: approval.appName } : undefined))
          : undefined
      const intent = approval
        ? {
            ...approval.intent,
            ...(resolvedSubject ? { subject: resolvedSubject } : {}),
          }
        : undefined

      return {
        appName: approval?.appName,
        questions: [
          {
            id: qId,
            question,
            ...(detail !== undefined ? { detail } : {}),
            header: approval ? 'CUA Windows' : (fieldSchema.title || 'MCP Input'),
            options: labels.map((label) => ({ label })),
            ...(intent ? { intent } : {}),
          },
        ],
        mapAnswer(answer) {
          const item = answer?.answers?.find((a) => a.id === qId)
          const chosen = item?.selected?.[0]
          if (typeof chosen === 'string' && labels.includes(chosen)) {
            return { action: 'accept', content: { [fieldName]: chosen } }
          }
          return { action: 'decline' }
        },
      }
    }
  }

  // Generic form path: map each property (enum, boolean, string/number) to one question.
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const questions = []
  const fieldMeta = []

  for (let i = 0; i < entries.length; i++) {
    const [fieldName, fieldSchema] = entries[i]
    if (!fieldSchema || typeof fieldSchema !== 'object') continue
    const qId = `mcp-elicit-${fieldName}`
    const label = fieldSchema.title || fieldName
    const prompt = i === 0 ? question : label
    const fieldDetail = i === 0 ? detail : fieldSchema.description

    if (Array.isArray(fieldSchema.enum) && fieldSchema.enum.every((v) => typeof v === 'string')) {
      questions.push({
        id: qId,
        question: prompt,
        ...(fieldDetail !== undefined ? { detail: fieldDetail } : {}),
        header: label,
        options: fieldSchema.enum.map((opt) => ({ label: opt })),
      })
      fieldMeta.push({ fieldName, qId, kind: 'enum', enumValues: fieldSchema.enum, required: required.has(fieldName) })
    } else if (fieldSchema.type === 'boolean') {
      questions.push({
        id: qId,
        question: prompt,
        ...(fieldDetail !== undefined ? { detail: fieldDetail } : {}),
        header: label,
        options: [{ label: 'Yes' }, { label: 'No' }],
      })
      fieldMeta.push({ fieldName, qId, kind: 'boolean', required: required.has(fieldName) })
    } else {
      questions.push({
        id: qId,
        question: prompt,
        ...(fieldDetail !== undefined ? { detail: fieldDetail } : {}),
        header: label,
      })
      fieldMeta.push({ fieldName, qId, kind: fieldSchema.type || 'string', required: required.has(fieldName) })
    }
  }

  if (questions.length === 0) {
    return { error: 'Elicitation requestedSchema has no supported fields' }
  }

  return {
    questions,
    mapAnswer(answer) {
      const content = {}
      for (const meta of fieldMeta) {
        const item = answer?.answers?.find((a) => a.id === meta.qId)
        if (!item) {
          if (meta.required) return { action: 'decline' }
          continue
        }
        if (meta.kind === 'enum') {
          const chosen = item.selected?.[0]
          if (typeof chosen === 'string' && meta.enumValues.includes(chosen)) {
            content[meta.fieldName] = chosen
          } else if (meta.required) {
            return { action: 'decline' }
          }
        } else if (meta.kind === 'boolean') {
          const chosen = item.selected?.[0]
          if (chosen === 'Yes') content[meta.fieldName] = true
          else if (chosen === 'No') content[meta.fieldName] = false
          else if (meta.required) return { action: 'decline' }
        } else if (meta.kind === 'number' || meta.kind === 'integer') {
          const raw = item.custom ?? item.selected?.[0]
          const num = Number(raw)
          if (raw !== undefined && raw !== '' && Number.isFinite(num)) {
            content[meta.fieldName] = meta.kind === 'integer' ? Math.trunc(num) : num
          } else if (meta.required) {
            return { action: 'decline' }
          }
        } else {
          const raw = item.custom ?? item.selected?.[0]
          if (typeof raw === 'string' && (raw.length > 0 || !meta.required)) {
            content[meta.fieldName] = raw
          } else if (meta.required) {
            return { action: 'decline' }
          }
        }
      }
      return { action: 'accept', content }
    },
  }
}

/**
 * Handle one incoming MCP `elicitation/create` request via `ctx.userQuestions.ask`.
 * Never supplies `wait` or `timeoutMs`.
 */
export async function handleElicitationRequest({
  userQuestions,
  agent,
  signal,
  params,
  resolveIcon,
  logger,
}) {
  if (!userQuestions || typeof userQuestions.ask !== 'function') {
    logger?.warn?.('dsh-cua-win-bridge: ctx.userQuestions unavailable; cancelling elicitation')
    return { action: 'cancel' }
  }
  if (!agent) {
    logger?.warn?.('dsh-cua-win-bridge: no owning agent for elicitation; cancelling')
    return { action: 'cancel' }
  }

  // First pass to discover appName for optional icon lookup.
  const preview = buildUserQuestionsFromElicitation(params)
  if (preview.error) {
    logger?.warn?.(`dsh-cua-win-bridge: ${preview.error}`)
    return { action: 'decline' }
  }

  let subject
  if (preview.appName) {
    const icon = resolveIcon ? await resolveIcon(preview.appName) : undefined
    subject = {
      name: preview.appName,
      ...(icon ? { icon } : {}),
    }
  }

  const built = subject ? buildUserQuestionsFromElicitation(params, { subject }) : preview

  try {
    const answer = await userQuestions.ask({
      agent,
      ...(signal ? { signal } : {}),
      questions: built.questions,
    })
    return built.mapAnswer(answer)
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined
    if (code === 'ASK_CANCELLED' || code === 'ASK_ABORTED' || signal?.aborted) {
      return { action: 'cancel' }
    }
    throw error
  }
}
