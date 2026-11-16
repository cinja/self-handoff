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
// Prompt origins that start a new chain: the user's own, typed or remote, and the SDK host's
const USER_ORIGINS = new Set(['composer', 'bridge', 'sdk'])

const DESCRIPTION = 'Compacts or clears the session after this turn, then starts "next" as a new prompt. Prefer mode "clear": put everything the next session needs into "next": the current state including the findings that still matter, what to do next, and the instructions from the user that still apply, without the history of how you got there. Leave out what every session loads anyway, such as CLAUDE.md files, memory and the system prompt. Pass on only instructions the user gave in this conversation; leave out your own working methods, such as how to run or read commands. Use mode "compact" only when that does not fit into "next", for example long user instructions that exist only in this conversation. Call it as the last action in a turn.'

// The follow-up prompt arrives as a user turn; this line keeps it from passing for the user's own words
const NEXT_HEADER = '[Handoff from the previous session, written by Claude, not by the user. Loaded instructions such as CLAUDE.md take precedence.]'
export const followUp = (next) => NEXT_HEADER + '\n\n' + next

// Naming the force point lets Claude plan how much of the current step still fits
const recommendationText = (percent, forceAt) => 'The context window is ' + percent + '% full. Plan a session handoff: finish the current step, then call session-handoff before the context fills further.' + (forceAt === -1 ? '' : ' At ' + forceAt + '% you will be told to hand off at once.') + ' Until then, continue the task where you left off.'
const instructionText = (percent) => 'The context window is ' + percent + '% full. Do not continue the task in this session. Hand off now: call session-handoff.'

let settings = { ...DEFAULTS }
let paneError = null
// The handoff Claude asked for in this turn
let pending = null
// Handoffs since the user's last prompt
let handoffs = 0
let reportedStep = -1
// Whether the recommendation or the instruction went out since the fill last was below its threshold
let isRecommendationSent = false
let isInstructionSent = false

// Settings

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
  if (!Number.isInteger(offset) || offset < 0 || offset > 100) return { error: 'Offset must be a whole number from 0 to 100.' }
  if (!Number.isInteger(interval) || interval < 1 || interval > 100) return { error: 'Interval must be a whole number from 1 to 100.' }
  if (!isThreshold(recommendAt)) return { error: 'Recommend at must be a whole number from 1 to 100, or -1 for off.' }
  if (!isThreshold(forceAt)) return { error: 'Force at must be a whole number from 1 to 100, or -1 for off.' }
  if (recommendAt !== -1 && forceAt !== -1 && forceAt <= recommendAt) return { error: 'Force at must be above recommend at.' }
  if (!Number.isInteger(minTokens) || (minTokens !== -1 && minTokens < 1)) return { error: 'Minimum tokens must be a whole number of at least 1, or -1 for off.' }
  if (!Number.isInteger(maxHandoffs) || maxHandoffs < -1) return { error: 'Max handoffs must be a whole number of at least 0, or -1 for no limit.' }
  return { settings: { offset, interval, recommendAt, forceAt, minTokens, maxHandoffs } }
}

async function loadSettings($) {
  const stored = await $.store.get(SETTINGS_KEY).catch(() => undefined)
  // Before -1, 0 turned the token floor off
  const migrated = stored?.minTokens === 0 ? { ...stored, minTokens: -1 } : stored
  const { settings: parsed, error } = parseSettings({ ...DEFAULTS, ...(migrated ?? {}) })
  settings = parsed ?? { ...DEFAULTS }
  if (error) $.ui.log('Stored settings are invalid, using the defaults: ' + error)
}

async function saveSetting($, field, value) {
  const { settings: parsed, error } = parseSettings({ ...settings, [field]: value.trim() })
  paneError = error ?? null
  if (parsed) {
    // A changed scale reports the current fill again at the next chance
    if (parsed.offset !== settings.offset || parsed.interval !== settings.interval) reportedStep = -1
    if (parsed.recommendAt !== settings.recommendAt) isRecommendationSent = false
    if (parsed.forceAt !== settings.forceAt) isInstructionSent = false
    settings = parsed
    await $.store.set(SETTINGS_KEY, settings)
  }
  $.ui.invalidate('ui.render')
}

// Context fill

async function readContext($) {
  try {
    return (await $.session.usage()).context
  } catch {
    return undefined
  }
}

// -1 below the offset, else how many intervals the fill is past it
export function reportStep(percent, { offset, interval }) {
  if (typeof percent !== 'number' || percent < offset) return -1
  return Math.floor((percent - offset) / interval)
}

