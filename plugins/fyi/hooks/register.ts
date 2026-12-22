import type { EngineInterface, Register, Timer } from 'claude-code'
import type { Replies, ReplyTarget } from '../types/index.d.ts'

const IDLE_MS = 57 * 60_000
const KEEP_MAX = 8
const RETRY_MS = 60_000
const LANE = { plugin: 'fyi', key: 'lane' } as const
const ROLE_DIR = '/tmp/cc-session-roles'
const LANE_ROLE = /^pm-cc-[a-z0-9]+$/
type Booted = { role: string; cwd: string }
const USAGE = 'Usage: /fyi [on|off]. Run /pm-v2 <lane> first so the session has a lane.'
const REPLIES = { plugin: 'fyi', key: 'replies' } as const
const REPLY_TOOL = 'mcp__fyi__fyi_reply'
const REPLY_SPEC = {
  name: 'fyi_reply',
  title: 'fyi reply',
  description: 'Reply where an fyi event line came from: in its GitHub review thread, or as a new comment quoting the line on its PR or issue. ref is the rN from the line\'s [reply rN]; text is the reply in Markdown. Returns the posted URL.',
  inputSchema: {
    type: 'object',
    properties: { ref: { type: 'string', pattern: '^r[0-9]+$' }, text: { type: 'string', minLength: 1 } },
    required: ['ref', 'text'],
    additionalProperties: false,
  },
  isDeferred: false,
} as const

function mark(lines: string, replies: Replies, cwd: string) {
  return lines.split('\n').map(line => {
    const tab = line.indexOf('\t')
    if (tab < 0) return line
    const head = line.slice(0, tab)
    const number = /^(?:pr|issue):(\d+) /.exec(head)?.[1]
    let targets: unknown
    try {
      targets = JSON.parse(line.slice(tab + 1))
    } catch {}
    if (!number || !Array.isArray(targets) || !targets.length) return head
    const refs = targets.map((target: ReplyTarget) => {
      const ref = `r${++replies.next}`
      replies.targets[ref] = { number, cwd, thread: target.thread, quote: target.quote }
      return ref
    })
    return `${head} [reply ${refs.join(' ')}]`
  }).join('\n')
}

async function offerReply($: EngineInterface) {
  await $.tool.register(REPLY_SPEC).catch(error => $.ui.log(`fyi: could not register fyi_reply: ${String(error)}`))
}

type Wake = { text: string; turnId?: string; complete: () => void }
type Lane = {
  role: string
  cwd: string
  env: { CLAUDE_CODE_SESSION_ID: string }
  wake?: Wake
  watcher?: ReturnType<EngineInterface['process']['spawn']>
  idleTimer?: Timer
  pings: number
  warming?: string
  mainTurn?: string
  stopped?: boolean
}

async function deliver($: EngineInterface, active: Lane, text: string, position: string) {
  while (!active.stopped) {
    const swept = new Promise<void>(complete => {
      active.wake = { text, complete }
    })
    try {
      const result = await $.prompt.submit({ text })
      if (result.drop !== undefined) throw new Error(result.drop)
    } catch (error) {
      $.ui.log(`fyi: could not submit event: ${String(error)}`)
      await $.clock.sleep(RETRY_MS)
      continue
    }
    // A refused prompt stays unread across /fyi off and plugin reloads.
    // Once accepted, retry only the position write, never the prompt.
    do {
      try {
        const ack = await $.process.run(['watch-lane', active.role, '--ack', position], {
          cwd: active.cwd, env: active.env, timeoutMs: 10_000,
        })
        if (ack.exitCode !== 0) throw new Error(ack.stderr)
        break
      } catch (error) {
        $.ui.log(`fyi: could not save event position: ${String(error)}`)
        await $.clock.sleep(RETRY_MS)
      }
    } while (!active.stopped)
    await swept
    if (active.stopped) break
    $.ui.log(`fyi: ${active.role} batch turn ended`, { to: 'debug' })
    return
  }
  $.ui.log(`fyi: ${active.role} stopped before the batch turn ended`)
}

