export type SeatStatus = 'running' | 'completed' | 'failed' | 'interrupted' | 'stopped' | 'ended'

export type Served = { models: Array<{ model: string; count: number }>; partial: boolean }

export type SeatCommon = {
  id: string
  task: string
  model?: string
  effort?: string
  startedAt: number
  endedAt?: number
  status: SeatStatus
  last: string
}

export type RunnerSeat = SeatCommon & {
  kind: 'seat'
  provider: string
  model: string
  effort: string
  isReadOnly: boolean
  agent?: string
  log: string
  served?: Served
}

export type AgentSeat = SeatCommon & {
  kind: 'agent'
  agentId: string
  subagentType: string
}

export type Seat = RunnerSeat | AgentSeat

export type PaneState = { rows: Seat[]; dismissed: string[] }

declare module 'claude-code' {
  interface PluginState {
    'model-seats': { seats: Shaped<PaneState>; now: number }
  }
}
