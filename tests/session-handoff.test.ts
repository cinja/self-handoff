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
    if (e.args === 'gibtsnicht') return { text: "Model 'gibtsnicht' not found" }
    return { text: e.command === 'model' || e.command === 'effort' ? 'Set ' + e.command : '' }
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

test('stops after the handoff limit', async ($, on) => {
  const { clock, calls, notices } = stubs(on)
  for (let i = 0; i < 51; i++) {
    await $.tool.call(call({ mode: 'compact', next: 'n' }))
    await $.turn.complete(turn())
    await clock.settle()
  }
  expect(calls.filter((c) => c.startsWith('submit')).length).toBe(50)
  expect(notices[0]).toContain('Limit')
})

test('adds the guidance to the system prompt only when the tool is offered', async ($, on) => {
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'x', scope: 'shared' }] }))
  const base = { model: 'm', promptModel: 'm', surfaces: [], outputStyle: null, traits: [] }
  const offered: any = await $.prompt.compose({ ...base, tools: [TOOL] } as any)
  expect(offered.sections.map((section: any) => section.id)).toEqual(['intro', 'session-handoff:guidance'])
  const other: any = await $.prompt.compose({ ...base, tools: ['Read'] } as any)
  expect(other.sections.map((section: any) => section.id)).toEqual(['intro'])
})

test('switches model and effort after the clear and before the next prompt', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'clear', next: 'n', model: 'haiku', effort: 'low' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'model:haiku', 'effort:low', 'submit:n'])
})

test('switches model after a compact, so the old model still writes the summary', async ($, on) => {
  const { clock, calls } = stubs(on)
  await $.tool.call(call({ mode: 'compact', next: 'n', model: 'haiku' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['compact:', 'model:haiku', 'submit:n'])
})

test('an unknown model stops the chain and reports the unstarted prompt', async ($, on) => {
  const { clock, calls, notices } = stubs(on)
  await $.tool.call(call({ mode: 'clear', next: 'wichtiger Prompt', model: 'gibtsnicht' }))
  await $.turn.complete(turn())
  await clock.settle()
  expect(calls).toEqual(['clear:', 'model:gibtsnicht'])
  expect(notices[0]).toContain('not found')
  expect(notices[0]).toContain('wichtiger Prompt')
})

test('an invalid effort is returned to Claude', async ($, on) => {
  stubs(on)
  const answer: any = await $.tool.call(call({ mode: 'clear', next: 'n', effort: 'extrem' }))
  expect(answer.result).toMatch(/^Fehler/)
})

test('adds the one-task rule to each prompt without changing its text', async ($, on) => {
  on('prompt.submit', ($: any, e: any) => ({ text: e.text, context: e.context }))
  const answer: any = await $.prompt.submit({ text: 'Hallo', origin: { kind: 'composer' } } as any)
  expect(answer.text).toBe('Hallo')
  expect(answer.context[0]).toContain('independent tasks')
})
