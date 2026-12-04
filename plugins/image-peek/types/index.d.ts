export type Peek = { path: string; png: string; at: number } | null

declare module 'claude-code' {
  interface PluginState {
    'image-peek': { current: Shaped<Peek> }
  }
}
