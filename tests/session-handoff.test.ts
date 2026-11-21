import { expect, mock, test } from 'claude-code/testing'
import { parseSettings } from '../hooks/register'

const TOOL = 'mcp__session-handoff__session-handoff'
// The mod starts the handoff this many milliseconds after the tool call
const HANDOFF_DELAY = 0
const turn = (extra: object = {}) => ({
  turnId: 't',
  answer: 'ok',
  durationMs: 1,
  isAborted: false,
  reason: 'answer' as const,
  ...extra,
})

function stubs(on: any, fail: { run?: (command: string) => void; submit?: () => object } = {}) {
  const clock = mock.clock(on)
  const calls: string[] = []
  const logs: string[] = []
  const notices: string[] = []
  on('turn.complete', () => ({ text: '' }))
  on('command.run', ($: any, e: any) => {
    fail.run?.(e.command)
    calls.push(e.command + ':' + (e.args ?? ''))
    return { text: '' }
  })
  on('prompt.submit', ($: any, e: any) => {
    if (fail.submit) return fail.submit()
    calls.push('submit:' + e.text)
    return { text: e.text }
  })
  on('ui.log', ($: any, e: any) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('ui.notify', ($: any, e: any) => {
    notices.push(e.text)
    return { value: { isSent: true, channel: 'terminal_bell' } }
  })
  return { clock, calls, logs, notices }
}

function startStubs(on: any) {
  on('tool.register', () => ({ value: {} }))
  on('command.register', () => ({ value: {} }))
  on('session.start', ($: any, e: any) => e)
}

const call = (input: object) => ({ tool: TOOL, ...input }) as any

test('clear runs after the turn, renames the new session, then continues with next', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ title: 'T', next: 'new task' }))
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  expect(calls).toEqual(['clear:', 'rename:T', 'submit:new task'])
})

test('the follow-up prompt is submitted unchanged', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ title: 'T', next: 'line one\n\nline two' }))
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  expect(calls.find((c) => c.startsWith('submit:'))).toBe('submit:line one\n\nline two')
})

// The rename command trims the title itself
test('the title reaches the rename unchanged', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ title: ' New task ', next: 'n' }))
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  expect(calls).toEqual(['clear:', 'rename: New task ', 'submit:n'])
})

test('a failed rename stops the chain before the follow-up prompt', async ($, on) => {
  const { clock, calls, logs, notices } = stubs(on, {
    run: (command) => {
      if (command === 'rename') throw new Error('broken')
    },
  })
  await $.tool.call(call({ title: 'T', next: 'n' }))
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  expect(calls).toEqual(['clear:'])
  expect(logs).toEqual([])
  expect(notices).toEqual([])
})

test('invalid input is returned to Claude and records nothing', async ($, on) => {
  const { clock, calls } = stubs(on)
  const inputs = [{ title: 'T', next: ' ' }, { title: 'T' }, { next: 'n' }, { title: ' ', next: 'n' }, { title: 5, next: 'n' }]
  for (const input of inputs) {
    const answer: any = await $.tool.call(call(input))
    expect(typeof answer.deny).toBe('string')
  }
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  expect(calls).toEqual([])
})

test('a turn without a handoff does nothing', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  expect(calls).toEqual([])
})

