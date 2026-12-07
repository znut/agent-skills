export type KeptLane = { role: string; cwd: string } | null

declare module 'claude-code' {
  interface PluginState {
    fyi: { lane: KeptLane }
  }
}
