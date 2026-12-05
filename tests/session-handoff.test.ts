import { expect, mock, test } from 'claude-code/testing'
import { markLevel } from '../hooks/register'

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

// The breakdown's total is what session.start estimates the fresh start from. The auto-compact
// window is 200k with no buffer, so Claude Code compacts at 200k and 2000 tokens make one point of it.
// A buffer of null leaves the row out, as with auto-compact off
type Limit = { rawMaxTokens?: number; buffer?: number | null }
const usage = (tokens: number | undefined, fresh = 12345, { rawMaxTokens = 200000, buffer = 0 }: Limit = {}) => {
  const categories = buffer === null ? [] : [{ id: 'autocompact_buffer', name: 'Autocompact buffer', tokens: buffer }]
  return { value: { startedAt: 0, context: { tokens, window: 1000000, breakdown: { totalTokens: fresh, rawMaxTokens, categories } as any }, rateLimits: [] } }
}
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
// The model's response beneath the plugin, one tool call per step unless given otherwise. The usage
// stub reports `fill` before a step and the step's target once its response has arrived.
type Target = { percent?: number; tokens?: number; toolUses?: object[] }
function fillStub(on: any, limit: Limit = {}) {
  const fill: { tokens?: number; fresh: number } = { fresh: 12345 }
  let target: Target = {}
  on('session.usage', () => usage(fill.tokens, fill.fresh, limit))
  on('turn.step', async function* ($: any, e: any) {
    fill.tokens = target.tokens ?? (target.percent === undefined ? undefined : target.percent * 2000)
    const toolUses = target.toolUses ?? [{ name: 'Read', input: {} }]
    return { turnId: e.turnId, index: e.index, answer: '', toolUses, stopReason: 'tool_use', usage: null }
  })
  // Runs one main-session step whose response leaves the context at `percent` of the limit
  const stepTo = async ($: any, percent: number | undefined, { index = 1, agentId, ...rest }: Omit<Target, 'percent'> & { index?: number; agentId?: string } = {}) => {
    target = { percent, ...rest }
    await step($, index, agentId === undefined ? {} : { agentId })
  }
  return { fill, stepTo }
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
// The note at `percent` of the 200k limit; the factor needs the fresh start of 20k that session.start
// estimates from 12345
const fill = (percent: number) => {
  const tokens = percent * 2000
  return 'Context: ' + tokens / 1000 + 'k. Auto-compaction at 200k is only ' + (200 - tokens / 1000) + 'k (' + (100 - percent) + '%) away. This session holds ' + Math.round(tokens / 20000) + ' times as many tokens as a fresh one, which starts at about 20k.'
}
const PLAN = ' Plan a session handoff now: call session-handoff at the known end of the task or task item. Auto-compaction summarizes the context and loses detail; a handoff passes on what matters.'
const recommendation = (percent: number, marks: string) => 'user:' + fill(percent) + PLAN + ' You will be told again at ' + marks + ' left.'
const lastChance = (percent: number) => 'user:' + fill(percent) + ' This is the last chance for a session handoff on your own terms: call session-handoff now, before auto-compaction takes over.'
const start = async ($: any, on: any) => {
  startStubs(on)
  await $.session.start({ cwd: '.' } as any)
}

test('the marks lie at 50, 40, 30, 20 and 10% short of the limit', () => {
  expect([undefined, 60, 50.1, 50, 40, 30, 20, 10.5, 10, 0, -5].map(markLevel)).toEqual([0, 0, 0, 1, 2, 3, 4, 4, 5, 5, 5])
})

test('the notes count down to auto-compaction: a recommendation, the distance, the last chance', async ($, on) => {
  const { stepTo } = fillStub(on)
  const rows = rowStub(on)
  await start($, on)
  for (const percent of [10, 49, 50, 55, 60, 70, 80, 85, 90, 95]) await stepTo($, percent)
  expect(rows).toEqual([
    recommendation(50, '40%, 30%, 20%, 10%'),
    'system:Session handoff recommended, 50% before auto-compaction.',
    'user:' + fill(60),
    'user:' + fill(70),
    'user:' + fill(80),
    lastChance(90),
    'system:Last chance for a session handoff, 10% before auto-compaction.',
  ])
})

test('a step across several marks gets the note of the highest one', async ($, on) => {
  const { stepTo } = fillStub(on)
  const rows = rowStub(on)
  await start($, on)
  await stepTo($, 20)
  await stepTo($, 72)
  await stepTo($, 95)
  expect(rows).toEqual([recommendation(72, '20%, 10%'), 'system:Session handoff recommended, 28% before auto-compaction.', lastChance(95), 'system:Last chance for a session handoff, 5% before auto-compaction.'])
})

test('a note goes out again only once the fill has dropped below its mark', async ($, on) => {
  const { stepTo } = fillStub(on)
  const rows = rowStub(on)
  await start($, on)
  const hits: boolean[] = []
  // A compaction to 55 stays past the first mark; a clear, compaction, resume or rewind to 10 drops below it
  for (const value of [50, 55, 52, 10, 50]) {
    const before = rows.length
    await stepTo($, value)
    hits.push(rows.length > before)
  }
  expect(hits).toEqual([true, false, false, false, true])
})

test('a prompt carries no note', async ($, on) => {
  on('session.usage', () => usage(170000))
  on('prompt.submit', ($: any, e: any) => ({ text: e.text, context: e.context }))
  const rows = rowStub(on)
  const answer: any = await $.prompt.submit({ text: 'Hello', origin: { kind: 'composer' } } as any)
  expect(answer.text).toBe('Hello')
  expect(answer.context ?? []).toEqual([])
  expect(rows).toEqual([])
})

test('a note neither aborts the turn nor starts a prompt', async ($, on) => {
  const { clock, calls } = stubs(on)
  let isAborted = false
  on('turn.abort', () => {
    isAborted = true
    return { value: undefined }
  })
  const { stepTo } = fillStub(on)
  rowStub(on)
  await stepTo($, 95)
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  expect(isAborted).toBe(false)
  expect(calls).toEqual([])
})

test('the limit is the auto-compact window less its buffer', async ($, on) => {
  const { stepTo } = fillStub(on, { rawMaxTokens: 400000, buffer: 33000 })
  const rows = rowStub(on)
  await start($, on)
  await stepTo($, undefined, { tokens: 200000 })
  expect(rows[0]!.startsWith('user:Context: 200k. Auto-compaction at 367k is only 167k (46%) away.')).toBe(true)
})

test('with auto-compact off the notes count down to the end of the context window', async ($, on) => {
  const { stepTo } = fillStub(on, { rawMaxTokens: 1000000, buffer: null })
  const rows = rowStub(on)
  await start($, on)
  await stepTo($, undefined, { tokens: 900000 })
  expect(rows[0]).toBe('user:Context: 900k. The end of the 1000k context window is only 100k (10%) away. This session holds 45 times as many tokens as a fresh one, which starts at about 20k. This is the last chance for a session handoff on your own terms: call session-handoff now, before the end of the context window takes over.')
})

test('a note without a fresh-start estimate leaves the factor out', async ($, on) => {
  const { stepTo } = fillStub(on)
  const rows = rowStub(on)
  await stepTo($, 90)
  expect(rows[0]).toBe('user:Context: 180k. Auto-compaction at 200k is only 20k (10%) away. This is the last chance for a session handoff on your own terms: call session-handoff now, before auto-compaction takes over.')
})

test('session.start estimates the fresh start once, and a reload keeps it', async ($, on) => {
  const { fill: now, stepTo } = fillStub(on)
  const held = stateStub(on)
  const rows = rowStub(on)
  await start($, on)
  // Rounded up to ten thousands
  expect(held).toEqual([20000])
  now.fresh = 30000
  // A reload runs session.start again on a fresh copy of the module
  await $.session.start({ cwd: '.' } as any)
  expect(held).toEqual([20000])
  await stepTo($, 50)
  expect(rows[0]).toContain('starts at about 20k.')
})

test('a reload repeats no note', async ($, on) => {
  const { stepTo } = fillStub(on)
  const rows = rowStub(on)
  await start($, on)
  await stepTo($, 50)
  expect(rows.length).toBe(2)
  await $.session.start({ cwd: '.' } as any)
  await stepTo($, 50)
  expect(rows.length).toBe(2)
})

test('the handoff tool is not deferred and takes only next and title', async ($, on) => {
  let spec: any
  on('tool.register', ($: any, e: any) => {
    spec = e
    return { value: { tool: TOOL } }
  })
  on('session.start', ($: any, e: any) => e)
  on('session.usage', () => usage(0))
  await $.session.start({ cwd: '.' } as any)
  expect(spec.isDeferred).toBe(false)
  expect(Object.keys(spec.inputSchema.properties)).toEqual(['next', 'title'])
  expect(spec.inputSchema.required).toEqual(['next', 'title'])
})

test('a system prompt that offers the tool gets the policy section, others do not', async ($, on) => {
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'Intro', scope: 'shared' }] }))
  const compose = (tools: string[]) => $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools, outputStyle: null, traits: [] } as any) as Promise<any>
  const offered = await compose(['Read', TOOL])
  expect(offered.sections.map((section: any) => section.id)).toEqual(['intro', 'session-handoff:policy'])
  expect(offered.sections[1].scope).toBe('session')
  expect(offered.sections[1].text).toContain('into "next"')
  expect((await compose(['Read'])).sections.map((section: any) => section.id)).toEqual(['intro'])
})

