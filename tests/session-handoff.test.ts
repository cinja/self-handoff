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

test('compact runs after the turn, then continues with next', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'compact', instructions: 'Plan', next: 'go on' }))
  expect(calls).toEqual([])
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['compact:Plan', 'submit:go on'])
})

test('clear runs after the turn, renames the new session, then continues with next', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'new task' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'rename:T', 'submit:new task'])
})

test('the follow-up prompt is submitted unchanged', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'line one\n\nline two' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls.find((c) => c.startsWith('submit:'))).toBe('submit:line one\n\nline two')
})

test('the title is trimmed before the rename', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', title: ' New task ', next: 'n' }))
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
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'n' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'submit:n'])
  expect(logs.some((log) => log.includes('Rename failed'))).toBe(true)
  expect(notices).toEqual([])
})

test('invalid input is returned to Claude and records nothing', async ($, on) => {
  const { clock, calls } = stubs(on)
  const inputs = [
    { mode: 'x', next: 'n' }, { mode: 'clear', title: 'T', next: ' ' }, { mode: 'clear', title: 'T', next: 'n', instructions: 'i' },
    { mode: 'clear', next: 'n' }, { mode: 'clear', title: ' ', next: 'n' }, { mode: 'clear', title: 5, next: 'n' }, { mode: 'compact', title: 'T', next: 'n' },
  ]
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
// Runs one main-session step
async function step($: any, index = 1, extra: object = {}) {
  const stream = $.turn.step({ turnId: 't', index, model: 'm', messageCount: 1, ...extra })
  let item = await stream.next()
  while (!item.done) item = await stream.next()
}
const recommendation = (percent: number) => 'user:The context window is ' + percent + '% full. Plan a session handoff: finish the current step, then call session-handoff before the context fills further. At 40% you will be told to hand off at once.'
const instruction = (percent: number) => 'user:The context window is ' + percent + '% full. Do not continue the task in this session. Hand off now: call session-handoff.'

test('tool calls report the fill once per interval from the offset on', async ($, on) => {
  let percent: number | undefined
  on('session.usage', () => usage(percent))
  readStub(on)
  const rows = rowStub(on)
  const reports: (string | undefined)[] = []
  for (const value of [undefined, 10, 20, 22, 25, 41, 5, 20]) {
    percent = value
    const before = rows.length
    await $.tool.call(read)
    reports.push(rows.length > before ? rows.at(-1) : undefined)
  }
  expect(reports.map((report) => report?.match(/(\d+)% full/)?.[1])).toEqual([undefined, undefined, '20', undefined, '25', '41', undefined, '20'])
  expect(rows.every((row) => row.startsWith('user:Context window: '))).toBe(true)
})

test('the fill report leaves the tool result as it is', async ($, on) => {
  on('session.usage', () => usage(20))
  readStub(on)
  rowStub(on)
  const answer: any = await $.tool.call(read)
  expect(answer.result).toBe('ok')
  expect(answer.context ?? []).toEqual([])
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
  const messages = [{ role: 'user' as const, text: 'summary', toolUses: [] }]
  on('session.compact', ($: any, e: any) => (e.instructions === 'veto' ? { skip: 'vetoed' } : { messages }))
  let percent = 0
  on('session.usage', () => usage(percent))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  stepStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  const hits: boolean[] = []
  const stepAt = async (value: number) => {
    percent = value
    const before = rows.length
    await step($)
    hits.push(rows.length > before)
  }
  for (const value of [15, 20, 25, 10, 22]) await stepAt(value)
  // Neither a precompute, a subagent's compaction nor a vetoed one rearms the notes
  await $.session.compact({ trigger: 'precompute', messages })
  await $.session.compact({ trigger: 'auto', agentId: 'a', messages })
  await $.session.compact({ trigger: 'manual', instructions: 'veto', messages })
  await stepAt(22)
  await $.session.compact({ trigger: 'auto', messages })
  await stepAt(22)
  await $.session.end({ reason: 'clear', sessionId: 's' } as any)
  await stepAt(23)
  // Leaving the session ends it without a fresh context
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 's' } as any)
  await stepAt(23)
  await $.session.end({ reason: 'resume', sessionId: 's' } as any)
  await stepAt(24)
  expect(hits).toEqual([false, true, false, false, false, false, true, true, false, true])
  expect(rows).toEqual([20, 22, 23, 24].flatMap((p) => [recommendation(p), 'system:Session handoff recommended at ' + p + '% full.']))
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

test('the fill report and both notes name the session cost when the host keeps one', async ($, on) => {
  let percent = 20
  on('session.usage', () => ({ value: { ...usage(percent).value, cost: { usd: 1.234 } } }))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  readStub(on)
  stepStub(on)
  const rows = rowStub(on)
  await $.session.start({ cwd: '.' } as any)
  await $.tool.call(read)
  expect(rows[0]).toBe('user:Context window: 20% full (40000 of 200000 tokens). Session cost so far: $1.23.')
  await step($)
  percent = 40
  await step($)
  const notes = rows.map((row) => row.match(/^user:The context window is \d+% full\. Session cost so far: \$1\.23\. (Plan|Do not)/)?.[1])
  expect(notes.filter(Boolean)).toEqual(['Plan', 'Do not'])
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
  expect(rows[0]).toContain('Plan a session handoff')
  expect(rows[0]).not.toContain('you will be told')
})

test('tool calls send no threshold note', async ($, on) => {
  on('session.usage', () => usage(85))
  readStub(on)
  const rows = rowStub(on)
  await $.tool.call(read)
  expect(rows.some((row) => /Plan a session handoff|Hand off now/.test(row))).toBe(false)
})

test('the first step after a prompt sends a due note too', async ($, on) => {
  on('session.usage', () => usage(85))
  stepStub(on)
  const rows = rowStub(on)
  await step($, 0)
  expect(rows[0]).toContain('Hand off now')
})

test('no note follows a queued handoff, and a clear lets them go on', async ($, on) => {
  stubs(on)
  on('session.end', ($: any, e: any) => ({ sessionId: e.sessionId }))
  on('session.usage', () => usage(85))
  readStub(on)
  stepStub(on)
  const rows = rowStub(on)
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'n' }))
  await $.tool.call(read)
  await step($)
  expect(rows).toEqual([])
  await $.session.end({ reason: 'clear', sessionId: 's' } as any)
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
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'n' }))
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
  for (const value of [15, 20, 22, 40]) {
    percent = value
    await $.tool.call(read)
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

test('below the token floor neither threshold applies', async ($, on) => {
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

test('without a token count the percentages decide alone', async ($, on) => {
  on('session.usage', () => ({ value: { startedAt: 0, context: { percent: 30, window: 200000 }, rateLimits: [] } }))
  stepStub(on)
  const rows = rowStub(on)
  await step($)
  expect(rows[0]).toContain('Plan a session handoff')
})

test('a dropped follow-up prompt stops the chain', async ($, on) => {
  const { clock, notices } = stubs(on, { submit: () => ({ drop: 'blocked' }) })
  await $.tool.call(call({ mode: 'compact', next: 'go on' }))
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
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'new task' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual([])
  expect(notices[0]).toContain('Prompt not started: new task')
  expect(logs[0]).toBe(notices[0])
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
  expect(rows[0]).toContain('Plan a session handoff')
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
  expect(rows[0]).toContain('Hand off now')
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
