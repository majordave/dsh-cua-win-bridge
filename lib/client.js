/**
 * @file dsh-cua-win-bridge - Client half (web)
 *
 * Registers the native DSH `conversation.approval.card` slot for Windows CUA
 * permission prompts (`cua-app-access` and `cua-system-input`) coming from
 * `cua-mcp` elicitation, matching the macOS card layout with app icon, risk
 * warning popover, remember checkbox, and Allow/Reject buttons.
 */

window.__ModuleLoader__.load({
  id: 'dsh-cua-win-bridge',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const RISK_WARNING = {
      label: { en: 'Risks', es: 'Riesgos' },
      title: { en: 'Computer control risks', es: 'Riesgos del control del equipo' },
      detail: {
        en: 'The agent can only access applications you authorize, and may read their contents and control them in the background.\n\nOnline games, messaging apps, and other applications may restrict automation.',
        es: 'El agente solo puede acceder a las aplicaciones que autorices, y puede leer su contenido y controlarlas en segundo plano.\n\nLos juegos en línea, las aplicaciones de mensajería y otras aplicaciones pueden restringir la automatización.',
      },
    }

    function selectApplicationApproval(pending) {
      if (pending?.kind !== 'question' || pending.questions?.length !== 1) return null
      const item = pending.questions[0]
      if (item.id !== 'cua-app-access' && item.id !== 'cua-system-input') return null
      if (item.intent?.kind !== 'approval') return null
      return { pending, item, intent: item.intent }
    }

    function WindowsCuaApprovalCard(props) {
      const { matched, resolveText, renderFactorySlot } = props
      const { pending, item, intent } = matched
      const remember = intent.remember

      const answer = (label) => pending.answer({ answers: [{ id: item.id, selected: [label] }] })
      const pick = (text) => (typeof text === 'string' ? text : resolveText(text))

      const allowLabel =
        intent.display?.approve !== void 0 ? pick(intent.display.approve) : intent.approve
      const title =
        intent.display?.question !== void 0 ? pick(intent.display.question) : item.question
      const description =
        intent.display?.detail !== void 0 ? pick(intent.display.detail) : item.detail

      return renderFactorySlot('conversation.approval.card', {
        requestKey: pending.key,
        ...(item.id === 'cua-app-access'
          ? {
              warning: {
                label: pick(RISK_WARNING.label),
                title: pick(RISK_WARNING.title),
                detail: pick(RISK_WARNING.detail),
              },
            }
          : {}),
        title,
        ...(description === void 0 ? {} : { description }),
        ...(intent.subject === void 0 ? {} : { subject: intent.subject }),
        ...(allowLabel === void 0 ? {} : { allowLabel }),
        canAnswer: () => {
          const snap = pending.snapshot()
          return snap.channel !== 'none' && !snap.closed
        },
        onAllow: () => answer(intent.approve),
        onReject: () => answer(intent.reject),
        ...(remember === void 0
          ? {}
          : {
              remember: {
                onAllow: () => answer(remember.approve),
                onReject: () => answer(remember.reject),
              },
            }),
      })
    }

    const inject = ['slots', 'locale']

    function apply(ctx) {
      ctx.slots.inject('conversation.composer', () =>
        ctx.slots.register(
          {
            name: 'conversation.composer',
            priority: -1,
            select: ({ pendingInteraction }) => selectApplicationApproval(pendingInteraction),
            inject: () => ({
              resolveText: (text) => ctx.locale.resolveText(text),
            }),
          },
          WindowsCuaApprovalCard,
        ),
      )
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