test('a subagent sends no note', async ($, on) => {
  readStub(on)
  const { stepTo } = fillStub(on)
  const rows = rowStub(on)
  await stepTo($, 95, { agentId: 'a1' })
  await $.tool.call({ ...read, agentId: 'a1' })
  expect(rows).toEqual([])
})

test('tool calls send no note', async ($, on) => {
  on('session.usage', () => usage(170000))
  readStub(on)
  const rows = rowStub(on)
  const answer: any = await $.tool.call(read)
  expect(answer.result).toBe('ok')
  expect(rows).toEqual([])
})

test('the first step after a prompt sends a due note too', async ($, on) => {
  const { stepTo } = fillStub(on)
  const rows = rowStub(on)
  await start($, on)
  await stepTo($, 90, { index: 0 })
  expect(rows[0]).toBe(lastChance(90))
})

test('the step that calls the handoff tool sends no note', async ($, on) => {
  const { stepTo } = fillStub(on)
  const rows = rowStub(on)
  await start($, on)
  await stepTo($, 90, { toolUses: [{ name: 'Read', input: {} }, { name: TOOL, input: {} }] })
  expect(rows).toEqual([])
})

test('no note follows a queued handoff, and the clear lets them go on', async ($, on) => {
  const { clock } = stubs(on)
  readStub(on)
  const { stepTo } = fillStub(on)
  const rows = rowStub(on)
  await start($, on)
  await $.tool.call(call({ title: 'T', next: 'n' }))
  await $.tool.call(read)
  await stepTo($, 90)
  expect(rows).toEqual([])
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  await stepTo($, 5)
  await stepTo($, 90)
  expect(rows[0]).toBe(lastChance(90))
})

