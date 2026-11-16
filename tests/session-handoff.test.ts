import { expect, mock, test } from 'claude-code/testing'
import { addHandoff, emptyStats, followUp, normalizeStats, parseSettings, statsLines } from '../hooks/register.js'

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
  on('session.id', () => ({ value: 'old-session' }))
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
  await $.tool.call(call({ mode: 'compact', instructions: 'Plan', next: 'weiter' }))
  expect(calls).toEqual([])
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['compact:Plan', 'submit:' + followUp('weiter')])
})

test('clear runs after the turn and logs how to resume the old session', async ($, on) => {
  const { clock, calls, logs } = stubs(on)
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'neue Aufgabe' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'rename:T', 'submit:' + followUp('neue Aufgabe')])
  expect(logs[0]).toContain('claude --resume old-session')
})

test('the follow-up prompt says it was written by Claude, not by the user', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'neue Aufgabe' }))
  await $.turn.complete(turn())
  await clock.settle()
  const submitted = calls.find((c) => c.startsWith('submit:')) ?? ''
  expect(submitted).toStartWith('submit:[Handoff from the previous session, written by Claude, not by the user.')
  expect(submitted).toEndWith('\n\nneue Aufgabe')
})

test('the title is trimmed before the rename', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', title: ' Neue Aufgabe ', next: 'n' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'rename:Neue Aufgabe', 'submit:' + followUp('n')])
})

test('a failed rename is logged and the chain goes on', async ($, on) => {
  const { clock, calls, logs, notices } = stubs(on, {
    run: (command) => {
      if (command === 'rename') throw new Error('kaputt')
    },
  })
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'n' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'submit:' + followUp('n')])
  expect(logs.some((log) => log.includes('Umbenennen fehlgeschlagen'))).toBe(true)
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
    expect(answer.result).toMatch(/^Error/)
  }
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual([])
})

test('a second handoff in one turn is refused and the first one stands', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'erste' }))
  const answer: any = await $.tool.call(call({ mode: 'clear', title: 'T', next: 'zweite' }))
  expect(answer.result).toMatch(/^Error/)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'rename:T', 'submit:' + followUp('erste')])
})

test('an aborted turn drops the request', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'n' }))
  await $.turn.complete(turn({ isAborted: true }))
  await clock.settle()
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual([])
})

test('a subagent turn neither triggers nor drops the request', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'n' }))
  await $.turn.complete(turn({ agentId: 'a1' }))
  await clock.settle()
  expect(calls).toEqual([])
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'rename:T', 'submit:' + followUp('n')])
})

test('a turn without a handoff does nothing', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual([])
})

test('by default a chain has no handoff limit', async ($, on) => {
  const { clock, calls, notices } = stubs(on)
  for (let i = 0; i < 51; i++) {
    await $.tool.call(call({ mode: 'compact', next: 'n' }))
    await $.turn.complete(turn())
    await clock.settle()
  }
  expect(calls.filter((c) => c.startsWith('submit')).length).toBe(51)
  expect(notices).toEqual([])
})

const usage = (percent: number | undefined, tokens: number | undefined = (percent ?? 0) * 2000) => ({ value: { startedAt: 0, context: { percent, tokens, window: 200000 }, rateLimits: [] } })
const read = { tool: 'Read', file_path: 'a.txt' } as any
const readStub = (on: any) => on('tool.call', { tool: 'Read' }, () => ({ result: 'ok' }))
// The model's response beneath the plugin: one tool call per step unless given otherwise
const stepStub = (on: any, toolUses: object[] = [{ name: 'Read', input: {} }]) => on('turn.step', async function* ($: any, e: any) {
  return { turnId: e.turnId, index: e.index, answer: '', toolUses, stopReason: 'tool_use', usage: null }
})
async function step($: any, index = 1, extra: object = {}) {
  const stream = $.turn.step({ turnId: 't', index, model: 'm', messageCount: 1, ...extra })
  let item = await stream.next()
  while (!item.done) item = await stream.next()
  return item.value
}
const isEnded = (result: any) => result.stopReason === 'end_turn' && result.toolUses.length === 0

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
  const answer: any = await $.prompt.submit({ text: 'Hallo', origin: { kind: 'composer' } } as any)
  expect(answer.text).toBe('Hallo')
  expect(answer.context ?? []).toEqual([])
})

