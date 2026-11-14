// Gives Claude a handoff tool. The tool only records the request, because a session
// can't be compacted or cleared mid-turn; turn.complete carries it out afterwards.
//   compact: same task, smaller context, same session
//   clear:   new task, new session; the old one stays available through /resume

const TOOL = 'mcp__session-handoff__handoff'

// Context reports: from `offset` percent on, Claude is told the fill once per `interval` points.
// From `recommendAt` percent on, Claude is advised once to plan a handoff; from `forceAt` on, the
// turn is interrupted and Claude is told to hand off now. -1 turns either off.
// Both wait for the fill to reach `minTokens`, so a small window isn't handed off early; 0 turns
// that off.
// `maxHandoffs` caps a chain; -1 means no cap.
const SETTINGS_KEY = 'settings'
const DEFAULTS = { offset: 20, interval: 5, recommendAt: 20, forceAt: 40, minTokens: 160000, maxHandoffs: -1 }
const PANE = 'handoff-settings'
const COMMAND = 'handoff-settings'

const DESCRIPTION = 'Compacts or clears the session after this turn, then starts "next" as a new prompt. Prefer mode "clear": put everything the next session needs into "next": the current state, what to do next, and the instructions from the user that still apply, without the history of how you got there. Use mode "compact" only when that does not fit into "next", for example long user instructions that exist only in this conversation. Call it as the last action in a turn.'

let pending = null
let handoffs = 0
let settings = { ...DEFAULTS }
let reportedStep = -1
let isRecommended = false
let isForced = false
let runningTurn = null
let forcePrompt = null
let paneError = null

const recommendText = (percent) => 'The context window is ' + percent + '% full. Plan a session handoff: finish the current step, then call handoff before the context fills further.'
const forceText = (percent, isInterrupted) => 'The context window is ' + percent + '% full' + (isInterrupted ? ', so your turn was interrupted' : '') + '. Do not continue the task in this session. Hand off now: call handoff.'

// -1 below the offset, else how many intervals the fill is past it
export function reportStep(percent, { offset, interval }) {
  if (typeof percent !== 'number' || percent < offset) return -1
  return Math.floor((percent - offset) / interval)
}

export function parseSettings(e) {
  const offset = Number(e.offset)
  const interval = Number(e.interval)
  const recommendAt = Number(e.recommendAt)
  const forceAt = Number(e.forceAt)
  const minTokens = Number(e.minTokens)
  const maxHandoffs = Number(e.maxHandoffs)
  const isThreshold = (value) => Number.isInteger(value) && (value === -1 || (value >= 1 && value <= 100))
  if (!Number.isInteger(offset) || offset < 0 || offset > 100) return { error: 'Offset muss eine ganze Zahl von 0 bis 100 sein.' }
  if (!Number.isInteger(interval) || interval < 1 || interval > 100) return { error: 'Intervall muss eine ganze Zahl von 1 bis 100 sein.' }
  if (!isThreshold(recommendAt)) return { error: 'Empfehlung muss eine ganze Zahl von 1 bis 100 sein, oder -1 für aus.' }
  if (!isThreshold(forceAt)) return { error: 'Erzwingen muss eine ganze Zahl von 1 bis 100 sein, oder -1 für aus.' }
  if (recommendAt !== -1 && forceAt !== -1 && forceAt <= recommendAt) return { error: 'Erzwingen muss über der Empfehlung liegen.' }
  if (!Number.isInteger(minTokens) || minTokens < 0) return { error: 'Sockel muss eine ganze Zahl ab 0 sein; 0 heißt aus.' }
  if (!Number.isInteger(maxHandoffs) || maxHandoffs < -1) return { error: 'Max. Handoffs muss eine ganze Zahl ab 0 sein, oder -1 für unbegrenzt.' }
  return { settings: { offset, interval, recommendAt, forceAt, minTokens, maxHandoffs } }
}

const isReached = (percent, threshold) => threshold !== -1 && typeof percent === 'number' && percent >= threshold