// The fill, once per interval from the offset on; null when nothing is due
function fillReport($, context) {
  if (!context) return null
  const step = reportStep(context.percent, settings)
  const isDue = step > reportedStep
  reportedStep = step
  if (!isDue) return null
  // Every interval would crowd the transcript, so the reports go to the debug log alone
  const tokens = context.tokens === undefined ? '' : ' (' + context.tokens + ' tokens)'
  $.ui.log('Fill report to Claude: ' + context.percent + ' %' + tokens, { to: 'debug' })
  const window = context.tokens === undefined ? '' : ' (' + context.tokens + ' of ' + context.window + ' tokens)'
  return 'Context window: ' + context.percent + '% full' + window + '.'
}

// Threshold notes

// Whether the fill is at or past a threshold; -1 is off. Both thresholds wait for the token floor;
// a host that reports no token count can't be held to it, so the percentages decide.
function isPast(context, threshold) {
  if (!context || threshold === -1 || typeof context.percent !== 'number') return false
  const isFloorReached = settings.minTokens === -1 || context.tokens === undefined || context.tokens >= settings.minTokens
  return isFloorReached && context.percent >= threshold
}

// Each note goes out once and rearms when the fill drops below its threshold, as after a compact
function rearmNotes(context) {
  if (!context) return
  if (!isPast(context, settings.forceAt)) isInstructionSent = false
  if (!isPast(context, settings.recommendAt)) isRecommendationSent = false
}

const shouldSubmitInstruction = (context) => isPast(context, settings.forceAt) && !isInstructionSent
const shouldSubmitRecommendation = (context) => isPast(context, settings.recommendAt) && !isRecommendationSent

// A plugin's prompt runs once the session is idle, so it follows the turn the step ended.
// Callers don't await it: the submit resolves only when that next turn starts.
async function submitNote($, note) {
  try {
    const submitted = await $.prompt.submit({ text: note })
    if (submitted?.drop) $.ui.log('Note dropped: ' + submitted.drop)
  } catch (error) {
    $.ui.log('Note not sent: ' + String(error?.message ?? error))
  }
}

function submitInstruction($, context) {
  isInstructionSent = true
  // The instruction says all the recommendation would, so it uses up the recommendation too
  isRecommendationSent = true
  void submitNote($, instructionText(context.percent))
}

function submitRecommendation($, context) {
  isRecommendationSent = true
  void submitNote($, recommendationText(context.percent, settings.forceAt))
}

// Ends the running turn with its tools; the note the mod submits next is what Claude continues from
async function abortTurn($, turnId) {
  await $.turn.abort({ turnId }).catch((error) => $.ui.log('Turn not aborted: ' + String(error?.message ?? error)))
}

// Handoff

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
  $.ui.log('Chain stopped: ' + reason)
  $.ui.notify('Chain stopped: ' + reason)
}

async function handoff($, request) {
  try {
    if (request.mode === 'clear') {
      const previous = await $.session.id()
      await $.command.run({ command: 'clear' })
      $.ui.log('New session started. Previous session: claude --resume ' + previous)
      // A session started without a typed prompt gets no title of its own and would be hard to find.
      // A missing title costs only findability, so the chain goes on without it.
      await $.command.run({ command: 'rename', args: request.title }).catch((error) => {
        $.ui.log('Rename failed: ' + String(error?.message ?? error))
      })
    } else {
      await $.command.run({ command: 'compact', args: request.instructions ?? '' })
    }
    // Framed as the plugin's message, so Claude doesn't read its own handoff as the user's words
    const submitted = await $.prompt.submit({ text: followUp(request.next) })
    if (submitted?.drop) stop($, 'Prompt dropped: ' + submitted.drop)
  } catch (error) {
    // After a clear this prompt exists nowhere else, so the user must be able to restart it
    stop($, String(error?.message ?? error) + ' | Prompt not started: ' + request.next)
  }
}

// Event handlers, in the order a turn meets them

