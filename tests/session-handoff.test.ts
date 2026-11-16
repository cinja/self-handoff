import { expect, mock, test } from 'claude-code/testing'
import { followUp, parseSettings } from '../hooks/register.js'

const TOOL = 'mcp__session-handoff__session-handoff'
const turn = (extra: object = {}) => ({
  turnId: 't',
  answer: 'ok',
  durationMs: 1,
  isAborted: false,
  usage: null,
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

const call = (input: object) => ({ tool: TOOL, ...input })

test('compact runs after the turn, then continues with next', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'compact', instructions: 'Plan', next: 'go on' }))
  expect(calls).toEqual([])
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['compact:Plan', 'submit:' + followUp('go on')])
})

test('clear runs after the turn, renames the new session, then continues with next', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'new task' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'rename:T', 'submit:' + followUp('new task')])
})

test('the follow-up prompt says it was written by Claude, not by the user', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'new task' }))
  await $.turn.complete(turn())
  await clock.settle()
  const submitted = calls.find((c) => c.startsWith('submit:')) ?? ''
  expect(submitted).toStartWith('submit:[Handoff from the previous session, written by Claude, not by the user.')
  expect(submitted).toEndWith('\n\nnew task')
})

test('the title is trimmed before the rename', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', title: ' New task ', next: 'n' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'rename:New task', 'submit:' + followUp('n')])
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
  expect(calls).toEqual(['clear:', 'submit:' + followUp('n')])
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
// The model's response beneath the plugin: one tool call per step unless given otherwise
let isAborted = false
const stepStub = (on: any, toolUses: object[] = [{ name: 'Read', input: {} }]) => {
  on('turn.abort', () => {
    isAborted = true
    return { value: undefined }
  })
  on('turn.step', async function* ($: any, e: any) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses, stopReason: 'tool_use', usage: null }
  })
}
// Runs one main-session step and says whether the mod aborted the turn during it
async function step($: any, index = 1, extra: object = {}) {
  isAborted = false
  const stream = $.turn.step({ turnId: 't', index, model: 'm', messageCount: 1, ...extra })
  let item = await stream.next()
  while (!item.done) item = await stream.next()
  return isAborted
}

test('tool results report the fill once per interval from the offset on', async ($, on) => {
  let percent: number | undefined
  on('session.usage', () => usage(percent))
  readStub(on)
  const notes: (string | undefined)[] = []
  for (const value of [undefined, 10, 20, 22, 25, 41, 5, 20]) {
    percent = value
    const answer: any = await $.tool.call(read)
    notes.push(answer.context?.[0])
  }
  expect(notes.map((note) => note?.match(/(\d+)% full/)?.[1])).toEqual([undefined, undefined, '20', undefined, '25', '41', undefined, '20'])
})

test('a prompt carries no note', async ($, on) => {
  on('session.usage', () => usage(85))
  on('prompt.submit', ($: any, e: any) => ({ text: e.text, context: e.context }))
  const answer: any = await $.prompt.submit({ text: 'Hello', origin: { kind: 'composer' } } as any)
  expect(answer.text).toBe('Hello')
  expect(answer.context ?? []).toEqual([])
})

test('recommends a handoff once, and again only after a clear, compaction or resume', async ($, on) => {
  const { clock, calls } = stubs(on)
  on('session.end', ($: any, e: any) => ({ sessionId: e.sessionId }))
  const messages = [{ role: 'user' as const, text: 'summary', toolUses: [] }]
  on('session.compact', ($: any, e: any) => (e.instructions === 'veto' ? { skip: 'vetoed' } : { messages }))
  let percent = 0
  on('session.usage', () => usage(percent))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  stepStub(on)
  await $.session.start({ cwd: '.' } as any)
  const hits: boolean[] = []
  const stepAt = async (value: number) => {
    percent = value
    hits.push(await step($))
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
  await clock.settle()
  const note = (percent: number) => 'submit:The context window is ' + percent + '% full. Plan a session handoff: finish the current step, then call session-handoff before the context fills further. At 40% you will be told to hand off at once. Until then, continue the task where you left off.'
  expect(calls).toEqual([note(20), note(22), note(23), note(24)])
})

test('the force threshold tells Claude once to hand off, in place of the recommendation', async ($, on) => {
  const { clock, calls } = stubs(on)
  on('session.usage', () => usage(85))
  stepStub(on)
  expect(await step($)).toBe(true)
  expect(await step($)).toBe(false)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['submit:The context window is 85% full. Do not continue the task in this session. Hand off now: call session-handoff.'])
})

