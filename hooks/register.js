// Gives Claude a handoff tool. The tool only records the request, because a session
// can't be compacted or cleared mid-turn; turn.complete carries it out afterwards.
//   compact: same task, smaller context, same session
//   clear:   new task, new session; the old one stays available through /resume

const TOOL = 'mcp__session-handoff__handoff'

// Context reports: from `offset` percent on, Claude is told the fill once per `interval` points.
// From `recommendAt` percent on, Claude is advised once to plan a handoff; from `forceAt` on,
// Claude is told once to hand off now. -1 turns either off.
// Both wait for the fill to reach `minTokens`, so a small window isn't handed off early; 0 turns
// that off.
// `maxHandoffs` caps a chain; -1 means no cap.
const SETTINGS_KEY = 'settings'
const DEFAULTS = { offset: 20, interval: 5, recommendAt: 20, forceAt: 40, minTokens: 160000, maxHandoffs: -1 }
const PANE = 'handoff-settings'
const COMMAND = 'handoff-settings'

const DESCRIPTION = 'Compacts or clears the session after this turn, then starts "next" as a new prompt. Prefer mode "clear": put everything the next session needs into "next": the current state, what to do next, and the instructions from the user that still apply, without the history of how you got there. Use mode "compact" only when that does not fit into "next", for example long user instructions that exist only in this conversation. Call it as the last action in a turn.'

let pending = null
// The title of the session a clear starts, taken by its SessionStart hook
let nextTitle = null
let handoffs = 0
let settings = { ...DEFAULTS }
let reportedStep = -1
let isRecommended = false
let isForced = false
let paneError = null

const recommendText = (percent) => 'The context window is ' + percent + '% full. Plan a session handoff: finish the current step, then call handoff before the context fills further.'
const forceText = (percent) => 'The context window is ' + percent + '% full. Do not continue the task in this session. Hand off now: call handoff.'

// -1 below the offset, else how many intervals the fill is past it
export function reportStep(percent, { offset, interval }) {
  if (typeof percent !== 'number' || percent < offset) return -1
  return Math.floor((percent - offset) / interval)
}

// Number('') is 0, so an emptied field would otherwise pass as a value
const toNumber = (value) => (typeof value === 'string' && !value.trim() ? NaN : Number(value))

export function parseSettings(e) {
  const offset = toNumber(e.offset)
  const interval = toNumber(e.interval)
  const recommendAt = toNumber(e.recommendAt)
  const forceAt = toNumber(e.forceAt)
  const minTokens = toNumber(e.minTokens)
  const maxHandoffs = toNumber(e.maxHandoffs)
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

// Reads the fill once and returns the notes Claude gets with a tool result or a prompt.
// Each stage fires once and rearms when the fill drops below it, as after a compact.
async function checkContext($) {
  let context
  try {
    context = (await $.session.usage()).context
  } catch {
    return []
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
  if (isForce) notes.push(forceText(percent))
  isForced = isForceReached && (isForced || isForce)
  // Forcing says all the recommendation would, so it uses up the recommendation too
  const isRecommendReached = isFloorReached && isReached(percent, settings.recommendAt)
  const isRecommend = isRecommendReached && !isRecommended && !isForce && !pending
  if (isRecommend) notes.push(recommendText(percent))
  isRecommended = isRecommendReached && (isRecommended || isRecommend || isForce)
  return notes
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
  if (e.mode !== 'compact' && e.mode !== 'clear') return { error: 'mode must be "compact" or "clear".' }
  if (typeof e.next !== 'string' || !e.next.trim()) return { error: 'next must not be empty.' }
  if (e.mode === 'clear' && e.instructions) return { error: 'instructions applies only to mode "compact".' }
  if (e.mode === 'compact' && e.title !== undefined) return { error: 'title applies only to mode "clear".' }
  if (e.mode === 'clear' && (typeof e.title !== 'string' || !e.title.trim())) return { error: 'mode "clear" needs a title for the new session.' }
  return { request: { mode: e.mode, next: e.next, instructions: e.instructions, title: e.title?.trim() } }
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
      nextTitle = request.title
      await $.command.run({ command: 'clear' })
      $.ui.log('Neue Session gestartet. Vorherige Session: claude --resume ' + previous)
    } else {
      await $.command.run({ command: 'compact', args: request.instructions ?? '' })
    }
    const submitted = await $.prompt.submit({ text: request.next, asUser: true })
    if (submitted?.drop) stop($, 'Prompt verworfen: ' + submitted.drop)
  } catch (error) {
    // A title left over would name the next session the person clears by hand
    nextTitle = null
    // After a clear this prompt exists nowhere else, so the user must be able to restart it
    stop($, String(error?.message ?? error) + ' | Nicht gestarteter Prompt: ' + request.next)
  }
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    const stored = await $.store.get(SETTINGS_KEY).catch(() => undefined)
    const { settings: parsed, error } = parseSettings({ ...DEFAULTS, ...(stored ?? {}) })
    settings = parsed ?? { ...DEFAULTS }
    if (error) $.ui.log('Gespeicherte Einstellungen sind ungültig, es gelten die Standardwerte: ' + error)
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
          title: { type: 'string', description: 'clear only, required there: a short title for the new session, a few words in the language the user writes in, naming its task' },
        },
        required: ['mode', 'next'],
      },
      isDeferred: false,
    })
    // The settings pane is optional; a failure here must not cost the tool
    await $.command.register({ name: COMMAND, description: 'Kontextmeldungen und Handoff-Schwellwerte einstellen', immediate: true }).catch(() => undefined)
    return next(e)
  })

  // A session started without a typed prompt gets no title of its own and would be hard to find
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    if (e.source !== 'clear' || !nextTitle) return result
    const sessionTitle = nextTitle
    nextTitle = null
    return { ...result, sessionTitle }
  })

  // Main-session tool results and prompts carry the notes
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined || result.deny !== undefined || e.tool === TOOL) return result
    const notes = await checkContext($)
    return notes.length ? { ...result, context: [...(result.context ?? []), ...notes] } : result
  })

  on('prompt.submit', async ($, e, next) => {
    const notes = await checkContext($)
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
        Text({ dimColor: true, children: off(forceAt, 'Einmalige Anweisung an Claude bei ' + forceAt + ' %, sofort zu übergeben') }),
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
    if (e.agentId !== undefined) return { result: 'Error: handoff is only allowed in the main session.' }
    if (pending) return { result: 'Error: a handoff is already recorded. End your turn now.' }
    const { request, error } = parseRequest(e)
    if (error) return { result: 'Error: ' + error }
    pending = request
    return { result: 'Recorded. End your turn now without further tool calls.' }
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
    if (++handoffs > settings.maxHandoffs && settings.maxHandoffs !== -1) {
      handoffs = 0
      stop($, 'Limit von ' + settings.maxHandoffs + ' Durchläufen erreicht | Nicht gestarteter Prompt: ' + request.next)
      return result
    }
    // Run after this hook returns: both commands wait for an idle session
    $.clock.after(0, () => handoff($, request))
    return result
  })
}