export function register(on) {
  // Loads the settings, resets the per-session state, and registers the tool and the settings command
  on('session.start', async ($, e, next) => {
    await loadSettings($)
    reportedStep = -1
    isRecommendationSent = false
    isInstructionSent = false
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
    await $.command.register({ name: SETTINGS_COMMAND, description: 'Set context reports and handoff thresholds', immediate: true }).catch(() => undefined)
    return next(e)
  })

  // Starts a new chain at each prompt from the user or the SDK host; the mod's own prompts and
  // notifications continue the current one
  on('prompt.submit', async ($, e, next) => {
    if (USER_ORIGINS.has(e.origin?.kind)) handoffs = 0
    return next(e)
  })

  // Checks the thresholds before each main-session step: a due note aborts the turn and follows as a
  // prompt. Claude reads a note attached to a tool result as text of unclear origin and tends to pass
  // over it, while a prompt of its own shows in the transcript as the plugin's message.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined || pending) return yield* next(e)
    const context = await readContext($)
    rearmNotes(context)
    if (shouldSubmitInstruction(context)) {
      await abortTurn($, e.turnId)
      submitInstruction($, context)
    } else if (shouldSubmitRecommendation(context)) {
      await abortTurn($, e.turnId)
      submitRecommendation($, context)
    }
    return yield* next(e)
  })

  // Appends a due fill report to the result of each main-session tool call except the handoff tool.
  // Hook context reaches the model only with a tool result or a prompt; a prompt can't move the fill,
  // which is the last response's, so the reports ride on tool results alone.
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined || result.deny !== undefined || e.tool === TOOL) return result
    const report = fillReport($, await readContext($))
    return report ? { ...result, context: [...(result.context ?? []), report] } : result
  })

  // Handles the session-handoff tool: validates the request and keeps it as pending.
  // Answering here means no permission prompt; the tool only records the request.
  on('tool.call', { tool: TOOL }, async (_, e) => {
    if (e.agentId !== undefined) return { result: 'Error: session-handoff is only allowed in the main session.' }
    if (pending) return { result: 'Error: a handoff is already recorded. End your turn now.' }
    const { request, error } = parseRequest(e)
    if (error) return { result: 'Error: ' + error }
    pending = request
    return { result: 'Recorded. End your turn now without further tool calls.' }
  })

  // After each main-session turn: carries out the pending handoff, or stops the chain on Esc or at the handoff limit
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    const request = pending
    pending = null
    // An interrupted turn drops the request, so Esc reliably stops the chain. The count stays: after Esc
    // only the user's next prompt goes on, which starts a new chain, and a note's abort continues this one.
    if (e.isAborted || !request) return result
    if (++handoffs > settings.maxHandoffs && settings.maxHandoffs !== -1) {
      handoffs = 0
      stop($, 'Limit of ' + settings.maxHandoffs + ' handoffs reached | Prompt not started: ' + request.next)
      return result
    }
    // Run after this hook returns: both commands wait for an idle session
    $.clock.after(0, () => handoff($, request))
    return result
  })

  // /session-handoff-settings: opens the settings pane
  on('command.run', { command: SETTINGS_COMMAND }, async ($) => {
    paneError = null
    await $.ui.open({ id: SETTINGS_PANE, title: 'Session Handoff', focus: true, closeOnEscape: true })
    return { text: undefined }
  })

  // Draws the settings pane: one input per setting, a line on what it does, and the last validation error
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== SETTINGS_PANE) return next(e)
    const { Box, Text, Input } = $.ui.resolve(e)
    const { offset, interval, recommendAt, forceAt, minTokens, maxHandoffs } = settings
    const off = (value, text) => (value === -1 ? 'Off' : text) + ' · -1 means off'
    return Box({
      flexDirection: 'column',
      children: [
        Text({ children: 'From the offset on, Claude learns every interval points how full the context is.' }),
        Input({ key: 'offset', label: 'Offset (%): ', value: String(offset), submitLabel: 'apply', autoFocus: true, onSubmit: (value) => saveSetting($, 'offset', value) }),
        Input({ key: 'interval', label: 'Interval (points): ', value: String(interval), submitLabel: 'apply', onSubmit: (value) => saveSetting($, 'interval', value) }),
        Text({ dimColor: true, children: 'Reports at ' + [0, 1, 2].map((i) => offset + i * interval).filter((p) => p <= 100).join(' %, ') + ' % … · Enter applies, Esc closes' }),
        Input({ key: 'recommendAt', label: 'Recommend handoff at (%): ', value: String(recommendAt), submitLabel: 'apply', onSubmit: (value) => saveSetting($, 'recommendAt', value) }),
        Text({ dimColor: true, children: off(recommendAt, 'One recommendation to Claude at ' + recommendAt + ' %') }),
        Input({ key: 'forceAt', label: 'Force handoff at (%): ', value: String(forceAt), submitLabel: 'apply', onSubmit: (value) => saveSetting($, 'forceAt', value) }),
        Text({ dimColor: true, children: off(forceAt, 'One instruction to Claude at ' + forceAt + ' % to hand off at once') }),
        Input({ key: 'minTokens', label: 'Minimum tokens: ', value: String(minTokens), submitLabel: 'apply', onSubmit: (value) => saveSetting($, 'minTokens', value) }),
        Text({ dimColor: true, children: off(minTokens, 'Recommend and force apply only from ' + minTokens + ' tokens in context on') }),
        Input({ key: 'maxHandoffs', label: 'Max handoffs per chain: ', value: String(maxHandoffs), submitLabel: 'apply', onSubmit: (value) => saveSetting($, 'maxHandoffs', value) }),
        Text({ dimColor: true, children: maxHandoffs === -1 ? 'No limit · -1 means no limit' : 'Chain stops after ' + maxHandoffs + ' handoffs · -1 means no limit' }),
        paneError ? Text({ color: 'red', children: paneError }) : null,
      ],
    })
  })
}