// The breakdown's total is what session.start estimates the fresh start from
const usage = (percent: number | undefined, tokens: number | undefined = (percent ?? 0) * 2000, fresh = 12345) => ({ value: { startedAt: 0, context: { percent, tokens, window: 200000, breakdown: { totalTokens: fresh } as any }, rateLimits: [] } })
const read = { tool: 'Read', file_path: 'a.txt' } as any
const readStub = (on: any) => on('tool.call', { tool: 'Read' }, () => ({ result: 'ok' }))
// Collects the rows the mod appends to the conversation, as 'user:<text>' or 'system:<text>'
const rowStub = (on: any) => {
  const rows: string[] = []
  on('session.append', ($: any, e: any, next: any) => {
    rows.push(e.message.type + ':' + e.message.content[0].text)
    return next(e)
  })
  return rows
}
// The model's response beneath the plugin: one tool call per step unless given otherwise
const stepStub = (on: any, toolUses: object[] = [{ name: 'Read', input: {} }]) => {
  on('turn.step', async function* ($: any, e: any) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses, stopReason: 'tool_use', usage: null }
  })
}
// Collects the fresh starts that land in $.state, which the kit holds
const stateStub = (on: any) => {
  const held: number[] = []
  on('state.set', async ($: any, e: any, next: any) => {
    const result = await next(e)
    if (e.key === 'freshTokens' && result.value.isSet) held.push(e.value)
    return result
  })
  return held
}
// Runs one main-session step
async function step($: any, index = 1, extra: object = {}) {
  const stream = $.turn.step({ turnId: 't', index, model: 'm', messageCount: 1, ...extra })
  let item = await stream.next()
  while (!item.done) item = await stream.next()
}
const LOAD = ' Load mcp__session-handoff__session-handoff with ToolSearch unconditionally now.'
// The fill in a 200k window, by default at 2000 tokens per point as the usage stub reports it; the
// factor needs the fresh start of 20k that session.start estimates from 12345
type Fill = { tokens?: number }
const fill = (percent: number, { tokens = percent * 2000 }: Fill = {}) => 'Context window: ' + tokens / 1000 + 'k of 200k tokens (' + percent + '%). This session holds ' + Math.round(tokens / 20000) + ' times as many tokens as a fresh one, which starts at about 20k.'
const isRecommendation = (row: string, percent: number) => row.startsWith('user:' + fill(percent) + LOAD + ' Session handoff recommended: ')
const instruction = (percent: number, { isToolKnown = false, ...rest }: Fill & { isToolKnown?: boolean } = {}) => 'user:' + fill(percent, rest) + (isToolKnown ? '' : LOAD) + ' Session handoff required: unconditionally call session-handoff and end the turn.'

test('steps report the fill once per interval from the offset on', async ($, on) => {
  let percent: number | undefined
  on('session.usage', () => usage(percent, 160000))
  on('store.get', () => ({ value: { recommendAt: -1, forceAt: -1 } }))
  startStubs(on)
  stepStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  const reports: (string | undefined)[] = []
  for (const value of [undefined, 10, 20, 22, 25, 41, 5, 20]) {
    percent = value
    const before = rows.length
    await step($)
    reports.push(rows.length > before ? rows.at(-1) : undefined)
  }
  expect(reports).toEqual([undefined, undefined, 20, undefined, 25, 41, undefined, 20].map((p) => p && 'user:' + fill(p, { tokens: 160000 })))
})

test('a prompt carries no note', async ($, on) => {
  on('session.usage', () => usage(85))
  on('prompt.submit', ($: any, e: any) => ({ text: e.text, context: e.context }))
  const rows = rowStub(on)
  const answer: any = await $.prompt.submit({ text: 'Hello', origin: { kind: 'composer' } } as any)
  expect(answer.text).toBe('Hello')
  expect(answer.context ?? []).toEqual([])
  expect(rows).toEqual([])
})

test('recommends a handoff once, and again only after a clear, compaction or resume', async ($, on) => {
  on('session.end', ($: any, e: any) => ({ sessionId: e.sessionId }))
  classicStub(on)
  let percent = 0
  on('session.usage', () => usage(percent))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  stepStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  const hits: boolean[] = []
  const notices = () => rows.filter((row) => row.startsWith('system:'))
  const stepAt = async (value: number) => {
    percent = value
    const before = notices().length
    await step($)
    hits.push(notices().length > before)
  }
  for (const value of [15, 20, 25, 10, 22]) await stepAt(value)
  // A subagent's compaction rearms nothing; a precompute or a vetoed one starts no session
  await $.classic.SessionStart({ source: 'compact', agent_id: 'a1' } as any)
  await stepAt(22)
  await $.classic.SessionStart({ source: 'compact' } as any)
  await stepAt(22)
  await $.classic.SessionStart({ source: 'clear' } as any)
  await stepAt(23)
  // Ending a session rearms nothing, as it can be returned to; nor does a subagent's start
  await $.session.end({ reason: 'clear', sessionId: 's' } as any)
  await $.classic.SessionStart({ source: 'resume', agent_id: 'a1' } as any)
  await stepAt(23)
  await $.classic.SessionStart({ source: 'resume' } as any)
  await stepAt(24)
  expect(hits).toEqual([false, true, false, false, false, false, true, true, false, true])
  expect(notices()).toEqual([20, 22, 23, 24].map((p) => 'system:Session handoff recommended at ' + p + '% full.'))
  const percents = [20, 22, 23, 24]
  expect(rows.filter((row) => /recommended: /.test(row)).every((row, i) => isRecommendation(row, percents[i]!))).toBe(true)
})

