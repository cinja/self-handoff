import { expect, mock, test } from 'claude-code/testing'
import { parseSettings } from '../hooks/register'

const TOOL = 'mcp__session-handoff__session-handoff'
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
  await clock.settle()
  expect(calls).toEqual(['clear:', 'rename:T', 'submit:new task'])
})

test('the follow-up prompt is submitted unchanged', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ title: 'T', next: 'line one\n\nline two' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls.find((c) => c.startsWith('submit:'))).toBe('submit:line one\n\nline two')
})

test('the title is trimmed before the rename', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ title: ' New task ', next: 'n' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'rename:New task', 'submit:n'])
})

test('a failed rename is logged and the chain goes on', async ($, on) => {
  const { clock, calls, logs, notices } = stubs(on, {
    run: (command) => {
      if (command === 'rename') throw new Error('broken')
    },
  })
  await $.tool.call(call({ title: 'T', next: 'n' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'submit:n'])
  expect(logs.some((log) => log.includes('Rename failed'))).toBe(true)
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
  await clock.settle()
  expect(calls).toEqual([])
})

test('a turn without a handoff does nothing', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual([])
})

const usage = (percent: number | undefined, tokens: number | undefined = (percent ?? 0) * 2000) => ({ value: { startedAt: 0, context: { percent, tokens, window: 200000 }, rateLimits: [] } })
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
// Collects the fresh starts the mod holds in $.state
const stateStub = (on: any) => {
  const held: number[] = []
  on('state.set', ($: any, e: any) => {
    held.push(e.value)
    return { value: { isSet: true, version: held.length } }
  })
  return held
}
// Runs one main-session step
async function step($: any, index = 1, extra: object = {}) {
  const stream = $.turn.step({ turnId: 't', index, model: 'm', messageCount: 1, ...extra })
  let item = await stream.next()
  while (!item.done) item = await stream.next()
}
const LOAD = ' Load mcp__session-handoff__session-handoff with ToolSearch now.'
const isRecommendation = (row: string, percent: number) => row.startsWith('user:Context window: ' + percent + '% full. Session handoff recommended: ')
const instruction = (percent: number, isToolKnown = false) => 'user:Context window: ' + percent + '% full. Session handoff required now: do not continue the task, call session-handoff.' + (isToolKnown ? '' : LOAD)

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
  expect(reports).toEqual([undefined, undefined, 20, undefined, 25, 41, undefined, 20].map((p) => p && 'user:Context window: ' + p + '% full.'))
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
  await clock.settle()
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
  expect(rows[0]).toBe('user:Context window: 20% full. Session handoff recommended: hand off at the next natural break, such as a finished task, even when no follow-up task is pending; a fresh session starts at about 13k tokens. The fill is reported every 5 points, and from 40% on the handoff is required at once.' + LOAD)
  percent = 40
  await step($)
  // The recommendation had Claude load the tool
  expect(rows[2]).toBe(instruction(40, true))
})

test('a start without a held value measures the first response, and a session a clear starts measures again', async ($, on) => {
  on('session.end', ($: any, e: any) => ({ sessionId: e.sessionId }))
  let context: any = { percent: 2, tokens: 4000, window: 200000 }
  on('session.usage', () => ({ value: { startedAt: 0, context, rateLimits: [] } }))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  classicStub(on)
  stepStub(on)
  const held = stateStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  await step($)
  context = { percent: 4, tokens: 8000, window: 200000 }
  await step($)
  expect(held).toEqual([4000])
  // Ending the session alone keeps the start, as the cleared session can be returned to
  await $.session.end({ reason: 'clear', sessionId: 's' } as any)
  await step($)
  expect(held).toEqual([4000])
  await $.classic.SessionStart({ source: 'clear' } as any)
  // A fresh session has no token count until its first response
  context = { window: 200000 }
  await step($)
  context = { percent: 3, tokens: 6000, window: 200000 }
  await step($)
  context = { percent: 25, tokens: 50000, window: 200000 }
  await step($)
  expect(held).toEqual([4000, 6000])
  expect(rows[0]).toContain('starts at about 6k tokens')
})

test('a reload or a new process measures nothing and keeps the held start', async ($, on) => {
  let percent = 3
  on('session.usage', () => usage(percent, percent === 3 ? 12345 : percent * 2000))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  on('state.get', () => ({ value: { value: 20000, version: 1 } }))
  startStubs(on)
  stepStub(on)
  const held = stateStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  await step($)
  percent = 20
  await step($)
  expect(held).toEqual([])
  expect(rows[0]).toContain('starts at about 20k tokens')
})

test('neither a compaction nor a resume measures again', async ($, on) => {
  classicStub(on)
  let percent = 2
  on('session.usage', () => usage(percent, percent * 1000))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  stepStub(on)
  const held = stateStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  await step($)
  await $.classic.SessionStart({ source: 'compact' } as any)
  percent = 7
  await step($)
  percent = 20
  await step($)
  await $.classic.SessionStart({ source: 'resume' } as any)
  percent = 9
  await step($)
  percent = 21
  await step($)
  expect(held).toEqual([2000])
  const recommendations = rows.filter((row) => /recommended: /.test(row))
  expect(recommendations.length).toBe(2)
  expect(recommendations.every((row) => row.includes('starts at about 2k tokens'))).toBe(true)
})

// The host's own classic SessionStart beneath the plugin
const classicStub = (on: any) => on('classic.SessionStart', () => ({}))