// Reads the fill once and says what Claude gets: notes for the context, and whether a handoff
// is due now. Each stage fires once and rearms when the fill drops below it, as after a compact.
async function checkContext($) {
  let context
  try {
    context = (await $.session.usage()).context
  } catch {
    return { notes: [], isForce: false }
  }
  const { percent } = context
  const notes = []
  const step = reportStep(percent, settings)
  if (step > reportedStep) {
    const tokens = context.tokens === undefined ? '' : ' (' + context.tokens + ' of ' + context.window + ' tokens)'
    notes.push('Context window: ' + percent + '% full' + tokens + '.')
  }
  reportedStep = step
  // A host that reports no token count can't be held to the floor, so the percentages decide
  const isFloorReached = context.tokens === undefined || context.tokens >= settings.minTokens
  const isForceReached = isFloorReached && isReached(percent, settings.forceAt)
  const isForce = isForceReached && !isForced && !pending
  isForced = isForceReached && (isForced || isForce)
  // Forcing says all the recommendation would, so it uses up the recommendation too
  const isRecommendReached = isFloorReached && isReached(percent, settings.recommendAt)
  const isRecommend = isRecommendReached && !isRecommended && !isForce && !pending
  if (isRecommend) notes.push(recommendText(percent))
  isRecommended = isRecommendReached && (isRecommended || isRecommend || isForce)
  return { notes, isForce, percent }
}

async function saveSetting($, field, value) {
  const { settings: parsed, error } = parseSettings({ ...settings, [field]: value.trim() })
  paneError = error ?? null
  if (parsed) {
    // A changed scale reports the current fill again at the next chance
    if (parsed.offset !== settings.offset || parsed.interval !== settings.interval) reportedStep = -1
    if (parsed.recommendAt !== settings.recommendAt) isRecommended = false
    if (parsed.forceAt !== settings.forceAt) isForced = false
    settings = parsed
    await $.store.set(SETTINGS_KEY, settings)
  }
  $.ui.invalidate('ui.render')
}

// Validation lives here so Claude gets the reason as a tool result and can correct the call
export function parseRequest(e) {
  if (e.mode !== 'compact' && e.mode !== 'clear') return { error: 'mode muss "compact" oder "clear" sein.' }
  if (typeof e.next !== 'string' || !e.next.trim()) return { error: 'next darf nicht leer sein.' }
  if (e.mode === 'clear' && e.instructions) return { error: 'instructions gilt nur für mode "compact".' }
  return { request: { mode: e.mode, next: e.next, instructions: e.instructions } }
}

