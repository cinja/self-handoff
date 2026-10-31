// Gives Claude a handoff tool. The tool only records the request, because a session
// can't be compacted or cleared mid-turn; turn.complete carries it out afterwards.
//   compact: same task, smaller context, same session
//   clear:   new task, new session; the old one stays available through /resume

const TOOL = 'mcp__session-handoff__handoff'
const MAX_HANDOFFS = 50
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'auto']

// In the tool description alone this could sit behind tool search, and it must not depend on
// the user explaining the mod. The system prompt is rebuilt for each request, so it survives
// both compaction and clear.
const GUIDANCE = `# Managing your context with handoff

You have the tool ${TOOL}. Use it on your own initiative; the user does not need to ask for it or know about it. It takes effect after your turn ends and then starts "next" automatically as a new prompt, so the work continues without the user.

- mode "compact": within a large task, once finished work such as research or exploration fills the context and is no longer needed in full. The session continues with a summary. Pass in "instructions" what the summary must keep, and in "next" how to continue.
- mode "clear": mandatory between independent tasks. As soon as a task is finished and a further task that does not build on it is queued, such as the next item of a task list, call it before you start that task. Do this even if both tasks are tiny and the context is nearly empty: each independent task gets its own session, so that it can be resumed on its own later. Never do two independent tasks in one session, and never batch them in parallel tool calls. Check this before your first tool call: if a request contains several independent tasks, do only the first one, then call handoff with mode "clear" for the rest. This starts a new session with no memory of this conversation and clears the user's view; the old session stays resumable. "next" must stand alone, so record state and results in files first and point to them, including where the task list is.

Keep "next" short, whichever the mode: at most a few lines saying where the task list is and what comes next. It must not carry history, results, skipped items, or instructions forward, because a prompt that grows with each handoff defeats the purpose of handing off. Put all of that in the task list or another file the project already has, and only create a new file if none fits.

Do not use it when no further work is queued, when you need input from the user, or when the user should read your answer. Do not use compact for small tasks that barely use context. Make the call your last action in the turn, then end the turn.

Choosing a model or effort is the user's decision. Pass "model" or "effort" only when the user has explicitly assigned them to the work that "next" starts, such as per task in a task list, and pass exactly what was assigned. Never pass them on your own judgment, not even when a task looks easy or hard. Without them the current setting continues. A setting stays active after a handoff, so if the assigned work names none, omit them. After a clear you remember nothing, so such assignments must be in a file or in "next".`

// The system prompt alone proved unreliable: a tiny task list was still batched in one of two
// runs. This line reaches Claude with each prompt, right where the work gets planned.
const PROMPT_REMINDER = 'If this request contains several independent tasks: do only the first one, then call handoff with mode "clear" for the rest, however small they are. Never batch them. Keep "next" to a few lines: state, skipped items, and standing instructions go in the task list, not in the prompt.'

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

  // Only requests that offer the tool get the guidance, which leaves out subagents without it
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!e.tools.includes(TOOL)) return composed
    return { ...composed, sections: [...composed.sections, { id: 'session-handoff:guidance', text: GUIDANCE, scope: 'session' }] }
  })

  on('prompt.submit', async ($, e, next) => next({ ...e, context: [...(e.context ?? []), PROMPT_REMINDER] }))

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