test('a resume before the first measurement takes the fresh start from the settings', async ($, on) => {
  on('session.usage', () => usage(20))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  classicStub(on)
  stepStub(on)
  const held = stateStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  await $.classic.SessionStart({ source: 'resume' } as any)
  await step($)
  expect(held).toEqual([37000])
  expect(rows[0]).toContain('starts at about 37k tokens')
})

test('a resume keeps a held start, and after a clear takes the setting', async ($, on) => {
  on('session.end', ($: any, e: any) => ({ sessionId: e.sessionId }))
  on('session.usage', () => usage(3, 3000))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  classicStub(on)
  stepStub(on)
  const held = stateStub(on)
  // $.state still holds the old start after a clear, yet the clear has dropped it
  on('state.get', () => ({ value: { value: held.at(-1), version: held.length } }))
  await $.session.start({ cwd: '.' } as any)
  await step($)
  await $.classic.SessionStart({ source: 'resume' } as any)
  expect(held).toEqual([3000])
  await $.session.end({ reason: 'clear', sessionId: 's' } as any)
  await $.classic.SessionStart({ source: 'clear' } as any)
  await $.classic.SessionStart({ source: 'resume' } as any)
  expect(held).toEqual([3000, 37000])
})

test('a startup, clear, compaction or fork takes nothing from the settings, nor does a subagent', async ($, on) => {
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  classicStub(on)
  const held = stateStub(on)
  await $.session.start({ cwd: '.' } as any)
  for (const source of ['startup', 'clear', 'compact', 'fork'] as const) await $.classic.SessionStart({ source } as any)
  await $.classic.SessionStart({ source: 'resume', agent_id: 'a1' } as any)
  expect(held).toEqual([])
})

test('before session.start a resume reads the held start and the stored settings', async ($, on) => {
  let stored: object = { resumeTokens: 25000 }
  let state: number | undefined = 20000
  on('store.get', () => ({ value: stored }))
  on('state.get', () => ({ value: { value: state, version: state === undefined ? 0 : 1 } }))
  startStubs(on)
  classicStub(on)
  const held = stateStub(on)
  await $.classic.SessionStart({ source: 'resume' } as any)
  expect(held).toEqual([])
  state = undefined
  await $.classic.SessionStart({ source: 'resume' } as any)
  expect(held).toEqual([25000])
})

test('with the setting off a resume holds nothing', async ($, on) => {
  on('store.get', () => ({ value: { resumeTokens: -1 } }))
  startStubs(on)
  classicStub(on)
  const held = stateStub(on)
  await $.session.start({ cwd: '.' } as any)
  await $.classic.SessionStart({ source: 'resume' } as any)
  expect(held).toEqual([])
})

test('the handoff tool is deferred and takes only next and title', async ($, on) => {
  let spec: any
  on('tool.register', ($: any, e: any) => {
    spec = e
    return { value: { tool: TOOL } }
  })
  on('command.register', ($: any, e: any) => ({ value: { command: e.name } }))
  on('session.start', ($: any, e: any) => e)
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
  await $.tool.call(call({ title: 'T', next: 'n' }))
  await $.turn.complete(turn())
  await clock.settle()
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
  await step($)
  expect(rows).toEqual([])
  // Past the force threshold once the floor is reached: forced without a recommendation first
  tokens = 160000
  await step($)
  expect(rows).toEqual([instruction(50), 'system:Session handoff urged at 50% full.'])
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
  expect(rows).toEqual(['user:Context window: 30% full.'])
})

test('without a token count the percentages decide alone', async ($, on) => {
  on('session.usage', () => ({ value: { startedAt: 0, context: { percent: 30, window: 200000 }, rateLimits: [] } }))
  stepStub(on)
  const rows = rowStub(on)
  await step($)
  expect(rows[0]).toContain('Session handoff recommended: ')
})

test('a dropped follow-up prompt stops the chain', async ($, on) => {
  const { clock, notices } = stubs(on, { submit: () => ({ drop: 'blocked' }) })
  await $.tool.call(call({ title: 'T', next: 'go on' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(notices[0]).toContain('Prompt dropped: blocked')
})

test('a failed command stops the chain and names the prompt that did not start', async ($, on) => {
  const { clock, calls, logs, notices } = stubs(on, {
    run: () => {
      throw new Error('broken')
    },
  })
  await $.tool.call(call({ title: 'T', next: 'new task' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual([])
  expect(notices[0]).toContain('Prompt not started: new task')
  expect(logs[0]).toBe(notices[0])
})

const valid = { offset: 20, interval: 5, recommendAt: 20, forceAt: 40, minTokens: 160000, resumeTokens: 37000 }

test('settings parse from the strings a field holds', () => {
  const fields = { offset: '0', interval: '10', recommendAt: '-1', forceAt: '50', minTokens: '-1', resumeTokens: '-1' }
  expect(parseSettings(fields).settings).toEqual({ offset: 0, interval: 10, recommendAt: -1, forceAt: 50, minTokens: -1, resumeTokens: -1 })
})

test('settings out of range, empty or not whole numbers are refused', () => {
  const bad = [
    { offset: '' }, { offset: 101 }, { interval: 0 }, { interval: '2.5' },
    { recommendAt: 0 }, { forceAt: 101 }, { forceAt: 20 }, { recommendAt: 40 },
    { minTokens: 0 }, { minTokens: -2 }, { minTokens: ' ' },
    { resumeTokens: 0 }, { resumeTokens: -2 }, { resumeTokens: '' }, { resumeTokens: '1.5' },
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
