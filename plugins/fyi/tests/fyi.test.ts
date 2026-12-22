import type { On, ProcessRunInit, ProcessSpawnRequest } from 'claude-code'
import { expect, mock, test, type TestBody } from 'claude-code/testing'

type Engine = Parameters<TestBody>[0]
const MINUTE = 60_000
const REPORT = '# boot-report — role: pm-cc-platform\nRules and state for the lane.'
const CWD = '/fixture/checkout'
const SID = 'fixture-session'
const ORIGIN = { kind: 'composer' } as const
const LANE = { plugin: 'fyi', key: 'lane' } as const
const KEPT = { role: 'pm-cc-platform', cwd: CWD }

const URL = 'https://github.com/acme/app/pull/21#discussion_r902'

function world(on: On, outputs: string[] | Record<string, string[]> = [], { watchDelay = 0, bootExitCode = 0, bootStdout = REPORT, roleFile = 'pm-cc-platform', postExitCode = 0 } = {}) {
  const clock = mock.clock(on)
  const boots: { argv: readonly string[]; init?: ProcessRunInit }[] = []
  const posts: { argv: readonly string[]; init?: ProcessRunInit }[] = []
  const tools: string[] = []
  const watches: ProcessSpawnRequest[] = []
  const prompts: string[] = []
  const acks: string[] = []
  const stream = (role: string) => Array.isArray(outputs) ? outputs : outputs[role]
  on('session.cwd', () => ({ value: CWD }))
  on('session.id', () => ({ value: SID }))
  on('tool.register', ($, e) => {
    tools.push(e.name)
    return { value: { tool: `mcp__fyi__${e.name}` } }
  })
  on('process.run', ($, e) => {
    if (e.argv[0] === 'watch-lane') {
      const role = e.argv[1] ?? ''
      expect(e.argv[2]).toBe('--ack')
      expect(e.argv[3]).toBe('1:42')
      acks.push(role)
      stream(role)?.shift()
      return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[0] === 'bgh') {
      posts.push({ argv: e.argv, init: e.init })
      const failed = postExitCode !== 0
      return { value: { exitCode: postExitCode, stdout: failed ? '' : `${URL}\n`, stderr: failed ? 'HTTP 404: Not Found' : '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    boots.push({ argv: e.argv, init: e.init })
    return { value: { exitCode: bootExitCode, stdout: bootStdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('process.spawn', async function* ($, e) {
    watches.push({ argv: e.argv, cwd: e.cwd, env: e.env })
    const queue = stream(e.argv[1] ?? '')
    const output = queue?.[0]
    if (!output || output.startsWith('timeout:')) queue?.shift()
    if (output === undefined) await clock.sleep(24 * 60 * MINUTE)
    else if (output) {
      if (watchDelay) await clock.sleep(watchDelay)
      yield { stream: 'stdout', text: output.startsWith('timeout:') ? output : JSON.stringify({ text: output, position: '1:42' }) }
    }
    return { value: { code: 0, signal: null } }
  })
  on('ui.log', () => ({ value: undefined }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('fs.read', ($, e) => (e.path === `/tmp/cc-session-roles/${SID}` && roleFile ? { value: roleFile } : { value: '' }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  const gate = { refuse: false }
  on('prompt.submit', ($, e) => {
    if (e.origin.kind === 'plugin' && gate.refuse) return { drop: 'busy' }
    if (e.origin.kind === 'plugin') prompts.push(e.text)
    return { text: e.text, context: e.context }
  })
  return { boots, watches, prompts, clock, gate, posts, tools, acks }
}

function toggle($: Engine, args: string) {
  const command = { command: 'fyi', args, origin: ORIGIN, presentation: { isFullscreen: false, columns: 80 } }
  return $.command.run(command)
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

  const result = await boot($)
  await w.clock.advance(1)
  const env = { CLAUDE_CODE_SESSION_ID: SID }
  expect(w.boots).toEqual([{
    argv: ['boot-report', 'pm-cc-platform'], init: { cwd: CWD, env, timeoutMs: 600_000 },
  }])
  expect(result.context).toEqual([REPORT])
  expect(w.watches).toEqual([{
    argv: ['watch-lane', 'pm-cc-platform', '--peek'], cwd: CWD, env,
  }])
  await boot($, 'product')
  expect(w.watches).toHaveLength(1)
})

for (const args of ['', 'staff want saved replies', '#123', '123', 'platform/evil']) {
  test(`/pm-v2 ${args || 'alone'} needs no lane: it boots as main, and a later request in the session goes through`, async ($, on) => {
    const w = world(on, { 'pm-cc-main': ['worker:export done'] })
    expect((await boot($, args)).context).toEqual([REPORT])
    await w.clock.advance(1)
    expect(w.boots.map(call => call.argv)).toEqual([['boot-report', 'pm-cc-main']])
    expect(w.watches[0]?.argv).toEqual(['watch-lane', 'pm-cc-main', '--peek'])
    expect(w.prompts).toEqual(['worker:export done'])
    expect((await boot($, 'another request')).drop).toBeUndefined()
    expect((await boot($, 'platform')).drop).toBeDefined()
    expect(w.boots).toHaveLength(1)
  })
}

test('without a lane, a failed boot report still runs the skill', async ($, on) => {
  const w = world(on, [], { bootExitCode: 1, bootStdout: '' })
  expect((await boot($, 'platform')).drop).toBeDefined()
  const result = await boot($, '')
  expect(result.drop).toBeUndefined()
  expect(result.context?.[0]).toContain('No boot report or watcher')
  expect(w.watches).toEqual([])
})

test('a product session wakes only for the product stream and keeps its role when re-armed', async ($, on) => {
  const streams = {
    'pm-cc-platform': ['main:red aaaaaaaaa'],
    'pm-cc-product': ['pr:18 merged bbbbbbbbb', 'bus:pm-cc-platform handoff.md "Ready"'],
  }
  const w = world(on, streams)
  await boot($, 'product')
  await w.clock.advance(1)
  expect(w.prompts).toEqual(['pr:18 merged bbbbbbbbb'])
  await turn($, 'wake', w.prompts[0] ?? '')
  await w.clock.settle()
  expect(w.prompts).toEqual(['pr:18 merged bbbbbbbbb', 'bus:pm-cc-platform handoff.md "Ready"'])
  expect(streams['pm-cc-platform']).toEqual(['main:red aaaaaaaaa'])
  expect(w.watches.map(call => call.argv)).toEqual([['watch-lane', 'pm-cc-product', '--peek'], ['watch-lane', 'pm-cc-product', '--peek']])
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
  const lines = 'worker:task needs-help ["Which account?"]\nworker:other waiting-done run 47461244063 success\n'
  const w = world(on, [lines, 'pr:21 reviewer comments ["Ship it"]'], { watchDelay: MINUTE })
  await boot($)
  await w.clock.advance(1)
  expect(w.prompts).toEqual([])
  await w.clock.advance(MINUTE)
  expect(w.prompts[0]).toBe(lines.trim())
  expect(w.watches).toHaveLength(1)

  await turn($, 'earlier-user-turn', 'I am still working.')
  await $.turn.start({ turnId: 'wake', text: w.prompts[0] ?? '' })
  await done($, 'child', 'native-subagent')
  await w.clock.settle()
  expect(w.watches).toHaveLength(1)

  await done($, 'wake')
  await w.clock.advance(MINUTE)
  expect(w.watches).toHaveLength(2)
  expect(w.prompts[1]).toBe('pr:21 reviewer comments ["Ship it"]')
})

test('boot keeps the lane for a reload, and the session end clears it', async ($, on) => {
  const w = world(on)
  const kept: unknown[] = []
  on('state.set', ($, e, next) => {
    if (e.key === LANE.key) kept.push(e.value)
    return next(e)
  })
  await boot($)
  await w.clock.advance(1)
  expect(kept).toEqual([KEPT])

  await $.session.end({ reason: 'other', sessionId: SID, resume: { id: SID } })
  expect(kept).toEqual([KEPT, null])
})

test('a reloaded copy restarts the kept lane and delivers batches across a typed turn', async ($, on) => {
  const first = 'pr:8681 merged 0a1b2c3'
  const second = 'pr:8697 merged 4d5e6f7'
  const w = world(on, [first, second], { watchDelay: MINUTE })
  on('state.get', ($, e, next) => (e.key === LANE.key ? { value: { value: KEPT, version: 1 } } : next(e)))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await w.clock.advance(1)
  expect(w.watches).toEqual([{
    argv: ['watch-lane', 'pm-cc-platform', '--peek'], cwd: CWD,
    env: { CLAUDE_CODE_SESSION_ID: SID },
  }])

  await turn($, 'typed', 'Check the board.')
  await w.clock.advance(MINUTE)
  expect(w.prompts).toEqual([first])
  await turn($, 'wake-1', first)
  await turn($, 'typed-meanwhile', 'Is the import done?')
  await w.clock.advance(MINUTE)
  expect(w.watches).toHaveLength(2)
  expect(w.prompts).toEqual([first, second])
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
    expect(prompt).toBe(`keep-warm ${count}/8: just end turn`)
    await turn($, `ping-${count}`, prompt)
    await w.clock.advance(57 * MINUTE)
  }
  expect(w.prompts).toHaveLength(8)

  await turn($, 'real', 'Check the board.')
  await w.clock.advance(57 * MINUTE)
  expect(w.prompts).toHaveLength(9)
  expect(w.prompts[8]).toBe('keep-warm 1/8: just end turn')
})

test('/fyi off stops the watcher and keep-warm, /fyi on and a bare /fyi bring them back', { timeoutMs: 25_000 }, async ($, on) => {
  const w = world(on)
  const fyi = async (args: string) => (await toggle($, args)).text
  await boot($)
  await w.clock.advance(1)
  expect(w.watches).toHaveLength(1)
  await turn($, 'boot', '/pm-v2 platform')

  expect(await fyi('off')).toContain('fyi off')
  await w.clock.advance(60 * MINUTE)
  expect(w.prompts).toEqual([])
  expect(w.watches).toHaveLength(1)

  expect(await fyi('on')).toContain('fyi on')
  await w.clock.advance(1)
  expect(w.watches).toHaveLength(2)
  expect(await fyi('')).toContain('fyi off')
  expect(await fyi('')).toContain('fyi on')
  await w.clock.advance(1)
  expect(w.watches).toHaveLength(3)
  expect(await fyi('maybe')).toContain('Usage')
  expect((await boot($, 'product')).drop).toContain('already has lane')
  await fyi('off')
  expect((await boot($, 'product')).drop).toContain('already has lane')
  await fyi('on')
  await w.clock.advance(57 * MINUTE)
  expect(w.prompts).toEqual(['keep-warm 1/8: just end turn'])
})

test('/fyi on without a lane role answers with usage', async ($, on) => {
  const w = world(on, [], { roleFile: '' })
  const result = await toggle($, 'on')
  expect(result.text).toContain('Usage')
  await w.clock.advance(1)
  expect(w.watches).toEqual([])
})

test('a reload while fyi is off keeps the lane booted and the watcher stopped', async ($, on) => {
  const w = world(on)
  on('state.get', ($, e, next) => (e.key === LANE.key ? { value: { value: { ...KEPT, off: true }, version: 1 } } : next(e)))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await w.clock.advance(1)
  expect(w.watches).toEqual([])
  expect((await boot($, 'product')).drop).toContain('already has lane pm-cc-platform')
})

test('a batch whose submit was refused survives /fyi off and on', async ($, on) => {
  const w = world(on, ['pr:9 merged 1a2b3c4'])
  w.gate.refuse = true
  await boot($)
  await w.clock.advance(1)
  await toggle($, 'off')
  expect(w.acks).toEqual([])
  w.gate.refuse = false
  await toggle($, 'on')
  await w.clock.advance(1)
  expect(w.prompts).toEqual(['pr:9 merged 1a2b3c4'])
  expect(w.acks).toEqual(['pm-cc-platform'])
})

test('a line with reply targets gets refs, and fyi_reply posts to each target and returns the URL', async ($, on) => {
  const lines = [
    'pr:21 reviewer comments [a.ts:L3:"why?", b.ts:L9:"and this"]\t[{"thread":901},{"thread":902}]',
    'issue:40 owner comments ["Ship it\\nnow"]\t[{"quote":"Ship it"}]',
    'pr:21 merged 0a1b2c3d4',
  ].join('\n')
  const w = world(on, [lines])
  on('tool.check', () => ({ decision: 'allow' }))
  await boot($)
  await w.clock.advance(1)
  expect(w.tools).toEqual(['fyi_reply'])
  expect(w.prompts[0]).toBe([
    'pr:21 reviewer comments [a.ts:L3:"why?", b.ts:L9:"and this"] [reply r1 r2]',
    'issue:40 owner comments ["Ship it\\nnow"] [reply r3]',
    'pr:21 merged 0a1b2c3d4',
  ].join('\n'))

  const reply = (ref: string) => $.tool.call({ tool: 'mcp__fyi__fyi_reply', ref, text: 'Done.' })
  expect((await reply('r2')).result).toBe(URL)
  await reply('r3')
  const init = { cwd: CWD, env: { CLAUDE_CODE_SESSION_ID: SID }, timeoutMs: 60_000 }
  expect(w.posts).toEqual([
    { argv: ['bgh', 'api', '--method', 'POST', 'repos/{owner}/{repo}/pulls/21/comments/902/replies', '-f', 'body=Done.', '--jq', '.html_url'], init },
    { argv: ['bgh', 'api', '--method', 'POST', 'repos/{owner}/{repo}/issues/40/comments', '-f', 'body=> Ship it\n\nDone.', '--jq', '.html_url'], init },
  ])
  expect((await reply('r9')).text).toContain('fyi_reply unknown-ref')
})

test('a subagent cannot call fyi_reply, even with a ref the lane holds', async ($, on) => {
  const w = world(on, ['pr:21 reviewer comments ["x"]\t[{"quote":"x"}]'])
  on('tool.check', () => ({ decision: 'allow' }))
  await boot($)
  await w.clock.advance(1)
  const denied = await $.tool.call({ tool: 'mcp__fyi__fyi_reply', ref: 'r1', text: 'Done.', agentId: 'worker-1' })
  expect(denied.text).toContain('fyi_reply main-loop-only')
  expect(w.posts).toEqual([])
})

test('a failed post returns the coded error', async ($, on) => {
  const w = world(on, ['pr:21 reviewer comments ["x"]\t[{"quote":"x"}]'], { postExitCode: 1 })
  on('tool.check', () => ({ decision: 'allow' }))
  await boot($)
  await w.clock.advance(1)
  const failed = await $.tool.call({ tool: 'mcp__fyi__fyi_reply', ref: 'r1', text: 'Done.' })
  expect(failed.text).toBe('fyi_reply post-failed: exit 1: HTTP 404: Not Found')
})
