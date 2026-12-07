import type { EngineInterface, Register, Timer } from 'claude-code'

const IDLE_MS = 57 * 60_000
const KEEP_MAX = 8
const RETRY_MS = 60_000
const LANE = { plugin: 'fyi', key: 'lane' } as const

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

async function deliver($: EngineInterface, active: Lane, text: string) {
  while (!active.stopped) {
    const swept = new Promise<void>(complete => {
      active.wake = { text, complete }
    })
    try {
      const result = await $.prompt.submit({ text })
      if (result.drop !== undefined) throw new Error(result.drop)
      await swept
      if (active.stopped) break
      $.ui.log(`fyi: ${active.role} batch turn ended`, { to: 'debug' })
      return
    } catch (error) {
      $.ui.log(`fyi: could not submit event: ${String(error)}`)
      await $.clock.sleep(RETRY_MS)
    }
  }
  $.ui.log(`fyi: ${active.role} stopped before the batch turn ended`)
}

async function watch($: EngineInterface, active: Lane) {
  const { role, cwd } = active
  const env = { ...active.env, AGENT_WATCH_LANE_CC_PLUGIN: '1' }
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

export const register: Register = on => {
  let lane: Lane | undefined

  on('prompt.submit', async ($, e, next) => {
    if (e.command?.name !== 'pm-v2') return next(e)
    const name = e.command.args.trim()
    if (!/^[a-z0-9]+$/.test(name)) return { drop: 'Usage: /pm-v2 <lane>' }
    const role = `pm-cc-${name}`
    if (lane) {
      return { drop: `This session already has lane ${lane.role}. Start a new session to boot a lane.` }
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
      start($, active)
      await $.state.set(LANE, { role, cwd: active.cwd })
    }
    return submitted
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const { value: kept } = await $.state.get(LANE)
    const sessionId = await $.session.id()
    if (kept && !lane) {
      const active: Lane = { role: kept.role, cwd: kept.cwd, env: { CLAUDE_CODE_SESSION_ID: sessionId }, pings: 0 }
      lane = active
      $.ui.log(`fyi: lane ${kept.role} resumed after the plugin reloaded`)
      start($, active)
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
    if (lane) {
      lane.stopped = true
      lane.idleTimer?.cancel()
      lane.wake?.complete()
      void lane.watcher?.return({ code: null, signal: null }).catch(() => {})
      lane = undefined
      await $.state.set(LANE, null)
    }
    return next(e)
  })
}