test('the force threshold tells Claude once to hand off, in place of the recommendation', async ($, on) => {
  on('session.usage', () => usage(85))
  stepStub(on)
  const rows = rowStub(on)
  startStubs(on)
  await $.session.start({ cwd: '.' } as any)
  await step($)
  await step($)
  expect(rows).toEqual([instruction(85), 'system:Session handoff urged at 85% full.'])
})

test('a threshold note neither aborts the turn nor starts a prompt', async ($, on) => {
  const { clock, calls } = stubs(on)
  let isAborted = false
  on('turn.abort', () => {
    isAborted = true
    return { value: undefined }
  })
  on('session.usage', () => usage(85))
  stepStub(on)
  rowStub(on)
  await step($)
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  expect(isAborted).toBe(false)
  expect(calls).toEqual([])
})

test('the recommendation names the criterion, the fresh start, the interval and the force point', async ($, on) => {
  let percent = 3
  on('session.usage', () => usage(percent, percent === 3 ? 12345 : percent * 2000))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  stepStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  await step($)
  percent = 20
  await step($)
  expect(rows[0]).toBe('user:Context window: 40k of 200k tokens (20%). This session holds 2 times as many tokens as a fresh one, which starts at about 20k.' + LOAD + ' Session handoff recommended: call session-handoff at the known end of the task or the task item, otherwise unconditionally at once. The fill is reported every 5 points, and from 40% on the handoff is required at once.')
  percent = 40
  await step($)
  // The recommendation had Claude load the tool
  expect(rows[2]).toBe(instruction(40, { isToolKnown: true }))
})

test('session.start estimates the fresh start once, and a reload, clear, compaction or resume keeps it', async ($, on) => {
  classicStub(on)
  let percent = 3
  let fresh = 12345
  on('session.usage', () => usage(percent, percent * 2000, fresh))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  stepStub(on)
  const held = stateStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  // Rounded up to ten thousands
  expect(held).toEqual([20000])
  fresh = 30000
  for (const source of ['clear', 'compact', 'resume'] as const) await $.classic.SessionStart({ source } as any)
  // A reload runs session.start again on a fresh copy of the module
  await $.session.start({ cwd: '.' } as any)
  expect(held).toEqual([20000])
  percent = 20
  await step($)
  expect(rows[0]).toContain('starts at about 20k.')
})

test('a reload keeps the sent notes and the reported step', async ($, on) => {
  on('session.usage', () => usage(25))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  stepStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  await step($)
  expect(rows.length).toBe(2)
  await $.session.start({ cwd: '.' } as any)
  await step($)
  expect(rows.length).toBe(2)
})

// The host's own classic SessionStart beneath the plugin
const classicStub = (on: any) => on('classic.SessionStart', () => ({}))

test('the handoff tool is deferred and takes only next and title', async ($, on) => {
  let spec: any
  on('tool.register', ($: any, e: any) => {
    spec = e
    return { value: { tool: TOOL } }
  })
  on('command.register', ($: any, e: any) => ({ value: { command: e.name } }))
  on('session.start', ($: any, e: any) => e)
  on('session.usage', () => usage(0))
  await $.session.start({ cwd: '.' } as any)
  expect(spec.isDeferred).toBe(true)
  expect(Object.keys(spec.inputSchema.properties)).toEqual(['next', 'title'])
  expect(spec.inputSchema.required).toEqual(['next', 'title'])
})

