import type { On, ProcessRunInit, ProcessSpawnRequest } from 'claude-code'
import { expect, mock, test, type TestBody } from 'claude-code/testing'

type Engine = Parameters<TestBody>[0]
const MINUTE = 60_000
const REPORT = '# boot-report — role: pm-cc-platform\nRules and state for the lane.'
const CWD = '/fixture/checkout'
const SID = 'fixture-session'
const ORIGIN = { kind: 'composer' } as const

function world(on: On, outputs: string[] = [], { watchDelay = 0, bootExitCode = 0 } = {}) {
  const clock = mock.clock(on)
  const boots: { argv: readonly string[]; init?: ProcessRunInit }[] = []
  const watches: ProcessSpawnRequest[] = []
  const prompts: string[] = []
  on('session.cwd', () => ({ value: CWD }))
  on('session.id', () => ({ value: SID }))
  on('process.run', ($, e) => {
    boots.push({ argv: e.argv, init: e.init })
    return { value: { exitCode: bootExitCode, stdout: REPORT, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('process.spawn', async function* ($, e) {
    watches.push({ argv: e.argv, cwd: e.cwd, env: e.env })
    const output = outputs.shift()
    if (output === undefined) await clock.sleep(24 * 60 * MINUTE)
    else if (output) {
      if (watchDelay) await clock.sleep(watchDelay)
      yield { stream: 'stdout', text: output }
    }
    return { value: { code: 0, signal: null } }
  })
  on('ui.log', () => ({ value: undefined }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('prompt.submit', ($, e) => {
    if (e.origin.kind === 'plugin') prompts.push(e.text)
    return { text: e.text, context: e.context }
  })
  return { boots, watches, prompts, clock }
}

function boot($: Engine, lane = 'platform') {
  return $.prompt.submit({
    text: `/pm-v2 ${lane}`, command: { name: 'pm-v2', args: lane }, wait: false, origin: ORIGIN,
  })
}

function done($: Engine, turnId: string, agentId?: string) {
  return $.turn.complete({ turnId, agentId, answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' })
}

async function turn($: Engine, turnId: string, text: string) {
  await $.turn.start({ turnId, text })
  await done($, turnId)
}

test('an inline /pm-v2 command runs boot-report and supplies its context', async ($, on) => {
  const w = world(on)
  await $.prompt.submit({ text: 'Discuss /pm-v2 platform', wait: false, origin: ORIGIN })
  expect(w.boots).toEqual([])
  expect(w.watches).toEqual([])
  expect((await boot($, 'platform/evil')).drop).toBeDefined()

  const result = await boot($)
  await w.clock.advance(1)
  const env = { CLAUDE_CODE_SESSION_ID: SID }
  expect(w.boots).toEqual([{
    argv: ['boot-report', 'pm-cc-platform'], init: { cwd: CWD, env, timeoutMs: 600_000 },
  }])
  expect(result.context?.[0]).toBe(REPORT)
  expect(result.context?.[1]).toContain('<role>-inbox')
  expect(result.context?.[1]).toContain('Codex and Antigravity')
  expect(w.watches).toEqual([{
    argv: ['watch-lane', 'pm-cc-platform'], cwd: CWD, env: { ...env, AGENT_WATCH_LANE_CC_PLUGIN: '1' },
  }])
  await boot($, 'product')
  expect(w.watches).toHaveLength(1)
})

test('a partial boot report still starts the lane', async ($, on) => {
  const w = world(on, [], { bootExitCode: 1 })
  const result = await boot($)
  await w.clock.advance(1)
  expect(result.context?.[0]).toBe(REPORT)
  expect(result.context?.[1]).toContain('status 1')
  expect(w.watches).toHaveLength(1)
})

test('the watcher re-arms only after the specific wake turn completes', async ($, on) => {
  const w = world(on, ['worker:task done\n', 'activity:21 fixture commented'], { watchDelay: MINUTE })
  await boot($)
  await w.clock.advance(1)
  expect(w.prompts).toEqual([])
  await w.clock.advance(MINUTE)
  expect(w.prompts[0]).toContain('worker:task done')
  expect(w.prompts[0]).toContain('recorded result')
  expect(w.watches).toHaveLength(1)

  await turn($, 'earlier-user-turn', 'I am still working.')
  await $.turn.start({ turnId: 'wake', text: w.prompts[0] ?? '' })
  await done($, 'child', 'native-subagent')
  await w.clock.settle()
  expect(w.watches).toHaveLength(1)

  await done($, 'wake')
  await w.clock.advance(MINUTE)
  expect(w.watches).toHaveLength(2)
  expect(w.prompts[1]).toContain('activity:21')
})

test('a bus wake identifies the file to handle and where to archive it', async ($, on) => {
  const event = 'bus:/fixture/session-bus/pm-cc-platform-inbox/message.md from=pm-cc-product subject="Handoff"'
  const w = world(on, [event])
  await boot($)
  await w.clock.advance(1)

  const [instructions, details] = w.prompts[0]?.split('\n') ?? []
  expect(instructions).toContain('archive/')
  expect(instructions).toContain('<role>-inbox')
  expect(details).toBe(JSON.stringify(event))
})

test('a timeout starts another watcher silently', async ($, on) => {
  const w = world(on, ['timeout: no event in 55m\n', ''])
  await boot($)
  await w.clock.advance(1)
  expect(w.watches).toHaveLength(2)
  expect(w.prompts).toEqual([])
})

test('an empty immediate exit waits 60 seconds before retrying', async ($, on) => {
  const w = world(on, [''])
  await boot($)
  await w.clock.advance(MINUTE)
  expect(w.watches).toHaveLength(1)
  await w.clock.advance(1)
  expect(w.watches).toHaveLength(2)
  expect(w.prompts).toEqual([])
})

test('keep-warm starts at 57 idle minutes, caps at eight, and resets after a real turn', { timeoutMs: 25_000 }, async ($, on) => {
  const w = world(on, [''])
  await boot($)
  await $.turn.start({ turnId: 'boot', text: '/pm-v2 platform' })
  await w.clock.advance(57 * MINUTE)
  expect(w.prompts).toEqual([])
  await done($, 'boot')
  await w.clock.advance(57 * MINUTE - 1)
  expect(w.prompts).toEqual([])
  await w.clock.advance(1)

  for (let count = 1; count <= 8; count++) {
    expect(w.prompts).toHaveLength(count)
    const prompt = w.prompts[count - 1] ?? ''
    expect(prompt.split('\n')).toHaveLength(1)
    await turn($, `ping-${count}`, prompt)
    await w.clock.advance(57 * MINUTE)
  }
  expect(w.prompts).toHaveLength(8)

  await turn($, 'real', 'Check the board.')
  await w.clock.advance(57 * MINUTE)
  expect(w.prompts).toHaveLength(9)
})