// notify alone is invisible without a terminal, so the reason also goes to the transcript
function stop($, reason) {
  $.ui.log('Kette gestoppt: ' + reason)
  $.ui.notify('Kette gestoppt: ' + reason)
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
    const submitted = await $.prompt.submit({ text: request.next, asUser: true })
    if (submitted?.drop) stop($, 'Prompt verworfen: ' + submitted.drop)
  } catch (error) {
    // After a clear this prompt exists nowhere else, so the user must be able to restart it
    stop($, String(error?.message ?? error) + ' | Nicht gestarteter Prompt: ' + request.next)
  }
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    const stored = await $.store.get(SETTINGS_KEY).catch(() => undefined)
    settings = parseSettings({ ...DEFAULTS, ...(stored ?? {}) }).settings ?? { ...DEFAULTS }
    reportedStep = -1
    isRecommended = false
    isForced = false
    await $.tool.register({
      name: 'handoff',
      description: DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['compact', 'clear'] },
          next: { type: 'string', description: 'Prompt that starts automatically afterwards: the current state, what to do next and the instructions that still apply, no history' },
          instructions: { type: 'string', description: 'compact only: what the summary must keep' },
        },
        required: ['mode', 'next'],
      },
      isDeferred: false,
    })
    // The settings pane is optional; a failure here must not cost the tool
    await $.command.register({ name: COMMAND, description: 'Kontextmeldungen und Handoff-Schwellwerte einstellen', immediate: true }).catch(() => undefined)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) runningTurn = e.turnId
    return next(e)
  })

  // Main-session tool results and prompts carry the notes. A due handoff interrupts the turn
  // after a tool result; turn.complete then submits the instruction as the next prompt.
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined || result.deny !== undefined || e.tool === TOOL) return result
    const { notes, isForce, percent } = await checkContext($)
    if (isForce && runningTurn) {
      forcePrompt = forceText(percent, true)
      const turnId = runningTurn
      // Not awaited here: the turn can only end once this hook has returned
      $.clock.after(0, () => $.turn.abort({ turnId }).catch(() => undefined))
    }
    return notes.length ? { ...result, context: [...(result.context ?? []), ...notes] } : result
  })

  // Before a turn there is nothing to interrupt, so a due handoff goes in as an instruction
  on('prompt.submit', async ($, e, next) => {
    const { notes, isForce, percent } = await checkContext($)
    if (isForce) notes.push(forceText(percent, false))
    return next(notes.length ? { ...e, context: [...(e.context ?? []), ...notes] } : e)
  })

  on('command.run', { command: COMMAND }, async ($) => {
    paneError = null
    await $.ui.open({ id: PANE, title: 'Session Handoff', focus: true, closeOnEscape: true })
    return { text: undefined }
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const { Box, Text, Input } = $.ui.resolve(e)
    const { offset, interval, recommendAt, forceAt, minTokens, maxHandoffs } = settings
    const off = (value, text) => (value === -1 ? 'Aus' : text) + ' · -1 heißt aus'
    return Box({
      flexDirection: 'column',
      children: [
        Text({ children: 'Claude erfährt ab dem Offset alle Intervall-Prozentpunkte, wie voll der Kontext ist.' }),
        Input({ key: 'offset', label: 'Offset (%): ', value: String(offset), submitLabel: 'übernehmen', autoFocus: true, onSubmit: (value) => saveSetting($, 'offset', value) }),
        Input({ key: 'interval', label: 'Intervall (%-Punkte): ', value: String(interval), submitLabel: 'übernehmen', onSubmit: (value) => saveSetting($, 'interval', value) }),
        Text({ dimColor: true, children: 'Meldungen bei ' + [0, 1, 2].map((i) => offset + i * interval).filter((p) => p <= 100).join(' %, ') + ' % … · Enter übernimmt, Esc schließt' }),
        Input({ key: 'recommendAt', label: 'Handoff empfehlen ab (%): ', value: String(recommendAt), submitLabel: 'übernehmen', onSubmit: (value) => saveSetting($, 'recommendAt', value) }),
        Text({ dimColor: true, children: off(recommendAt, 'Einmalige Empfehlung an Claude bei ' + recommendAt + ' %') }),
        Input({ key: 'forceAt', label: 'Handoff erzwingen ab (%): ', value: String(forceAt), submitLabel: 'übernehmen', onSubmit: (value) => saveSetting($, 'forceAt', value) }),
        Text({ dimColor: true, children: off(forceAt, 'Turn wird bei ' + forceAt + ' % unterbrochen, Claude soll sofort übergeben') }),
        Input({ key: 'minTokens', label: 'Sockel (Tokens): ', value: String(minTokens), submitLabel: 'übernehmen', onSubmit: (value) => saveSetting($, 'minTokens', value) }),
        Text({ dimColor: true, children: (minTokens === 0 ? 'Aus' : 'Empfehlen und Erzwingen greifen erst ab ' + minTokens + ' Tokens im Kontext') + ' · 0 heißt aus' }),
        Input({ key: 'maxHandoffs', label: 'Max. Handoffs in Folge: ', value: String(maxHandoffs), submitLabel: 'übernehmen', onSubmit: (value) => saveSetting($, 'maxHandoffs', value) }),
        Text({ dimColor: true, children: maxHandoffs === -1 ? 'Unbegrenzt · -1 heißt unbegrenzt' : 'Kette stoppt nach ' + maxHandoffs + ' Handoffs · -1 heißt unbegrenzt' }),
        paneError ? Text({ color: 'red', children: paneError }) : null,
      ],
    })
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
    runningTurn = null
    const instruction = forcePrompt
    forcePrompt = null
    // A turn this mod interrupted continues with the instruction; the chain count stays
    if (instruction && !request) {
      $.clock.after(0, () => $.prompt.submit({ text: instruction }).catch((error) => stop($, String(error?.message ?? error))))
      return result
    }
    // An interrupted turn drops the request, so Esc reliably stops the chain
    if (e.isAborted || !request) {
      handoffs = 0
      return result
    }
    if (++handoffs > settings.maxHandoffs && settings.maxHandoffs !== -1) {
      handoffs = 0
      stop($, 'Limit von ' + settings.maxHandoffs + ' Durchläufen erreicht')
      return result
    }
    // Run after this hook returns: both commands wait for an idle session
    $.clock.after(0, () => handoff($, request))
    return result
  })
}