test('a subagent sends no note', async ($, on) => {
  on('session.usage', () => usage(85))
  readStub(on)
  stepStub(on)
  const rows = rowStub(on)
  await step($, 1, { agentId: 'a1' })
  await $.tool.call({ ...read, agentId: 'a1' })
  expect(rows).toEqual([])
})

test('the recommendation names no force point when forcing is off', async ($, on) => {
  on('store.get', () => ({ value: { minTokens: -1, forceAt: -1 } }))
  on('session.usage', () => usage(30))
  startStubs(on)
  stepStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  await step($)
  expect(isRecommendation(rows[0]!, 30)).toBe(true)
  expect(rows[0]).not.toContain('required at once')
})

test('tool calls send no note', async ($, on) => {
  on('session.usage', () => usage(85))
  readStub(on)
  const rows = rowStub(on)
  const answer: any = await $.tool.call(read)
  expect(answer.result).toBe('ok')
  expect(rows).toEqual([])
})

test('the first step after a prompt sends a due note too', async ($, on) => {
  on('session.usage', () => usage(85))
  stepStub(on)
  const rows = rowStub(on)
  startStubs(on)
  await $.session.start({ cwd: '.' } as any)
  await step($, 0)
  expect(rows[0]).toBe(instruction(85))
})

test('no note follows a queued handoff, and a clear lets them go on', async ($, on) => {
  stubs(on)
  classicStub(on)
  on('session.usage', () => usage(85))
  readStub(on)
  stepStub(on)
  const rows = rowStub(on)
  startStubs(on)
  await $.session.start({ cwd: '.' } as any)
  await $.tool.call(call({ title: 'T', next: 'n' }))
  await $.tool.call(read)
  await step($)
  expect(rows).toEqual([])
  await $.classic.SessionStart({ source: 'clear' } as any)
  await step($)
  expect(rows[0]).toBe(instruction(85))
})

test('a stopped chain lets the notes go on in the same session', async ($, on) => {
  const { clock } = stubs(on, {
    run: () => {
      throw new Error('broken')
    },
  })
  on('session.usage', () => usage(85))
  stepStub(on)
  const rows = rowStub(on)
  startStubs(on)
  await $.session.start({ cwd: '.' } as any)
  await $.tool.call(call({ title: 'T', next: 'n' }))
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  await step($)
  expect(rows[0]).toBe(instruction(85))
})

test('neither a fill report nor a threshold note logs a line', async ($, on) => {
  let percent = 0
  on('session.usage', () => usage(percent))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  const logs: string[] = []
  on('ui.log', ($: any, e: any) => {
    logs.push((e.to ?? 'transcript') + ': ' + e.text)
    return { value: undefined }
  })
  startStubs(on)
  readStub(on)
  stepStub(on)
  rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  // The notes stand in the transcript view as system rows, so no line repeats them
  for (const value of [15, 20, 22, 25, 40]) {
    percent = value
    await step($)
  }
  expect(logs).toEqual([])
})

test('a refused note is logged', async ($, on) => {
  on('session.usage', () => usage(85))
  stepStub(on)
  const { logs } = stubs(on)
  on('session.append', () => ({ deny: 'policy' }))
  await step($)
  expect(logs[0]).toBe('Note not sent: policy')
})

test('below the token floor no note applies', async ($, on) => {
  let tokens: number | undefined = 100000
  on('session.usage', () => usage(50, tokens))
  stepStub(on)
  const rows = rowStub(on)
  startStubs(on)
  await $.session.start({ cwd: '.' } as any)
  await step($)
  expect(rows).toEqual([])
  // Past the force threshold once the floor is reached: forced without a recommendation first
  tokens = 160000
  await step($)
  expect(rows).toEqual([instruction(50, { tokens: 160000 }), 'system:Session handoff urged at 50% full.'])
})

test('the first step past the token floor reports the fill', async ($, on) => {
  let tokens = 100000
  on('session.usage', () => usage(30, tokens))
  stepStub(on)
  const rows = rowStub(on)
  on('store.get', () => ({ value: { recommendAt: -1, forceAt: -1 } }))
  startStubs(on)
  await $.session.start({ cwd: '.' } as any)
  await step($)
  expect(rows).toEqual([])
  tokens = 160000
  await step($)
  await step($)
  expect(rows).toEqual(['user:Context window: 160k of 200k tokens (30%). This session holds 8 times as many tokens as a fresh one, which starts at about 20k.'])
})

