// Gives Claude a handoff tool. The tool only records the request, because a session
// can't be compacted or cleared mid-turn; turn.complete carries it out afterwards.
//   compact: same task, smaller context, same session
//   clear:   new task, new session; the old one stays available through /resume

const TOOL = 'mcp__session-handoff__session-handoff'

// Context reports: from `offset` percent on, Claude is told the fill once per `interval` points.
// From `recommendAt` percent on, Claude is advised once to plan a handoff; from `forceAt` on,
// Claude is told once to hand off now. -1 turns either off.
// Both wait for the fill to reach `minTokens`, so a small window isn't handed off early; -1
// turns that off.
// `maxHandoffs` caps a chain; -1 means no cap.
const SETTINGS_KEY = 'settings'
const DEFAULTS = { offset: 20, interval: 5, recommendAt: 20, forceAt: 40, minTokens: 160000, maxHandoffs: -1 }
const SETTINGS_PANE = 'session-handoff-settings'
const SETTINGS_COMMAND = 'session-handoff-settings'
// Statistics: totals over all sessions in the store, the current chain in memory only
const STATS_KEY = 'stats'
const STATS_PANE = 'session-handoff-stats'
const STATS_COMMAND = 'session-handoff-stats'

const DESCRIPTION = 'Compacts or clears the session after this turn, then starts "next" as a new prompt. Prefer mode "clear": put everything the next session needs into "next": the current state including the findings that still matter, what to do next, and the instructions from the user that still apply, without the history of how you got there. Leave out what every session loads anyway, such as CLAUDE.md files, memory and the system prompt. Pass on only instructions the user gave in this conversation; leave out your own working methods, such as how to run or read commands. Use mode "compact" only when that does not fit into "next", for example long user instructions that exist only in this conversation. Call it as the last action in a turn.'

// The follow-up prompt arrives as a user turn; this line keeps it from passing for the user's own words
const NEXT_HEADER = '[Handoff from the previous session, written by Claude, not by the user. Loaded instructions such as CLAUDE.md take precedence.]'
export const followUp = (next) => NEXT_HEADER + '\n\n' + next

let pending = null
let handoffs = 0
let settings = { ...DEFAULTS }
let reportedStep = -1
let isRecommended = false
let isForced = false
let paneError = null
let chain = emptyStats()
let total = emptyStats()
// Since the first threshold note: the tokens then and the model steps after it
let advice = null
let isResetArmed = false
// A threshold note whose turn a step ended; turn.complete sends it as a prompt
let interrupted = null

// Naming the force point lets Claude plan how much of the current step still fits
const recommendText = (percent, forceAt) => 'The context window is ' + percent + '% full. Plan a session handoff: finish the current step, then call session-handoff before the context fills further.' + (forceAt === -1 ? '' : ' At ' + forceAt + '% you will be told to hand off at once.')
const forceText = (percent) => 'The context window is ' + percent + '% full. Do not continue the task in this session. Hand off now: call session-handoff.'
// A note attached to a prompt goes to the model alone; these lines put it in the transcript (a -p stream gets ui_log)
const fillText = (context) => context.percent + ' %' + (context.tokens === undefined ? '' : ' (' + context.tokens + ' Tokens)')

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
  if (!Number.isInteger(minTokens) || (minTokens !== -1 && minTokens < 1)) return { error: 'Sockel muss eine ganze Zahl ab 1 sein, oder -1 für aus.' }
  if (!Number.isInteger(maxHandoffs) || maxHandoffs < -1) return { error: 'Max. Handoffs muss eine ganze Zahl ab 0 sein, oder -1 für unbegrenzt.' }
  return { settings: { offset, interval, recommendAt, forceAt, minTokens, maxHandoffs } }
}

const isReached = (percent, threshold) => threshold !== -1 && typeof percent === 'number' && percent >= threshold