async function watch($: EngineInterface, active: Lane, replies: Replies) {
  const { role, cwd, env } = active
  while (!active.stopped) {
    try {
      let stdout = ''
      active.watcher = $.process.spawn({ argv: ['watch-lane', role, '--peek'], cwd, env })
      for await (const piece of active.watcher) {
        if (piece.stream === 'stdout') stdout += piece.text
      }
      if (active.stopped) break
      const lines = stdout.trim()
      if (lines.startsWith('timeout:')) continue
      if (lines) {
        const { text, position } = JSON.parse(lines)
        if (!/^\d+:\d+$/.test(position)) throw new Error('Invalid event position')
        const marked = mark(text.trimEnd(), replies, cwd)
        await $.state.set(REPLIES, replies)
        await deliver($, active, marked, position)
        continue
      }
      $.ui.log(`fyi: watch-lane ${role} exited without an event, retrying in 60s`)
    } catch (error) {
      if (active.stopped) break
      $.ui.log(`fyi: watcher failed: ${String(error)}`)
    } finally {
      active.watcher = undefined
    }
    await $.clock.sleep(RETRY_MS)
  }
  $.ui.log(`fyi: watch-lane ${role} stopped`)
}

function start($: EngineInterface, active: Lane, replies: Replies) {
  $.clock.after(1, () => {
    void watch($, active, replies).catch(error => {
      active.stopped = true
      $.ui.log(`fyi: watch-lane ${active.role} stopped: ${String(error)}`)
    })
  })
}

function armKeepWarm($: EngineInterface, active: Lane, delay = IDLE_MS) {
  active.idleTimer?.cancel()
  if (active.pings >= KEEP_MAX) return
  active.idleTimer = $.clock.after(delay, () => {
    if (active.stopped || active.mainTurn !== undefined || active.wake || active.warming) return
    const text = `keep-warm ${active.pings + 1}/${KEEP_MAX}: just end turn`
    active.warming = text
    void (async () => {
      try {
        const result = await $.prompt.submit({ text })
        if (result.drop !== undefined) throw new Error(result.drop)
      } catch (error) {
        active.warming = undefined
        $.ui.log(`fyi: could not submit keep-warm: ${String(error)}`)
        if (!active.stopped && active.mainTurn === undefined) armKeepWarm($, active, RETRY_MS)
      }
    })()
  })
}

function stop(active: Lane) {
  active.stopped = true
  active.idleTimer?.cancel()
  active.wake?.complete()
  void active.watcher?.return({ code: null, signal: null }).catch(() => {})
}

async function lookupRole($: EngineInterface, sid: string) {
  if (!sid || /[/]|\.\./.test(sid)) return ''
  const text = await $.fs.read(`${ROLE_DIR}/${sid}`).catch(() => '')
  return typeof text === 'string' ? text.trim() : ''
}

async function enable($: EngineInterface, replies: Replies, booted?: Booted): Promise<Lane | undefined> {
  const sid = await $.session.id()
  const role = booted?.role ?? await lookupRole($, sid)
  if (!LANE_ROLE.test(role)) return undefined
  const cwd = booted?.cwd ?? await $.session.cwd()
  const active: Lane = { role, cwd, env: { CLAUDE_CODE_SESSION_ID: sid }, pings: 0 }
  await offerReply($)
  start($, active, replies)
  await $.state.set(LANE, { role, cwd })
  return active
}