// Whoever drops the prompt reports it
test('a dropped follow-up prompt is not reported by the mod', async ($, on) => {
  const { clock, logs, notices } = stubs(on, { submit: () => ({ drop: 'blocked' }) })
  await $.tool.call(call({ title: 'T', next: 'go on' }))
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  expect(logs).toEqual([])
  expect(notices).toEqual([])
})

test('a failed command stops the chain without a report', async ($, on) => {
  const { clock, calls, logs, notices } = stubs(on, {
    run: () => {
      throw new Error('broken')
    },
  })
  await $.tool.call(call({ title: 'T', next: 'new task' }))
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  expect(calls).toEqual([])
  expect(logs).toEqual([])
  expect(notices).toEqual([])
})

const valid = { offset: 20, interval: 5, recommendAt: 20, forceAt: 40, minTokens: 160000 }

test('settings parse from the strings a field holds', () => {
  const fields = { offset: '0', interval: '10', recommendAt: '-1', forceAt: '50', minTokens: '-1' }
  expect(parseSettings(fields).settings).toEqual({ offset: 0, interval: 10, recommendAt: -1, forceAt: 50, minTokens: -1 })
})

test('settings out of range, empty or not whole numbers are refused', () => {
  const bad = [
    { offset: '' }, { offset: 101 }, { interval: 0 }, { interval: '2.5' },
    { recommendAt: 0 }, { forceAt: 101 }, { forceAt: 20 }, { recommendAt: 40 },
    { minTokens: 0 }, { minTokens: -2 }, { minTokens: ' ' },
  ]
  for (const change of bad) {
    const parsed = parseSettings({ ...valid, ...change })
    expect(parsed.settings).toBeUndefined()
    expect(typeof parsed.error).toBe('string')
  }
})

test('a stored token floor of 0 still turns the floor off', async ($, on) => {
  const { logs } = stubs(on)
  on('store.get', () => ({ value: { minTokens: 0 } }))
  on('session.usage', () => usage(25, 1000))
  startStubs(on)
  stepStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  expect(logs).toEqual([])
  await step($)
  expect(rows[0]).toContain('Session handoff recommended: ')
})

test('invalid stored settings fall back to the defaults and say so', async ($, on) => {
  const { logs } = stubs(on)
  on('store.get', () => ({ value: { forceAt: 10 } }))
  on('session.usage', () => usage(85))
  startStubs(on)
  stepStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  expect(logs[0]).toContain('using the defaults')
  await step($)
  expect(rows[0]).toBe(instruction(85))
})

test('entries of earlier versions are removed from the store at session start', async ($, on) => {
  stubs(on)
  const deleted: string[] = []
  on('store.keys', () => ({ value: ['contextReport', 'settings', 'stats'] }))
  on('store.delete', ($: any, e: any) => {
    deleted.push(e.key)
    return { value: undefined }
  })
  startStubs(on)
  await $.session.start({ cwd: '.' } as any)
  expect(deleted).toEqual(['contextReport', 'stats'])
})

test('the pane saves a valid value and shows why an invalid one is refused', async ($, on) => {
  const saved: any[] = []
  on('store.set', ($: any, e: any) => {
    saved.push(e.value)
    return { value: undefined }
  })
  const ui: any = await $.ui.mount({ plugin: 'session-handoff', surface: 'terminal', component: 'Pane', requestId: 'session-handoff-settings', props: {} } as any)
  await $.ui.input({ plugin: 'session-handoff', key: 'forceAt', text: '60' })
  expect(saved).toEqual([{ ...valid, forceAt: 60 }])
  expect((await ui.find({ key: 'forceAt' }))?.text).toContain('60')
  await $.ui.input({ plugin: 'session-handoff', key: 'forceAt', text: '10' })
  expect(saved.length).toBe(1)
  expect(await ui.find({ type: 'Text', text: 'Force at must be above recommend at.' })).toBeDefined()
})