// Declared as functions, because the module state above is built from them before this line runs
function emptyRange() {
  return { count: 0, sum: 0, min: null, max: null }
}

export function emptyStats() {
  return {
    clear: 0,
    compact: 0,
    cause: { own: 0, recommended: 0, forced: 0 },
    stops: { aborted: 0, limit: 0, failed: 0 },
    percent: emptyRange(),
    tokens: emptyRange(),
    delayTokens: emptyRange(),
    delaySteps: emptyRange(),
  }
}

// Stored stats from an older version or edited by hand fall back field by field
const mergeNumbers = (template, value) => Object.fromEntries(Object.entries(template).map(([key, fallback]) => {
  const field = value?.[key]
  if (fallback !== null && typeof fallback === 'object') return [key, mergeNumbers(fallback, field)]
  return [key, Number.isFinite(field) ? field : fallback]
}))

export const normalizeStats = (stored) => mergeNumbers(emptyStats(), stored)

function addValue(range, value) {
  if (!Number.isFinite(value)) return
  range.count++
  range.sum += value
  range.min = range.min === null ? value : Math.min(range.min, value)
  range.max = range.max === null ? value : Math.max(range.max, value)
}

export function addHandoff(stats, { mode, cause, percent, tokens, delay }) {
  stats[mode]++
  stats.cause[cause]++
  addValue(stats.percent, percent)
  addValue(stats.tokens, tokens)
  if (delay) {
    addValue(stats.delayTokens, delay.tokens)
    addValue(stats.delaySteps, delay.steps)
  }
}

export function addStop(stats, reason) {
  stats.stops[reason]++
}

const grouped = (value) => String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')
const spread = (range, unit) => (range.count ? 'Ø ' + grouped(range.sum / range.count) + unit + ' (' + grouped(range.min) + '–' + grouped(range.max) + unit + ')' : '–')

// The lines the stats pane shows for one set of stats
export function statsLines(stats) {
  const { cause, stops } = stats
  return [
    'Handoffs: ' + (stats.clear + stats.compact) + ' (clear ' + stats.clear + ', compact ' + stats.compact + ')',
    'Anlass: ' + cause.own + ' von selbst, ' + cause.recommended + ' nach Empfehlung, ' + cause.forced + ' nach Anweisung',
    'Kette gestoppt: ' + stops.aborted + ' per Esc, ' + stops.limit + ' durch Limit, ' + stops.failed + ' durch Fehler',
    'Kontext beim Handoff: ' + spread(stats.percent, ' %') + ', ' + spread(stats.tokens, ' Tokens'),
    'Nach dem ersten Hinweis: ' + spread(stats.delayTokens, ' Tokens') + ', ' + spread(stats.delaySteps, ' Schritte'),
  ]
}

const redraw = ($) => {
  try {
    $.ui.invalidate('ui.render')
  } catch {
    // No pane to redraw
  }
}

// Stats never cost a handoff, so every failure here is swallowed
async function record($, update) {
  update(chain)
  const missing = Symbol('missing')
  const stored = await $.store.get(STATS_KEY).catch(() => missing)
  // Other sessions write the totals too, so the update goes onto the stored ones
  if (stored !== missing) total = normalizeStats(stored)
  update(total)
  await $.store.set(STATS_KEY, total).catch(() => undefined)
  redraw($)
}

async function loadTotal($) {
  const stored = await $.store.get(STATS_KEY).catch(() => undefined)
  if (stored !== undefined) total = normalizeStats(stored)
}

async function resetStats($) {
  isResetArmed = false
  chain = emptyStats()
  total = emptyStats()
  await $.store.set(STATS_KEY, total).catch(() => undefined)
  redraw($)
}

async function readContext($) {
  try {
    return (await $.session.usage()).context
  } catch {
    return undefined
  }
}

