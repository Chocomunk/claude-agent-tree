export type AgentNode = {
  id: string
  /** The agent that spawned it; null for the main conversation. */
  parentId: string | null
  description: string
  type: string
  status: string
  /** Order of first sighting, for agents with no start time. */
  order: number
  startTime?: number
  durationMs?: number
  model?: string
  tokens?: number
  isError?: boolean
}

export type AgentNodes = Record<string, AgentNode>

declare module 'claude-code' {
  interface PluginState {
    'agent-tree': {
      nodes: Shaped<AgentNodes>
      selected: string | null
      collapsed: string[]
      limit: number
      tick: number
    }
  }
}