test('a configured max stops the chain there', async ($, on) => {
  const { clock, calls, notices } = stubs(on)
  on('store.get', () => ({ value: { offset: 20, interval: 5, maxHandoffs: 2 } }))
  startStubs(on)
  await $.session.start({ cwd: '.' } as any)
  for (let i = 0; i < 3; i++) {
    await $.tool.call(call({ mode: 'compact', next: 'n' }))
    await $.turn.complete(turn())
    await clock.settle()
  }
  expect(calls.filter((c) => c.startsWith('submit')).length).toBe(2)
  expect(notices[0]).toContain('Limit von 2')
  expect(notices[0]).toContain('Nicht gestarteter Prompt: n')
})

test('recommends a handoff once, and again after the fill dropped below the threshold', async ($, on) => {
  const { clock, calls } = stubs(on)
  let percent = 0
  on('session.usage', () => usage(percent))
  on('store.get', () => ({ value: { minTokens: -1 } }))
  startStubs(on)
  stepStub(on)
  await $.session.start({ cwd: '.' } as any)
  const hits: boolean[] = []
  for (const value of [15, 20, 25, 10, 22]) {
    percent = value
    hits.push(isEnded(await step($)))
  }
  expect(hits).toEqual([false, true, false, false, true])
  await clock.settle()
  const note = (percent: number) => 'submit:The context window is ' + percent + '% full. Plan a session handoff: finish the current step, then call session-handoff before the context fills further. At 40% you will be told to hand off at once. Until then, continue the task where you left off.'
  expect(calls).toEqual([note(20), note(22)])
})

test('the force threshold tells Claude once to hand off, in place of the recommendation', async ($, on) => {
  const { clock, calls } = stubs(on)
  on('session.usage', () => usage(85))
  stepStub(on)
  expect(isEnded(await step($))).toBe(true)
  expect(isEnded(await step($))).toBe(false)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['submit:The context window is 85% full. Do not continue the task in this session. Hand off now: call session-handoff.'])
})

test('a subagent step sends no note', async ($, on) => {
  const { clock, calls } = stubs(on)
  on('session.usage', () => usage(85))
  stepStub(on)
  expect(isEnded(await step($, 1, { agentId: 'a1' }))).toBe(false)
  await clock.settle()
  expect(calls).toEqual([])
})

test('a note keeps the chain going; a prompt from the user starts a new one', async ($, on) => {
  const { clock, calls, notices } = stubs(on)
  on('store.get', () => ({ value: { minTokens: -1, maxHandoffs: 2 } }))
  on('session.usage', () => usage(30))
  startStubs(on)
  stepStub(on)
  await $.session.start({ cwd: '.' } as any)
  const handoff = async () => {
    await $.tool.call(call({ mode: 'compact', next: 'n' }))
    await $.turn.complete(turn())
    await clock.settle()
  }
  await handoff()
  // The recommendation's turn has no handoff and leaves the count at 1
  expect(isEnded(await step($))).toBe(true)
  await $.turn.complete(turn())
  await clock.settle()
  await handoff()
  await handoff()
  expect(notices[0]).toContain('Limit von 2')
  // The limit restarted the count; without the prompt's reset the third handoff here would hit it again
  await handoff()
  await $.prompt.submit({ text: 'weiter', origin: { kind: 'composer' } } as any)
  await handoff()
  await handoff()
  expect(calls.filter((c) => c === 'submit:' + followUp('n')).length).toBe(5)
  expect(notices.length).toBe(1)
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
  expect(isEnded(await step($, 0))).toBe(true)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls.at(-1)).toContain('Hand off now')
})