export const register: Register = on => {
  let lane: Lane | undefined
  let booted: Booted | undefined

  on('command.run', { command: 'fyi' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg !== '' && arg !== 'on' && arg !== 'off') return { text: USAGE }
    if (arg === 'off' || (arg === '' && lane)) {
      if (!lane) return { text: booted ? 'fyi is already off.' : USAGE }
      const { role, cwd } = lane
      stop(lane)
      booted = { role, cwd }
      lane = undefined
      await $.state.set(LANE, { role, cwd, off: true })
      return { text: `fyi off: watcher and keep-warm for ${role} stopped.` }
    }
    if (lane) return { text: `fyi is already on for ${lane.role}.` }
    lane = await enable($, replies, booted)
    booted = lane ? { role: lane.role, cwd: lane.cwd } : booted
    if (lane && lane.mainTurn === undefined) armKeepWarm($, lane)
    return { text: lane ? `fyi on: watching ${lane.role}.` : USAGE }
  })

  let replies: Replies = { next: 0, targets: {} }

  on('tool.run', { tool: REPLY_TOOL }, async ($, e) => {
    // Refs belong to the lane's own event lines, which a subagent never sees.
    if (e.agentId) return { deny: 'fyi_reply main-loop-only: refs come from the lane session\'s event lines; a worker replies on its own PR with `bgh api`' }
    const ref = String(e.ref ?? '')
    const target = replies.targets[ref]
    if (!target) return { deny: `fyi_reply unknown-ref: ${ref} is not a reply ref of this session` }
    const text = String(e.text ?? '')
    const [path, body] = target.thread === undefined
      ? [`repos/{owner}/{repo}/issues/${target.number}/comments`, `> ${target.quote ?? ''}\n\n${text}`]
      : [`repos/{owner}/{repo}/pulls/${target.number}/comments/${target.thread}/replies`, text]
    try {
      const posted = await $.process.run(
        ['bgh', 'api', '--method', 'POST', path, '-f', `body=${body}`, '--jq', '.html_url'],
        { cwd: target.cwd, env: { CLAUDE_CODE_SESSION_ID: await $.session.id() }, timeoutMs: 60_000 },
      )
      const url = posted.stdout.trim()
      if (posted.exitCode === 0 && url.startsWith('https://')) return { result: url }
      const why = posted.stderr.trim().split('\n')[0] || url || 'no URL returned'
      return { deny: `fyi_reply post-failed: exit ${posted.exitCode}: ${why}` }
    } catch (error) {
      return { deny: `fyi_reply post-failed: ${String(error)}` }
    }
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command?.name !== 'pm-v2') return next(e)
    const args = e.command.args.trim()
    // One lowercase word is a lane. Nothing, or a request, runs as the lane `main`.
    const named = /^[a-z][a-z0-9]*$/.test(args)
    const role = `pm-cc-${named ? args : 'main'}`
    if (lane || booted) {
      if (!named) return next(e)
      return { drop: `This session already has lane ${lane?.role ?? booted?.role}. Start a new session to boot a lane.` }
    }

    const active: Lane = {
      role,
      cwd: await $.session.cwd(),
      env: { CLAUDE_CODE_SESSION_ID: await $.session.id() },
      pings: 0,
    }
    lane = active
    let report
    try {
      report = await $.process.run(['boot-report', role], { cwd: active.cwd, env: active.env, timeoutMs: 10 * 60_000 })
      if (!report.stdout.trim()) {
        throw new Error(report.stderr.trim() || 'boot-report returned no report')
      }
    } catch (error) {
      if (lane === active) lane = undefined
      if (named) return { drop: `fyi: ${String(error)}` }
      // The skill works without a boot report, so a request still goes through.
      return next({ ...e, context: [...(e.context ?? []), `No boot report or watcher: ${String(error)}`] })
    }
    if (lane !== active) return { drop: 'The PM session ended during boot.' }

    await offerReply($)
    const context = [...(e.context ?? []), report.stdout]
    if (report.exitCode !== 0) context.push(`boot-report exited with status ${report.exitCode}. The report may be incomplete.`)
    const submitted = await next({ ...e, context })
    if (submitted.drop !== undefined) {
      if (lane === active) lane = undefined
    } else if (lane === active) {
      booted = { role, cwd: active.cwd }
      start($, active, replies)
      await $.state.set(LANE, { role, cwd: active.cwd })
    }
    return submitted
  })

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'fyi', description: 'Toggle the lane watcher and keep-warm: /fyi, /fyi on, /fyi off' })
    const started = await next(e)
    const { value: kept } = await $.state.get(LANE)
    const { value: keptReplies } = await $.state.get(REPLIES)
    if (keptReplies) replies = keptReplies
    const sessionId = await $.session.id()
    if (kept && LANE_ROLE.test(kept.role) && !lane && !booted) {
      booted = { role: kept.role, cwd: kept.cwd }
      if (!kept.off) {
        const active: Lane = { role: kept.role, cwd: kept.cwd, env: { CLAUDE_CODE_SESSION_ID: sessionId }, pings: 0 }
        lane = active
        $.ui.log(`fyi: lane ${kept.role} resumed after the plugin reloaded`)
        await offerReply($)
        start($, active, replies)
        armKeepWarm($, active)
      }
    }
    return started
  })

  on('turn.start', ($, e, next) => {
    if (lane && e.agentId === undefined) {
      lane.mainTurn = e.turnId
      lane.idleTimer?.cancel()
      if (lane.warming && e.text.includes(lane.warming)) {
        lane.pings++
        lane.warming = undefined
      } else {
        lane.pings = 0
      }
      if (lane.wake && e.text.includes(lane.wake.text)) lane.wake.turnId = e.turnId
    }
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (lane && e.agentId === undefined && e.turnId === lane.mainTurn) {
      lane.mainTurn = undefined
      if (lane.wake?.turnId === e.turnId) {
        const wake = lane.wake
        lane.wake = undefined
        wake.complete()
      }
      armKeepWarm($, lane)
    }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (lane || booted) {
      if (lane) stop(lane)
      lane = undefined
      booted = undefined
      await $.state.set(LANE, null)
      replies = { next: 0, targets: {} }
      await $.state.set(REPLIES, null)
    }
    return next(e)
  })
}