test('a stopped chain lets the notes go on in the same session', async ($, on) => {
  const { clock } = stubs(on, {
    run: () => {
      throw new Error('broken')
    },
  })
  const { stepTo } = fillStub(on)
  const rows = rowStub(on)
  await start($, on)
  await $.tool.call(call({ title: 'T', next: 'n' }))
  await $.turn.complete(turn())
  await clock.advance(HANDOFF_DELAY)
  await stepTo($, 90)
  expect(rows[0]).toBe(lastChance(90))
})

test('no note logs a line', async ($, on) => {
  const logs: string[] = []
  on('ui.log', ($: any, e: any) => {
    logs.push((e.to ?? 'transcript') + ': ' + e.text)
    return { value: undefined }
  })
  readStub(on)
  const { stepTo } = fillStub(on)
  rowStub(on)
  await start($, on)
  // The notes stand in the transcript view as system rows, so no line repeats them
  for (const value of [50, 60, 70, 80, 90]) await stepTo($, value)
  expect(logs).toEqual([])
})

test('a refused note is logged', async ($, on) => {
  const { stepTo } = fillStub(on)
  const { logs } = stubs(on)
  on('session.append', () => ({ deny: 'policy' }))
  await stepTo($, 90)
  expect(logs[0]).toBe('Note not sent: policy')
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

test('entries of earlier versions are removed from the store at session start', async ($, on) => {
  stubs(on)
  const deleted: string[] = []
  on('store.keys', () => ({ value: ['contextReport', 'settings', 'stats'] }))
  on('store.delete', ($: any, e: any) => {
    deleted.push(e.key)
    return { value: undefined }
  })
  await start($, on)
  expect(deleted).toEqual(['contextReport', 'settings', 'stats'])
})

test('a queued handoff skips the first auto-compaction and lets a second one run', async ($, on) => {
  stubs(on)
  on('session.usage', () => usage(0))
  const rows = rowStub(on)
  const summary = [{ role: 'user', text: 'summary', toolUses: [] }]
  on('session.compact', () => ({ messages: summary }) as any)
  await start($, on)
  const compact = (trigger: string) => $.session.compact({ trigger, messages: summary } as any) as Promise<any>
  expect((await compact('auto')).skip).toBeUndefined()
  await $.tool.call(call({ title: 'T', next: 'n' }))
  expect(await compact('manual')).not.toHaveProperty('skip')
  expect(typeof (await compact('auto')).skip).toBe('string')
  expect((await compact('auto')).skip).toBeUndefined()
  expect(rows).toEqual([])
})

test('without a queued handoff, an auto-compaction runs', async ($, on) => {
  const summary = [{ role: 'user', text: 'summary', toolUses: [] }]
  on('session.compact', () => ({ messages: summary }) as any)
  const rows = rowStub(on)
  await start($, on)
  expect(((await $.session.compact({ trigger: 'auto', messages: summary } as any)) as any).skip).toBeUndefined()
  expect(rows).toEqual([])
})
