export type KeptLane = { role: string; cwd: string; off?: true } | null

declare module 'claude-code' {
  interface PluginState {
    fyi: { lane: KeptLane }
  }
}
