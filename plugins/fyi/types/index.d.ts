export type KeptLane = { role: string; cwd: string; off?: true } | null
export type ReplyTarget = { thread?: number; quote?: string }
export type Replies = { next: number; targets: Record<string, ReplyTarget & { number: string; cwd: string }> }

declare module 'claude-code' {
  interface PluginState {
    fyi: { lane: KeptLane; replies: Replies | null }
  }
  interface McpToolInputs {
    mcp__fyi__fyi_reply: { ref: string; text: string }
  }
}