test('the debug log gets each fill report, the transcript no line for a threshold note', async ($, on) => {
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
  expect(logs).toEqual([
    'debug: Kontextmeldung an Claude: 20 % (40000 Tokens)',
    'debug: Kontextmeldung an Claude: 40 % (80000 Tokens)',
  ])
})

test('below the token floor neither threshold applies', async ($, on) => {
  const { clock, calls } = stubs(on)
  let tokens: number | undefined = 100000
  on('session.usage', () => usage(50, tokens))
  stepStub(on)
  expect(isEnded(await step($))).toBe(false)
  // Past the force threshold once the floor is reached: forced without a recommendation first
  tokens = 160000
  expect(isEnded(await step($))).toBe(true)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['submit:The context window is 50% full. Do not continue the task in this session. Hand off now: call session-handoff.'])
})

test('without a token count the percentages decide alone', async ($, on) => {
  const { clock, calls } = stubs(on)
  on('session.usage', () => ({ value: { startedAt: 0, context: { percent: 30, window: 200000 }, rateLimits: [] } }))
  stepStub(on)
  expect(isEnded(await step($))).toBe(true)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls[0]).toContain('Plan a session handoff')
})

test('a pending handoff holds back the instruction to hand off', async ($, on) => {
  on('session.usage', () => usage(85))
  stepStub(on)
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'n' }))
  expect(isEnded(await step($))).toBe(false)
})

