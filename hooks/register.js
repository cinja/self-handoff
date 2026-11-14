// Gives Claude a handoff tool. The tool only records the request, because a session
// can't be compacted or cleared mid-turn; turn.complete carries it out afterwards.
//   compact: same task, smaller context, same session
//   clear:   new task, new session; the old one stays available through /resume

const TOOL = 'mcp__session-handoff__handoff'
const MAX_HANDOFFS = 50
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'auto']

const DESCRIPTION = 'Compacts or clears the session after this turn, then starts "next" as a new prompt. Last action in a turn.'

let pending = null
let handoffs = 0

// Validation lives here so Claude gets the reason as a tool result and can correct the call
export function parseRequest(e) {
  if (e.mode !== 'compact' && e.mode !== 'clear') return { error: 'mode muss "compact" oder "clear" sein.' }
  if (typeof e.next !== 'string' || !e.next.trim()) return { error: 'next darf nicht leer sein.' }
  if (e.mode === 'clear' && e.instructions) return { error: 'instructions gilt nur für mode "compact".' }
  if (e.model !== undefined && (typeof e.model !== 'string' || !e.model.trim())) return { error: 'model darf nicht leer sein.' }
  if (e.effort !== undefined && !EFFORTS.includes(e.effort)) return { error: 'effort muss einer dieser Werte sein: ' + EFFORTS.join(', ') + '.' }
  return { request: { mode: e.mode, next: e.next, instructions: e.instructions, model: e.model, effort: e.effort } }
}

// notify alone is invisible without a terminal, so the reason also goes to the transcript
function stop($, reason) {
  $.ui.log('Kette gestoppt: ' + reason)
  $.ui.notify('Kette gestoppt: ' + reason)
}

// These commands resolve with an error text instead of rejecting, so only their success text
// counts. If that wording ever changes, the chain stops rather than running on the wrong model.
async function applySetting($, command, value) {
  const { text } = await $.command.run({ command, args: value })
  if (!/^Set /.test(text ?? '')) throw new Error('/' + command + ' ' + value + ': ' + text)
}

async function handoff($, request) {
  try {
    if (request.mode === 'clear') {
      const previous = await $.session.id()
      await $.command.run({ command: 'clear' })
      $.ui.log('Neue Session gestartet. Vorherige Session: claude --resume ' + previous)
    } else {
      await $.command.run({ command: 'compact', args: request.instructions ?? '' })
    }
    if (request.model) await applySetting($, 'model', request.model)
    if (request.effort) await applySetting($, 'effort', request.effort)
    const submitted = await $.prompt.submit({ text: request.next, asUser: true })
    if (submitted?.drop) stop($, 'Prompt verworfen: ' + submitted.drop)
  } catch (error) {
    // After a clear this prompt exists nowhere else, so the user must be able to restart it
    stop($, String(error?.message ?? error) + ' | Nicht gestarteter Prompt: ' + request.next)
  }
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'handoff',
      description: DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['compact', 'clear'] },
          next: { type: 'string', description: 'Prompt that starts automatically afterwards' },
          instructions: { type: 'string', description: 'compact only: what the summary must keep' },
          model: { type: 'string', description: 'Only if the user assigned it to this work: model to switch to' },
          effort: { type: 'string', enum: EFFORTS, description: 'Only if the user assigned it to this work: effort to switch to' },
        },
        required: ['mode', 'next'],
      },
      isDeferred: false,
    })
    return next(e)
  })

  // Answering here means no permission prompt; the tool only records the request
  on('tool.call', { tool: TOOL }, async ($, e) => {
    if (e.agentId !== undefined) return { result: 'Fehler: handoff ist nur in der Hauptsession erlaubt.' }
    if (pending) return { result: 'Fehler: Es ist bereits ein handoff vorgemerkt. Beende jetzt den Turn.' }
    const { request, error } = parseRequest(e)
    if (error) return { result: 'Fehler: ' + error }
    pending = request
    return { result: 'Vorgemerkt. Beende jetzt deinen Turn ohne weitere Tool-Aufrufe.' }
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    const request = pending
    pending = null
    // An interrupted turn drops the request, so Esc reliably stops the chain
    if (e.isAborted || !request) {
      handoffs = 0
      return result
    }
    if (++handoffs > MAX_HANDOFFS) {
      handoffs = 0
      stop($, 'Limit von ' + MAX_HANDOFFS + ' Durchläufen erreicht')
      return result
    }
    // Run after this hook returns: both commands wait for an idle session
    $.clock.after(0, () => handoff($, request))
    return result
  })
}