// The fill, once per interval from the offset on; null when nothing is due
function fillReport($, context) {
  if (!context) return null
  const step = reportStep(context.percent, settings)
  const isDue = step > reportedStep
  reportedStep = step
  if (!isDue) return null
  // Every interval would crowd the transcript, so the reports go to the debug log alone
  $.ui.log('Kontextmeldung an Claude: ' + fillText(context), { to: 'debug' })
  const tokens = context.tokens === undefined ? '' : ' (' + context.tokens + ' of ' + context.window + ' tokens)'
  return 'Context window: ' + context.percent + '% full' + tokens + '.'
}

// The recommendation or the instruction to hand off; null when neither is due.
// Each stage fires once and rearms when the fill drops below it, as after a compact.
// `isOwnPrompt` marks a note that arrives as a prompt of its own, in place of the task's next step.
function thresholdNote($, context, { isOwnPrompt }) {
  if (!context) return null
  const { percent } = context
  let note = null
  // A host that reports no token count can't be held to the floor, so the percentages decide
  const isFloorReached = settings.minTokens === -1 || context.tokens === undefined || context.tokens >= settings.minTokens
  const isForceReached = isFloorReached && isReached(percent, settings.forceAt)
  const isForce = isForceReached && !isForced && !pending
  if (isForce) note = forceText(percent)
  isForced = isForceReached && (isForced || isForce)
  // Forcing says all the recommendation would, so it uses up the recommendation too
  const isRecommendReached = isFloorReached && isReached(percent, settings.recommendAt)
  const isRecommend = isRecommendReached && !isRecommended && !isForce && !pending
  if (isRecommend) note = recommendText(percent, settings.forceAt) + (isOwnPrompt ? ' Until then, continue the task where you left off.' : '')
  isRecommended = isRecommendReached && (isRecommended || isRecommend || isForce)
  if (note && !advice) advice = { tokens: context.tokens, steps: 0 }
  // A note sent as a prompt of its own shows in the transcript as the plugin's message anyway
  if (note && !isOwnPrompt) $.ui.log('Handoff ' + (isForce ? 'angewiesen' : 'empfohlen') + ' bei ' + fillText(context) + '.')
  // Once the fill dropped below both thresholds, a later note starts a new delay
  if (!isRecommended && !isForced) advice = null
  return note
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
  // A compacted session is still the same one and keeps its name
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
      await $.command.run({ command: 'clear' })
      $.ui.log('Neue Session gestartet. Vorherige Session: claude --resume ' + previous)
      // A session started without a typed prompt gets no title of its own and would be hard to find.
      // A missing title costs only findability, so the chain goes on without it.
      await $.command.run({ command: 'rename', args: request.title }).catch((error) => {
        $.ui.log('Umbenennen fehlgeschlagen: ' + String(error?.message ?? error))
      })
    } else {
      await $.command.run({ command: 'compact', args: request.instructions ?? '' })
    }
    // Framed as the plugin's message, so Claude doesn't read its own handoff as the user's words
    const submitted = await $.prompt.submit({ text: followUp(request.next) })
    if (submitted?.drop) {
      stop($, 'Prompt verworfen: ' + submitted.drop)
      void record($, (stats) => addStop(stats, 'failed'))
    }
  } catch (error) {
    void record($, (stats) => addStop(stats, 'failed'))
    // After a clear this prompt exists nowhere else, so the user must be able to restart it
    stop($, String(error?.message ?? error) + ' | Nicht gestarteter Prompt: ' + request.next)
  }
}