test('a dropped follow-up prompt stops the chain', async ($, on) => {
  const { clock, notices } = stubs(on, { submit: () => ({ drop: 'blocked' }) })
  await $.tool.call(call({ mode: 'compact', next: 'weiter' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(notices[0]).toContain('Prompt verworfen: blocked')
})

test('a failed command stops the chain and names the prompt that did not start', async ($, on) => {
  const { clock, calls, logs, notices } = stubs(on, {
    run: () => {
      throw new Error('kaputt')
    },
  })
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'neue Aufgabe' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual([])
  expect(notices[0]).toContain('Nicht gestarteter Prompt: neue Aufgabe')
  expect(logs[0]).toBe(notices[0])
})

const valid = { offset: 20, interval: 5, recommendAt: 20, forceAt: 40, minTokens: 160000, maxHandoffs: -1 }

test('settings parse from the strings a field holds', () => {
  const fields = { offset: '0', interval: '10', recommendAt: '-1', forceAt: '50', minTokens: '-1', maxHandoffs: '3' }
  expect(parseSettings(fields).settings).toEqual({ offset: 0, interval: 10, recommendAt: -1, forceAt: 50, minTokens: -1, maxHandoffs: 3 })
})

test('settings out of range, empty or not whole numbers are refused', () => {
  const bad = [
    { offset: '' }, { offset: 101 }, { interval: 0 }, { interval: '2.5' },
    { recommendAt: 0 }, { forceAt: 101 }, { forceAt: 20 }, { recommendAt: 40 },
    { minTokens: 0 }, { minTokens: -2 }, { minTokens: ' ' }, { maxHandoffs: -2 }, { maxHandoffs: 'x' },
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
  expect(isEnded(await step($))).toBe(true)
})

test('invalid stored settings fall back to the defaults and say so', async ($, on) => {
  const { clock, calls, logs } = stubs(on)
  on('store.get', () => ({ value: { forceAt: 10 } }))
  on('session.usage', () => usage(85))
  startStubs(on)
  stepStub(on)
  await $.session.start({ cwd: '.' } as any)
  expect(logs[0]).toContain('Standardwerte')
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
  expect(await ui.find({ type: 'Text', text: 'Erzwingen muss über der Empfehlung liegen.' })).toBeDefined()
})

const statsStore = (on: any, stored: object | undefined = undefined) => {
  const saved: any[] = []
  on('store.get', () => ({ value: stored }))
  on('store.set', ($: any, e: any) => {
    saved.push(structuredClone(e.value))
    return { value: undefined }
  })
  return saved
}

test('stats lines read a dash where nothing was measured', () => {
  const stats = emptyStats()
  expect(statsLines(stats)[0]).toBe('Handoffs: 0 (clear 0, compact 0)')
  expect(statsLines(stats)[3]).toBe('Kontext beim Handoff: –, –')
  addHandoff(stats, { mode: 'clear', cause: 'own', percent: 20, tokens: 200000, delay: null })
  addHandoff(stats, { mode: 'clear', cause: 'own', percent: 25, tokens: 250000, delay: null })
  expect(statsLines(stats)[3]).toBe('Kontext beim Handoff: Ø 23 % (20–25 %), Ø 225.000 Tokens (200.000–250.000 Tokens)')
})

test('stored stats of another shape fall back field by field', () => {
  const stats = normalizeStats({ clear: 3, cause: { own: 'x' }, percent: null })
  expect(stats.clear).toBe(3)
  expect(stats.cause.own).toBe(0)
  expect(stats.percent).toEqual({ count: 0, sum: 0, min: null, max: null })
})

test('a handoff records its cause, its fill and the steps since the recommendation', async ($, on) => {
  const { clock } = stubs(on)
  const saved = statsStore(on)
  let tokens = 200000
  on('session.usage', () => usage(tokens / 10000, tokens))
  stepStub(on, [{ name: 'Read', input: {} }, { name: 'Read', input: {} }, { name: 'Grep', input: {} }])
  // The first step ends the turn with the recommendation; the two after it count once each, whatever they call
  for (let i = 0; i < 3; i++) await step($)
  await $.turn.complete(turn())
  await clock.settle()
  tokens = 220000
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'n' }))
  await $.turn.complete(turn())
  await clock.settle()
  const stats = saved.at(-1)
  expect(stats.clear).toBe(1)
  expect(stats.cause).toEqual({ own: 0, recommended: 1, forced: 0 })
  expect(stats.tokens.sum).toBe(220000)
  expect(stats.delayTokens.sum).toBe(20000)
  expect(stats.delaySteps.sum).toBe(2)
})

test('the totals add to what other sessions stored', async ($, on) => {
  const { clock } = stubs(on)
  const saved = statsStore(on, { compact: 5 })
  await $.tool.call(call({ mode: 'compact', next: 'n' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(saved.at(-1).compact).toBe(6)
  expect(saved.at(-1).cause.own).toBe(1)
})

test('an aborted handoff counts as a stopped chain', async ($, on) => {
  const { clock } = stubs(on)
  const saved = statsStore(on)
  await $.tool.call(call({ mode: 'clear', title: 'T', next: 'n' }))
  await $.turn.complete(turn({ isAborted: true }))
  await clock.settle()
  expect(saved.at(-1).stops.aborted).toBe(1)
  expect(saved.at(-1).clear).toBe(0)
})

test('the stats pane shows the totals and resets them on a second press', async ($, on) => {
  const saved = statsStore(on, { clear: 4 })
  startStubs(on)
  await $.session.start({ cwd: '.' } as any)
  const ui: any = await $.ui.mount({ plugin: 'session-handoff', surface: 'terminal', component: 'Pane', requestId: 'session-handoff-stats', props: {} } as any)
  expect(await ui.find({ type: 'Text', text: 'Handoffs: 4 (clear 4, compact 0)' })).toBeDefined()
  await $.ui.press({ plugin: 'session-handoff', key: 'reset' })
  expect(saved).toEqual([])
  await $.ui.press({ plugin: 'session-handoff', key: 'reset' })
  expect(saved.at(-1)).toEqual(emptyStats())
})
