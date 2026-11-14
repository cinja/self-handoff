import { expect, mock, test } from 'claude-code/testing'

const TOOL = 'mcp__session-handoff__handoff'
const turn = (extra: object = {}) => ({
  turnId: 't',
  answer: 'ok',
  durationMs: 1,
  isAborted: false,
  usage: null,
  ...extra,
})

function stubs(on: any) {
  const clock = mock.clock(on)
  const calls: string[] = []
  const logs: string[] = []
  const notices: string[] = []
  on('turn.complete', () => ({ text: '' }))
  on('session.id', () => ({ value: 'old-session' }))
  on('command.run', ($: any, e: any) => {
    calls.push(e.command + ':' + (e.args ?? ''))
    return { text: '' }
  })
  on('prompt.submit', ($: any, e: any) => {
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
  expect(calls).toEqual(['compact:Plan', 'submit:weiter'])
})

test('clear runs after the turn and logs how to resume the old session', async ($, on) => {
  const { clock, calls, logs } = stubs(on)
  await $.tool.call(call({ mode: 'clear', next: 'neue Aufgabe' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'submit:neue Aufgabe'])
  expect(logs[0]).toContain('claude --resume old-session')
})

test('invalid input is returned to Claude and records nothing', async ($, on) => {
  const { clock, calls } = stubs(on)
  const inputs = [{ mode: 'x', next: 'n' }, { mode: 'clear', next: ' ' }, { mode: 'clear', next: 'n', instructions: 'i' }]
  for (const input of inputs) {
    const answer: any = await $.tool.call(call(input))
    expect(answer.result).toMatch(/^Fehler/)
  }
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual([])
})

test('a second handoff in one turn is refused and the first one stands', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', next: 'erste' }))
  const answer: any = await $.tool.call(call({ mode: 'clear', next: 'zweite' }))
  expect(answer.result).toMatch(/^Fehler/)
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'submit:erste'])
})

test('an aborted turn drops the request', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', next: 'n' }))
  await $.turn.complete(turn({ isAborted: true }))
  await clock.settle()
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual([])
})

test('a subagent turn neither triggers nor drops the request', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', next: 'n' }))
  await $.turn.complete(turn({ agentId: 'a1' }))
  await clock.settle()
  expect(calls).toEqual([])
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'submit:n'])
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

test('a prompt carries the fill without changing its text', async ($, on) => {
  on('session.usage', () => usage(30))
  on('prompt.submit', ($: any, e: any) => ({ text: e.text, context: e.context }))
  const answer: any = await $.prompt.submit({ text: 'Hallo', origin: { kind: 'composer' } } as any)
  expect(answer.text).toBe('Hallo')
  expect(answer.context[0]).toContain('30% full')
})

test('a max of -1 lets the chain run past the default limit', async ($, on) => {
  const { clock, calls } = stubs(on)
  on('store.get', () => ({ value: { offset: 20, interval: 5, maxHandoffs: -1 } }))
  startStubs(on)
  await $.session.start({ cwd: '.' } as any)
  for (let i = 0; i < 60; i++) {
    await $.tool.call(call({ mode: 'compact', next: 'n' }))
    await $.turn.complete(turn())
    await clock.settle()
  }
  expect(calls.filter((c) => c.startsWith('submit')).length).toBe(60)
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
})

test('recommends a handoff once, and again after the fill dropped below the threshold', async ($, on) => {
  let percent = 0
  on('session.usage', () => usage(percent))
  on('store.get', () => ({ value: { minTokens: 0 } }))
  startStubs(on)
  readStub(on)
  await $.session.start({ cwd: '.' } as any)
  const hits: boolean[] = []
  for (const value of [15, 20, 25, 10, 22]) {
    percent = value
    const answer: any = await $.tool.call(read)
    hits.push((answer.context ?? []).some((note: string) => note.includes('Plan a session handoff')))
  }
  expect(hits).toEqual([false, true, false, false, true])
})

test('the force threshold interrupts the turn and submits the handoff instruction', async ($, on) => {
  const { clock, calls } = stubs(on)
  const aborted: string[] = []
  on('session.usage', () => usage(85))
  on('turn.start', ($: any, e: any) => ({ turnId: e.turnId }))
  on('turn.abort', ($: any, e: any) => {
    aborted.push(e.turnId)
    return { value: undefined }
  })
  readStub(on)
  await $.turn.start({ turnId: 't1' } as any)
  const answer: any = await $.tool.call(read)
  expect((answer.context ?? []).some((note: string) => note.includes('Plan a session handoff'))).toBe(false)
  await clock.settle()
  expect(aborted).toEqual(['t1'])
  await $.turn.complete(turn({ isAborted: true }))
  await clock.settle()
  expect(calls.length).toBe(1)
  expect(calls[0]).toContain('interrupted')
  expect(calls[0]).toContain('Hand off now')
  await $.tool.call(read)
  await clock.settle()
  expect(aborted.length).toBe(1)
})

test('a prompt over the force threshold carries the handoff instruction', async ($, on) => {
  on('session.usage', () => usage(85))
  on('prompt.submit', ($: any, e: any) => ({ text: e.text, context: e.context }))
  const answer: any = await $.prompt.submit({ text: 'Hallo', origin: { kind: 'composer' } } as any)
  const forced = answer.context.find((note: string) => note.includes('Hand off now'))
  expect(forced).toBeDefined()
  expect(forced).not.toContain('interrupted')
})

const advice = (answer: any) => (answer.context ?? []).find((note: string) => /Plan a session handoff|Hand off now/.test(note))

test('below the token floor neither threshold applies', async ($, on) => {
  let tokens: number | undefined = 100000
  on('session.usage', () => usage(50, tokens))
  on('prompt.submit', ($: any, e: any) => ({ text: e.text, context: e.context }))
  const prompt = { text: 'Hallo', origin: { kind: 'composer' } } as any
  expect(advice(await $.prompt.submit(prompt))).toBeUndefined()
  // Past the force threshold once the floor is reached: forced without a recommendation first
  tokens = 160000
  expect(advice(await $.prompt.submit(prompt))).toContain('Hand off now')
})

test('without a token count the percentages decide alone', async ($, on) => {
  on('session.usage', () => ({ value: { startedAt: 0, context: { percent: 30, window: 200000 }, rateLimits: [] } }))
  on('prompt.submit', ($: any, e: any) => ({ text: e.text, context: e.context }))
  const answer = await $.prompt.submit({ text: 'Hallo', origin: { kind: 'composer' } } as any)
  expect(advice(answer)).toContain('Plan a session handoff')
})
