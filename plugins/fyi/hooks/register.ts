import type { EngineInterface, Register, Timer } from 'claude-code'

const IDLE_MS = 57 * 60_000
const KEEP_MAX = 8
const RETRY_MS = 60_000
const LANE = { plugin: 'fyi', key: 'lane' } as const
const ROLE_DIR = '/tmp/cc-session-roles'
const LANE_ROLE = /^pm-cc-[a-z0-9]+$/
type Booted = { role: string; cwd: string }
const USAGE = 'Usage: /fyi [on|off]. Run /pm-v2 <lane> first so the session has a lane.'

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

// A batch whose submit was refused and not yet retried, which /fyi off must not lose; watch-lane already advanced past it.
let held: string | undefined

async function deliver($: EngineInterface, active: Lane, text: string) {
  while (!active.stopped) {
    const swept = new Promise<void>(complete => {
      active.wake = { text, complete }
    })
    try {
      const result = await $.prompt.submit({ text })
      if (result.drop !== undefined) throw new Error(result.drop)
      held = undefined
      await swept
      if (active.stopped) break
      $.ui.log(`fyi: ${active.role} batch turn ended`, { to: 'debug' })
      return
    } catch (error) {
      $.ui.log(`fyi: could not submit event: ${String(error)}`)
      held = text
      await $.clock.sleep(RETRY_MS)
    }
  }
  $.ui.log(`fyi: ${active.role} stopped before the batch turn ended`)
}

async function watch($: EngineInterface, active: Lane) {
  const { role, cwd } = active
  const env = { ...active.env, AGENT_WATCH_LANE_CC_PLUGIN: '1' }
  if (held && !active.stopped) {
    const text = held
    held = undefined
    await deliver($, active, text)
  }
  while (!active.stopped) {
    try {
      let stdout = ''
      active.watcher = $.process.spawn({ argv: ['watch-lane', role], cwd, env })
      for await (const piece of active.watcher) {
        if (piece.stream === 'stdout') stdout += piece.text
      }
      if (active.stopped) break
      const lines = stdout.trim()
      if (lines.startsWith('timeout:')) continue
      if (lines) {
        await deliver($, active, lines)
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

function start($: EngineInterface, active: Lane) {
  $.clock.after(1, () => {
    void watch($, active).catch(error => {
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

async function enable($: EngineInterface, booted?: Booted): Promise<Lane | undefined> {
  const sid = await $.session.id()
  const role = booted?.role ?? await lookupRole($, sid)
  if (!LANE_ROLE.test(role)) return undefined
  const cwd = booted?.cwd ?? await $.session.cwd()
  const active: Lane = { role, cwd, env: { CLAUDE_CODE_SESSION_ID: sid }, pings: 0 }
  start($, active)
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
      lane = undefined
      booted = { role, cwd }
      await $.state.set(LANE, { role, cwd, off: true })
      return { text: `fyi off: watcher and keep-warm for ${role} stopped.` }
    }
    if (lane) return { text: `fyi is already on for ${lane.role}.` }
    lane = await enable($, booted)
    booted = lane ? { role: lane.role, cwd: lane.cwd } : booted
    if (lane && lane.mainTurn === undefined) armKeepWarm($, lane)
    return { text: lane ? `fyi on: watching ${lane.role}.` : USAGE }
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command?.name !== 'pm-v2') return next(e)
    const name = e.command.args.trim()
    if (!/^[a-z0-9]+$/.test(name)) return { drop: 'Usage: /pm-v2 <lane>' }
    const role = `pm-cc-${name}`
    if (lane || booted) {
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
      return { drop: `fyi: ${String(error)}` }
    }
    if (lane !== active) return { drop: 'The PM session ended during boot.' }

    const context = [...(e.context ?? []), report.stdout]
    if (report.exitCode !== 0) context.push(`boot-report exited with status ${report.exitCode}. The report may be incomplete.`)
    const submitted = await next({ ...e, context })
    if (submitted.drop !== undefined) {
      if (lane === active) lane = undefined
    } else if (lane === active) {
      booted = { role, cwd: active.cwd }
      start($, active)
      await $.state.set(LANE, { role, cwd: active.cwd })
    }
    return submitted
  })

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'fyi', description: 'Toggle the lane watcher and keep-warm: /fyi, /fyi on, /fyi off' })
    const started = await next(e)
    const { value: kept } = await $.state.get(LANE)
    const sessionId = await $.session.id()
    if (kept && !lane && !booted) {
      booted = { role: kept.role, cwd: kept.cwd }
      if (!kept.off) {
        const active: Lane = { role: kept.role, cwd: kept.cwd, env: { CLAUDE_CODE_SESSION_ID: sessionId }, pings: 0 }
        lane = active
        $.ui.log(`fyi: lane ${kept.role} resumed after the plugin reloaded`)
        start($, active)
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
    }
    return next(e)
  })
}