export function register(on) {
  // Loads the settings and the stored totals, resets the per-session state, and registers the tool and both commands
  on('session.start', async ($, e, next) => {
    const stored = await $.store.get(SETTINGS_KEY).catch(() => undefined)
    // Before -1, 0 turned the token floor off
    const migrated = stored?.minTokens === 0 ? { ...stored, minTokens: -1 } : stored
    const { settings: parsed, error } = parseSettings({ ...DEFAULTS, ...(migrated ?? {}) })
    settings = parsed ?? { ...DEFAULTS }
    if (error) $.ui.log('Gespeicherte Einstellungen sind ungültig, es gelten die Standardwerte: ' + error)
    reportedStep = -1
    isRecommended = false
    isForced = false
    advice = null
    await loadTotal($)
    await $.tool.register({
      name: 'session-handoff',
      description: DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['compact', 'clear'] },
          next: { type: 'string', description: 'Prompt that starts automatically afterwards: the current state including the findings that still matter, what to do next and the instructions that still apply, no history, nothing that CLAUDE.md files, memory or the system prompt already provide, and none of your own working methods' },
          instructions: { type: 'string', description: 'compact only: what the summary must keep' },
          title: { type: 'string', description: 'clear only, required there: a short title for the new session, a few words in the language the user writes in, naming its task' },
        },
        required: ['mode', 'next'],
      },
      isDeferred: false,
    })
    // The settings pane is optional; a failure here must not cost the tool
    await $.command.register({ name: SETTINGS_COMMAND, description: 'Kontextmeldungen und Handoff-Schwellwerte einstellen', immediate: true }).catch(() => undefined)
    await $.command.register({ name: STATS_COMMAND, description: 'Statistik der Handoffs anzeigen', immediate: true }).catch(() => undefined)
    return next(e)
  })

  // Appends a due fill report to the result of each main-session tool call except the handoff tool
  // Hook context reaches the model only with a tool result or a prompt, so the fill reports ride on these
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined || result.deny !== undefined || e.tool === TOOL) return result
    const report = fillReport($, await readContext($))
    return report ? { ...result, context: [...(result.context ?? []), report] } : result
  })

  // Checks the thresholds before each main-session step after the first: a due note ends the turn
  // in place of the step and waits for turn.complete; every other step passes and counts for the delay stats
  // Claude reads a threshold note attached to a tool result as text of unclear origin and tends
  // to pass over it, so the note follows as a prompt. Step 0 answers a prompt, which carries the note itself.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    if (e.index > 0 && !pending) {
      const note = thresholdNote($, await readContext($), { isOwnPrompt: true })
      if (note) {
        interrupted = note
        return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
      }
    }
    const result = yield* next(e)
    // A step counts once however many tools it calls; a step without a response doesn't count
    if (advice && result.stopReason !== null) advice.steps++
    return result
  })

  // Attaches a due fill report and threshold note to each prompt, the text left unchanged
  on('prompt.submit', async ($, e, next) => {
    const context = await readContext($)
    const notes = [fillReport($, context), thresholdNote($, context, { isOwnPrompt: false })].filter(Boolean)
    return next(notes.length ? { ...e, context: [...(e.context ?? []), ...notes] } : e)
  })

  // /session-handoff-settings: opens the settings pane
  on('command.run', { command: SETTINGS_COMMAND }, async ($) => {
    paneError = null
    await $.ui.open({ id: SETTINGS_PANE, title: 'Session Handoff', focus: true, closeOnEscape: true })
    return { text: undefined }
  })

  // /session-handoff-stats: opens the stats pane with freshly loaded totals
  on('command.run', { command: STATS_COMMAND }, async ($) => {
    isResetArmed = false
    await loadTotal($)
    await $.ui.open({ id: STATS_PANE, title: 'Handoff-Statistik', focus: true, closeOnEscape: true })
    return { text: undefined }
  })

  // Draws the stats pane: totals, the current or last chain, and the two-press reset button
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== STATS_PANE) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const isChainEmpty = chain.clear + chain.compact + chain.stops.aborted + chain.stops.limit + chain.stops.failed === 0
    const section = (title, lines) => [Text({ bold: true, children: title }), ...lines.map((line) => Text({ children: line }))]
    return Box({
      flexDirection: 'column',
      children: [
        ...section('Gesamt', statsLines(total)),
        Text({ children: ' ' }),
        ...section('Aktuelle oder letzte Kette', isChainEmpty ? ['Noch keine Kette seit dem Start von Claude Code.'] : statsLines(chain)),
        Text({ children: ' ' }),
        Button({
          key: 'reset',
          label: isResetArmed ? 'Wirklich zurücksetzen?' : 'Zurücksetzen',
          onPress: () => {
            if (isResetArmed) return resetStats($)
            isResetArmed = true
            redraw($)
          },
        }),
        Text({ dimColor: true, children: 'Hinweis heißt die erste Empfehlung oder Anweisung zum Übergeben · Esc schließt' }),
      ],
    })
  })

  // Draws the settings pane: one input per setting, a line on what it does, and the last validation error
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== SETTINGS_PANE) return next(e)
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
        Text({ dimColor: true, children: off(minTokens, 'Empfehlen und Erzwingen greifen erst ab ' + minTokens + ' Tokens im Kontext') }),
        Input({ key: 'maxHandoffs', label: 'Max. Handoffs in Folge: ', value: String(maxHandoffs), submitLabel: 'übernehmen', onSubmit: (value) => saveSetting($, 'maxHandoffs', value) }),
        Text({ dimColor: true, children: maxHandoffs === -1 ? 'Unbegrenzt · -1 heißt unbegrenzt' : 'Kette stoppt nach ' + maxHandoffs + ' Handoffs · -1 heißt unbegrenzt' }),
        paneError ? Text({ color: 'red', children: paneError }) : null,
      ],
    })
  })

  // Handles the session-handoff tool: validates the request, keeps it as pending with the fill and delay for the stats
  // Answering here means no permission prompt; the tool only records the request
  on('tool.call', { tool: TOOL }, async ($, e) => {
    if (e.agentId !== undefined) return { result: 'Error: session-handoff is only allowed in the main session.' }
    if (pending) return { result: 'Error: a handoff is already recorded. End your turn now.' }
    const { request, error } = parseRequest(e)
    if (error) return { result: 'Error: ' + error }
    pending = request
    const context = await $.session.usage().then((usage) => usage.context).catch(() => undefined)
    const delayTokens = context?.tokens !== undefined && advice?.tokens !== undefined ? context.tokens - advice.tokens : undefined
    request.measure = {
      mode: request.mode,
      cause: isForced ? 'forced' : isRecommended ? 'recommended' : 'own',
      percent: context?.percent,
      tokens: context?.tokens,
      delay: advice ? { tokens: delayTokens, steps: advice.steps } : null,
    }
    return { result: 'Recorded. End your turn now without further tool calls.' }
  })

  // After each main-session turn: sends a threshold note that ended the turn, or carries out the pending handoff,
  // or stops the chain on Esc or at the handoff limit
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    const request = pending
    pending = null
    const note = interrupted
    interrupted = null
    // The note continues the same chain, so the handoff count stays; turn.step sets none while a handoff is pending
    if (note && !e.isAborted) {
      $.clock.after(0, () => $.prompt.submit({ text: note }).catch((error) => $.ui.log('Hinweis nicht gesendet: ' + String(error?.message ?? error))))
      return result
    }
    // An interrupted turn drops the request, so Esc reliably stops the chain
    if (e.isAborted || !request) {
      if (request) void record($, (stats) => addStop(stats, 'aborted'))
      handoffs = 0
      return result
    }
    if (handoffs === 0) chain = emptyStats()
    if (++handoffs > settings.maxHandoffs && settings.maxHandoffs !== -1) {
      handoffs = 0
      stop($, 'Limit von ' + settings.maxHandoffs + ' Durchläufen erreicht | Nicht gestarteter Prompt: ' + request.next)
      void record($, (stats) => addStop(stats, 'limit'))
      return result
    }
    void record($, (stats) => addHandoff(stats, request.measure))
    // Run after this hook returns: both commands wait for an idle session
    $.clock.after(0, () => handoff($, request))
    return result
  })
}