test('the fill report and both notes name the session cost when the host keeps one', async ($, on) => {
  const { clock, calls } = stubs(on)
  let percent = 20
  on('session.usage', () => ({ value: { ...usage(percent).value, cost: { usd: 1.234 } } }))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  readStub(on)
  stepStub(on)
  await $.session.start({ cwd: '.' } as any)
  const answer: any = await $.tool.call(read)
  expect(answer.context?.[0]).toBe('Context window: 20% full (40000 of 200000 tokens). Session cost so far: $1.23.')
  await step($)
  percent = 40
  await step($)
  await clock.settle()
  expect(calls.map((call) => call.match(/^submit:The context window is \d+% full\. Session cost so far: \$1\.23\. (Plan|Do not)/)?.[1])).toEqual(['Plan', 'Do not'])
})

test('a subagent step sends no note', async ($, on) => {
  const { clock, calls } = stubs(on)
  on('session.usage', () => usage(85))
  stepStub(on)
  expect(await step($, 1, { agentId: 'a1' })).toBe(false)
  await clock.settle()
  expect(calls).toEqual([])
})

test('the recommendation names no force point when forcing is off', async ($, on) => {
  const { clock, calls } = stubs(on)
  on('store.get', () => ({ value: { minTokens: -1, forceAt: -1 } }))
  on('session.usage', () => usage(30))
  startStubs(on)
  stepStub(on)
  await $.session.start({ cwd: '.' } as any)
  await step($)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls[0]).toContain('Plan a session handoff')
  expect(calls[0]).not.toContain('you will be told')
})

const advice = (answer: any) => (answer.context ?? []).find((note: string) => /Plan a session handoff|Hand off now/.test(note))

test('tool results carry no threshold note', async ($, on) => {
  on('session.usage', () => usage(85))
  readStub(on)
  expect(advice(await $.tool.call(read))).toBeUndefined()
})

test('the first step after a prompt ends the turn for a due note too', async ($, on) => {
  const { clock, calls } = stubs(on)
  on('session.usage', () => usage(85))
  stepStub(on)
  expect(await step($, 0)).toBe(true)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls.at(-1)).toContain('Hand off now')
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
  on('prompt.submit', ($: any, e: any) => ({ text: e.text }))
  startStubs(on)
  readStub(on)
  stepStub(on)
  await $.session.start({ cwd: '.' } as any)
  // Both notes end a turn; their own prompts show them, so no line repeats them
  for (const value of [15, 20, 22]) {
    percent = value
    await $.tool.call(read)
    await step($)
  }
  percent = 40
  await $.tool.call(read)
  await step($)
  expect(logs).toEqual([])
})

test('below the token floor neither threshold applies', async ($, on) => {
  const { clock, calls } = stubs(on)
  let tokens: number | undefined = 100000
  on('session.usage', () => usage(50, tokens))
  stepStub(on)
  expect(await step($)).toBe(false)
  // Past the force threshold once the floor is reached: forced without a recommendation first
  tokens = 160000
  expect(await step($)).toBe(true)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['submit:The context window is 50% full. Do not continue the task in this session. Hand off now: call session-handoff.'])
})

test('without a token count the percentages decide alone', async ($, on) => {
  const { clock, calls } = stubs(on)
  on('session.usage', () => ({ value: { startedAt: 0, context: { percent: 30, window: 200000 }, rateLimits: [] } }))
  stepStub(on)
  expect(await step($)).toBe(true)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls[0]).toContain('Plan a session handoff')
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
  await $.session.start({ cwd: '.' } as any)
  expect(logs).toEqual([])
  expect(await step($)).toBe(true)
})

test('invalid stored settings fall back to the defaults and say so', async ($, on) => {
  const { clock, calls, logs } = stubs(on)
  on('store.get', () => ({ value: { forceAt: 10 } }))
  on('session.usage', () => usage(85))
  startStubs(on)
  stepStub(on)
  await $.session.start({ cwd: '.' } as any)
  expect(logs[0]).toContain('using the defaults')
  await step($)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls[0]).toContain('Hand off now')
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
