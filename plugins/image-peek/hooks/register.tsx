import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'
import type { Peek } from '../types'

// Local-only preview: the picture goes to the terminal, never to the model.
const PANE = 'image-peek'
const IMAGE = /\.(png|jpe?g|gif|webp|heic|tiff?)$/i
const current = atom({ plugin: 'image-peek', key: 'current' } as const, null as Peek, { shape: 'peek-1' })

// The terminal's Image takes PNG files only: convert others with macOS sips.
async function asPng($: any, path: string): Promise<string | null> {
  if (/\.png$/i.test(path)) return path
  const out = `/tmp/image-peek-${path.replace(/[^a-zA-Z0-9]/g, '_').slice(-80)}.png`
  const r = await $.process.run(['sips', '-s', 'format', 'png', path, '--out', out], { timeoutMs: 20_000 }).catch(() => null)
  return r?.exitCode === 0 ? out : null
}


// Size the box to the picture: a terminal cell is about twice as tall as wide.
function fit(w: number, h: number, maxCols: number, maxRows: number) {
  if (!(w > 0 && h > 0)) return { columns: maxCols, rows: maxRows }
  let columns = Math.min(maxCols, Math.max(10, Math.round(w / 8)))
  let rows = Math.round((columns * h) / w / 2)
  if (rows > maxRows) { rows = maxRows; columns = Math.round((rows * 2 * w) / h) }
  return { columns: Math.max(1, Math.min(255, columns)), rows: Math.max(1, Math.min(255, rows)) }
}

async function fileSize($: any, png: string) {
  // A redraw can interrupt the call: draw at the default size then.
  const r = await $.process.run(['sips', '-g', 'pixelWidth', '-g', 'pixelHeight', png], { timeoutMs: 10_000 }).catch(() => null)
  if (!r) return { w: 0, h: 0 }
  const out = String(r.stdout ?? '')
  return { w: Number(/pixelWidth: (\d+)/.exec(out)?.[1] ?? 0), h: Number(/pixelHeight: (\d+)/.exec(out)?.[1] ?? 0) }
}

// PNG width and height sit in the IHDR chunk, bytes 16 to 24.
function pngSize(b64: string) {
  const b = atob(b64.slice(0, 44))
  const n = (i: number) => ((b.charCodeAt(i) << 24) | (b.charCodeAt(i + 1) << 16) | (b.charCodeAt(i + 2) << 8) | b.charCodeAt(i + 3)) >>> 0
  return { w: n(16), h: n(20) }
}

// One picture for a finished Read or Write of an image file.
async function picture($: any, e: any, call: { tool: string; input: any; isRunning: boolean; isErrored: boolean }) {
  const path: unknown = call.input?.file_path
  if (call.isRunning || call.isErrored || !['Read', 'Write'].includes(call.tool)) return null
  if (typeof path !== 'string' || !IMAGE.test(path) || e.surface !== 'terminal') return null
  const png = await asPng($, path)
  if (!png) return null
  const dims = await fileSize($, png)
  const { Image } = $.ui.resolve(e)
  return <Image source={{ file: png, format: 'png' }} {...fit(dims.w, dims.h, 50, 14)} alt={path} />
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'peek', description: 'Show an image file in a pane (local only, not sent to the model)' })
    return next(e)
  })

  on('command.run', { command: 'peek' }, async ($, e) => {
    const raw = e.args.trim()
    if (!raw.startsWith('/')) return { text: 'Usage: /peek /absolute/path/to/image' }
    const png = await asPng($, raw)
    if (!png) return { text: `Could not read ${raw} as an image.` }
    await update($, current, () => ({ path: raw, png, at: Date.now() }))
    await $.ui.open({ id: PANE, title: 'Image' })
    return { text: `Showing ${raw}` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    if (e.surface !== 'terminal') return next(e)
    const { Box, Text, Image } = $.ui.resolve(e)
    const peek = await read($, current)
    if (!peek) return <Text dimColor>/peek /path/to/image</Text>
    const cols = Math.max(20, (e.viewport?.columns ?? 80) - 2)
    const rows = Math.max(8, (e.viewport?.rows ?? 24) - 3)
    return (
      <Box flexDirection="column">
        <Text dimColor>{peek.path}</Text>
        <Image source={{ file: peek.png, format: 'png', generation: peek.at }} columns={cols} rows={rows} alt={peek.path} />
      </Box>
    )
  })

  // Any image path or https PNG link in a reply renders under that reply.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const row = await next(e)
    if (e.surface !== 'terminal') return row
    const text = (e.props as { text: string }).text ?? ''
    const found = [...new Set([
      ...[...text.matchAll(/(?:file:\/\/)?(\/(?:Users|private|tmp|var)\/[^\s`)"'<>\]]+\.(?:png|jpe?g|gif|webp|heic|tiff?))/gi)].map(m => m[1]),
      ...[...text.matchAll(/https:\/\/[^\s`)"'<>\]]+\.png\b/gi)].map(m => m[0]),
    ])].filter((x): x is string => typeof x === 'string').slice(0, 4)
    if (found.length === 0) return row
    const { Box, Image } = $.ui.resolve(e)
    const pics: any[] = []
    for (const src of found) {
      if (src.startsWith('https://')) {
        const r = await $.http.fetch(src, { as: 'bytes', timeoutMs: 15_000 } as any).catch(() => null) as any
        const b64 = r?.ok ? (r.bytes?.toBase64?.() ?? r.base64) : null
        if (b64) { const d = pngSize(b64); pics.push(<Image source={{ png: b64 }} {...fit(d.w, d.h, 100, 30)} alt={src} />) }
      } else {
        const png = await asPng($, src)
        if (png) { const d = await fileSize($, png); pics.push(<Image source={{ file: png, format: 'png' }} {...fit(d.w, d.h, 100, 30)} alt={src} />) }
      }
    }
    if (pics.length === 0) return row
    return (
      <Box flexDirection="column">
        {row}
        {pics}
      </Box>
    )
  })

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const row = await next(e)
    const pic = await picture($, e, e.props as any)
    if (!pic) return row
    const { Box } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {row}
        {pic}
      </Box>
    )
  })

  // Claude Code folds a run of reads into one count line; draw their pictures under it.
  // An unfolded group draws each call as a ToolUse row, which the hook above covers.
  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    const line = await next(e)
    const g = e.props as { calls: ReadonlyArray<any>; isExpanded: boolean }
    if (g.isExpanded) return line
    const pics = (await Promise.all(g.calls.map(call => picture($, e, call)))).filter(Boolean).slice(0, 4)
    if (!pics.length) return line
    const { Box } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {line}
        {pics}
      </Box>
    )
  })
}
