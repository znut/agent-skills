import type { RunStatus } from '../types'

export const TAIL_LINES = 40

// Base64 in 8 KiB slices: one spread of a large array overflows the argument limit.
export function toBase64(bytes: Uint8Array): string {
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(text)
}

export function baseName(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() ?? path
}

export function parentDir(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const cut = trimmed.lastIndexOf('/')
  return cut <= 0 ? '/' : trimmed.slice(0, cut)
}

// The run's `provider` file: openai and codex are gpt, claude is claude; any other value as written.
export function kindOf(provider: string, isPanel: boolean): string {
  if (provider === 'openai' || provider === 'codex') return 'gpt'
  if (provider === 'antigravity' || provider === 'agy') return 'agy'
  if (provider === 'claude') return isPanel ? 'claude-panel' : 'claude'
  return provider
}

export function labelOf(dir: string, isPanel: boolean): string {
  if (isPanel) return `rev ${baseName(parentDir(dir)).slice(0, 8)}/${baseName(dir)}`
  return baseName(dir)
}

export function statusOf(hasDone: boolean, exitCode: string, isAlive: boolean): RunStatus {
  if (hasDone) return exitCode === '' || exitCode === '0' ? 'done' : 'failed'
  return isAlive ? 'running' : 'dead'
}

export function epochMs(text: string): number | null {
  const seconds = Number.parseInt(text, 10)
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
}

export function elapsed(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, '0')}m`
  return `${Math.floor(hours / 24)}d${String(hours % 24).padStart(2, '0')}h`
}

export function lines(text: string): string[] {
  return text.split('\n').filter(line => line.trim() !== '')
}

function oneLine(text: string, width = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > width ? `${flat.slice(0, width - 1)}…` : flat
}

function parseJson(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

// codex exec --json events: agent messages, finished commands, errors.
export function codexTail(jsonl: string): string[] {
  const out: string[] = []
  for (const line of jsonl.split('\n')) {
    const event = parseJson(line)
    const item = event?.item as Record<string, unknown> | undefined
    if (event?.type === 'item.completed' && item?.type === 'agent_message') {
      out.push(...lines(String(item.text ?? '')))
    } else if (event?.type === 'item.completed' && item?.type === 'command_execution') {
      const command = String(item.command ?? '').replace(/^\S*bash -lc ['"]?/, '')
      out.push(`$ ${oneLine(command, 120)}  (exit ${String(item.exit_code ?? '?')})`)
    } else if (event?.type === 'error' || event?.type === 'turn.failed') {
      out.push(`error: ${oneLine(JSON.stringify(event.error ?? event.message ?? ''))}`)
    }
  }
  return out.slice(-TAIL_LINES)
}

// claude -p --output-format json writes one object; its `result` is the final message.
export function resultJsonMessage(text: string): string {
  const result = parseJson(text)?.result
  return typeof result === 'string' ? result : ''
}

// One key of `.agent/local.env`: `key=value` lines (a `#` line never starts with a key), the
// value everything after the first `=`, a leading `~/` read as $HOME; null when absent or empty.
export function localEnvValue(text: string, key: string, home: string): string | null {
  const line = text.split('\n').find(one => one.startsWith(`${key}=`))
  const value = line?.slice(key.length + 1).trim().replace(/^~(?=\/)/, home).replace(/(.)\/+$/, '$1')
  return value || null
}

// A chain from its newest merged issue on: the last merged one before the first open one stays,
// the merged ones before it go.
export type ChainLink = { n: number; mark: 'merged' | 'active' | 'next' }

export function chainLinks(chain: number[], merged: Set<number>, active: Set<number>): ChainLink[] {
  const open = chain.findIndex(n => !merged.has(n))
  const from = open < 0 ? chain.length - 1 : Math.max(0, open - 1)
  return chain.slice(from).map(n => ({ n, mark: merged.has(n) ? 'merged' : active.has(n) ? 'active' : 'next' }))
}

// A PR's mark from its gh-status file: a conflict wins, then red, green, and running for the rest.
export type PrMark = '⚡' | '✗' | '✓' | '⋯'

export function prMark(mergeable: unknown, checks: unknown): PrMark {
  if (mergeable === 'CONFLICTING') return '⚡'
  if (checks === 'FAILURE' || checks === 'ERROR') return '✗'
  return checks === 'SUCCESS' ? '✓' : '⋯'
}

const MARK_ORDER: Record<PrMark, number> = { '✓': 0, '⋯': 1, '✗': 2, '⚡': 3 }

// Green first, then running, red, conflict; by PR number within each group.
export function sortPrs<T extends { number: number; mark: PrMark }>(prs: T[]): T[] {
  return [...prs].sort((a, b) => MARK_ORDER[a.mark] - MARK_ORDER[b.mark] || a.number - b.number)
}
