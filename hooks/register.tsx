import { atom, read, update } from 'claude-code'
import type { AgentInfo, Register, StateDollar } from 'claude-code'

import type { AgentSeat, PaneState, RunnerSeat, Seat, SeatStatus, Served } from '../types'

const PANE = 'model-seats'
const TITLE = 'Model seats'
const KEEP = 20
const TAIL_BYTES = 4096
const SERVED_GRACE_MS = 4500

const seats = atom({ plugin: 'model-seats', key: 'seats' } as const, { rows: [], dismissed: [] }, {
  shape: 'seats-5',
})
const now = atom({ plugin: 'model-seats', key: 'now' } as const, 0)

async function updatePane($: StateDollar, change: (state: PaneState) => PaneState): Promise<PaneState> {
  const state = await read($, seats)
  if (change(state) === state) return state

  return update($, seats, change)
}

function trimSeats(previous: PaneState, next: PaneState, keep = KEEP): PaneState {
  let excess = next.rows.length - keep
  const dismissed = new Set(next.dismissed)
  const rows = next.rows.filter(seat => {
    if (seat.status === 'running' || excess <= 0) return true
    excess--
    if (seat.kind === 'agent') dismissed.add(seat.agentId)

    return false
  })
  const ids = [...dismissed]
  if (rows.length === previous.rows.length && rows.every((seat, i) => seat === previous.rows[i])
    && ids.length === previous.dismissed.length && ids.every((id, i) => id === previous.dismissed[i])) {
    return previous
  }

  return { rows, dismissed: ids }
}

function withoutHeredocs(command: string): string {
  if (!command.includes('<<')) return command
  const tokens = /\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|(?<![^\s;&|()])#[^\n]*|\$?\(\((?:[^()]|\([^()]*\))*\)\)|<<<|<<(-?)[ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s;&|()<>"'\\]+))(?=$|[\s;&|()<>])|\n/g
  const pending: { delimiter: string; stripTabs: boolean }[] = []
  let kept = ''
  let start = 0
  for (let token = tokens.exec(command); token !== null; token = tokens.exec(command)) {
    const delimiter = token[2] ?? token[3] ?? token[4]
    if (delimiter !== undefined) pending.push({ delimiter, stripTabs: token[1] === '-' })
    if (token[0] !== '\n' || pending.length === 0) continue

    kept += command.slice(start, tokens.lastIndex)
    for (const { delimiter, stripTabs } of pending) {
      while (tokens.lastIndex < command.length) {
        const end = command.indexOf('\n', tokens.lastIndex)
        const line = command.slice(tokens.lastIndex, end < 0 ? command.length : end)
        tokens.lastIndex = end < 0 ? command.length : end + 1
        if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) break
      }
    }
    pending.length = 0
    start = tokens.lastIndex
  }

  return kept + command.slice(start)
}

function words(command: string): string[] {
  const out: string[] = []
  let word = ''
  let quote: '"' | "'" | undefined
  let isWord = false
  for (const ch of command) {
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      else word += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      isWord = true
    } else if (/\s/.test(ch) || ch === ';' || ch === '&' || ch === '|') {
      if (isWord) out.push(word)
      word = ''
      isWord = false
    } else {
      word += ch
      isWord = true
    }
  }
  if (isWord) out.push(word)

  return out
}

function logPath(prompt: string): string {
  const slash = prompt.lastIndexOf('/')
  const dot = prompt.lastIndexOf('.')

  return (dot > slash ? prompt.slice(0, dot) : prompt) + '.seat.log'
}

export function parseSeat(command: string): Omit<RunnerSeat, 'id' | 'task' | 'startedAt' | 'status' | 'last'> | undefined {
  const argv = words(withoutHeredocs(command))
  const scripts = new Map<string, string>()
  let at = -1
  for (const [i, word] of argv.entries()) {
    const name = /^([a-zA-Z_]\w*)=/.exec(word)?.[1]
    if (name !== undefined) {
      const value = word.slice(name.length + 1)
      if (value.endsWith('seat-run.mjs')) scripts.set(name, value)
      else scripts.delete(name)
      continue
    }
    const reference = /^\$(?:\{(\w+)\}|(\w+))$/.exec(word)
    const variable = reference?.[1] ?? reference?.[2]
    const script = variable === undefined ? word : scripts.get(variable)
    if (script?.endsWith('seat-run.mjs') && argv[i + 5] !== undefined) at = i
  }
  if (at < 0) return undefined
  const [provider, , model, effort, prompt, ...rest] = argv.slice(at + 1)
  if (provider === undefined || model === undefined || effort === undefined || prompt === undefined) return undefined
  let isReadOnly = false
  let agent: string | undefined
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--agent') agent = rest[++i]?.split('/').pop()?.replace(/\.md$/, '')
    else if (rest[i] === 'read-only') isReadOnly = true
  }

  return {
    kind: 'seat',
    provider,
    model,
    effort,
    isReadOnly,
    agent,
    log: logPath(prompt),
  }
}

const SEAT_END = /^\[seat\] end status=(completed|failed) exit=\d+$/gm
const SEAT_START = /^\[seat\] start /m
const SEAT_SERVED = /^\[seat\] served(?: |$)/

function readServed(text: string): Served | undefined {
  const line = text.split(SEAT_START).pop()?.split('\n').reverse().find(one => SEAT_SERVED.test(one))
  if (line === undefined) return undefined
  const entries = line.slice('[seat] served '.length).split(' ')
  const partial = entries[entries.length - 1] === 'partial'
  if (partial) entries.pop()
  const models: Served['models'] = []
  const names = new Set<string>()
  for (const entry of entries) {
    const match = /^([A-Za-z0-9][A-Za-z0-9._:-]{0,79})=([1-9]\d*)$/.exec(entry)
    const model = match?.[1]
    const count = Number(match?.[2])
    if (model === undefined || !Number.isSafeInteger(count) || names.has(model)) return undefined
    names.add(model)
    models.push({ model, count })
  }

  return models.length ? { models, partial } : undefined
}

function lastLine(text: string): string {
  const lines = text.split('\n').filter(line => line.trim() !== '' && !SEAT_SERVED.test(line))
  const line = lines[lines.length - 1] ?? ''

  return line.replace(/^\[seat\] /, '')
}

function notified(text: string): { id: string; status: string } | undefined {
  if (!text.includes('<task-notification>')) return undefined
  const id = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(text)?.[1]
  const status = /<status>([^<]+)<\/status>/.exec(text)?.[1]

  return id && status ? { id, status } : undefined
}

function ended(status: string): SeatStatus {
  if (status === 'completed' || status === 'failed' || status === 'interrupted') return status

  return status === 'killed' ? 'stopped' : 'failed'
}

function endSeat(note: { id: string; status: string }): (state: PaneState) => PaneState {
  return state => trimSeats(state, {
    ...state,
    rows: state.rows.map(seat =>
      seat.kind === 'seat' && seat.id === note.id && seat.status === 'running'
        ? { ...seat, status: ended(note.status), endedAt: Date.now() }
        : seat,
    ),
  })
}

function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))

  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

const GLYPH: Record<SeatStatus, string> = {
  running: '●',
  completed: '✓',
  failed: '✗',
  interrupted: '■',
  stopped: '■',
  ended: '○',
}

const COLOR: Record<SeatStatus, string> = {
  running: 'warning',
  completed: 'success',
  failed: 'error',
  interrupted: 'error',
  stopped: 'inactive',
  ended: 'inactive',
}

function clip(text: string, width: number): string {
  return text.length > width ? text.slice(0, Math.max(1, width - 1)) + '…' : text
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'model-seats',
      description: 'Show model seats in a pane; "clear" drops finished ones',
    })
    $.clock.every(1500, async () => {
      const { rows: list } = await read($, seats)
      let agents: AgentInfo[] | undefined
      try {
        agents = await $.agent.list()
      } catch {
      }
      const tick = Date.now()
      const changes = new Map<string, { last: string; end?: { status: SeatStatus; endedAt: number }; served?: Served }>()
      for (const seat of list) {
        if (seat.kind !== 'seat' || (seat.status !== 'running' && (seat.served !== undefined
          || seat.endedAt === undefined || tick - seat.endedAt >= SERVED_GRACE_MS))) continue
        try {
          const { size } = await $.fs.stat(seat.log)
          const offset = Math.max(0, size - TAIL_BYTES)
          const text = await $.fs.read(seat.log, { offset, length: TAIL_BYTES })
          const last = lastLine(text)
          const status = [...text.matchAll(SEAT_END)].pop()?.[1] as SeatStatus | undefined
          const end = status === undefined ? undefined : { status, endedAt: Date.now() }
          changes.set(seat.id, { last, end, served: readServed(text) })
        } catch {
        }
      }
      let open = false
      const state = await updatePane($, all => {
        const dismissed = new Set(all.dismissed)
        const agentIds = agents && new Set(agents.map(agent => agent.id))
        const merged = all.rows.map(seat => {
          if (seat.kind === 'agent' && seat.status === 'running' && agentIds && !agentIds.has(seat.agentId)) {
            return { ...seat, status: 'ended' as const, endedAt: Date.now() }
          }

          const change = seat.kind === 'seat' ? changes.get(seat.id) : undefined
          if (seat.kind !== 'seat' || change === undefined) return seat
          if (seat.status !== 'running') {
            return !seat.served && change.served ? { ...seat, served: change.served } : seat
          }
          if (change.end) {
            return { ...seat, last: change.last, ...change.end,
              ...(change.served ? { served: change.served } : {}) }
          }

          return change.last === seat.last ? seat : { ...seat, last: change.last }
        })
        for (const agent of agents ?? []) {
          const status: SeatStatus = agent.taskStatus === 'killed' ? 'stopped'
            : agent.taskStatus === 'completed' || agent.taskStatus === 'failed' ? agent.taskStatus : 'running'
          if (status === 'running') dismissed.delete(agent.id)
          else if (dismissed.has(agent.id)) continue
          const id = `agent:${agent.id}`
          const index = merged.findIndex(seat => seat.id === id)
          const previous = merged[index]
          const seat: AgentSeat = {
            kind: 'agent',
            id,
            agentId: agent.id,
            subagentType: agent.type,
            task: agent.description,
            last: agent.label,
            model: agent.model,
            effort: agent.effort === undefined ? undefined : String(agent.effort),
            status,
            startedAt: agent.startTime ?? previous?.startedAt ?? Date.now(),
            endedAt: status === 'running' ? undefined : previous?.endedAt ?? Date.now(),
          }
          if (previous?.kind === 'agent' && previous.subagentType === seat.subagentType
            && previous.task === seat.task && previous.model === seat.model && previous.effort === seat.effort
            && previous.status === seat.status && previous.startedAt === seat.startedAt
            && previous.endedAt === seat.endedAt && (status !== 'running' || previous.last === seat.last)) continue
          if (index < 0 && status === 'running') open = true
          if (index < 0) merged.push(seat)
          else merged[index] = seat
        }

        return trimSeats(all, { rows: merged, dismissed: [...dismissed] })
      })
      if (open) void $.ui.open({ id: PANE, title: TITLE })
      if (state.rows.some(seat => seat.status === 'running')) await update($, now, () => Date.now())
    })

    return next(e)
  })

  on('command.run', { command: 'model-seats' }, async ($, e) => {
    if (e.args.trim() === 'clear') {
      await updatePane($, state => trimSeats(state, state, 0))

      return { text: 'Cleared finished model seats.' }
    }
    await $.ui.open({ id: PANE, title: TITLE })

    return { text: 'Model seats pane opened.' }
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const parsed = parseSeat(e.command)
    if (parsed === undefined) return next(e)
    const id = e.tool_use_id
    const seat: Seat = {
      ...parsed,
      id,
      task: (e.description ?? 'Model seat').replace(/^[A-Za-z][\w-]*:\s*/, ''),
      startedAt: Date.now(),
      status: 'running',
      last: 'starting…',
    }
    await updatePane($, state => trimSeats(state, {
      ...state,
      rows: [...state.rows.filter(one => one.id !== id), seat],
    }))
    await update($, now, () => Date.now())
    void $.ui.open({ id: PANE, title: TITLE })

    const ran = await next(e)
    const isBackground = Boolean((ran.result as { backgroundTaskId?: string } | null | undefined)?.backgroundTaskId)
    if (ran.deny !== undefined || ran.isError === true || !isBackground) {
      const status: SeatStatus = ran.deny !== undefined || ran.isError === true ? 'failed' : 'completed'
      await updatePane($, endSeat({ id, status }))
    }

    return ran
  }).catch(($, e, next) => next(e))

  on('session.append', async ($, e, next) => {
    const stored = await next(e)
    const text = e.message.content
      .map(block => (block.type === 'text' ? block.text : ''))
      .join('\n')
    const note = notified(text)
    if (note !== undefined) await updatePane($, endSeat(note))

    return stored
  }).catch(($, e, next) => next(e))

  // A plugin above can pass session.append on past this mod, so notices are read here too.
  on('prompt.submit', async ($, e, next) => {
    const note = notified(e.text)
    if (note !== undefined) await updatePane($, endSeat(note))

    return next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const { rows: list } = await read($, seats)
    const at = (await read($, now)) || Date.now()
    const width = Math.max(10, e.props.bodyColumns)
    const room = Math.max(1, Math.floor(((e.viewport?.rows ?? 24) - 2) / 3))
    const running = list.filter(seat => seat.status === 'running').length

    return (
      <Box flexDirection="column">
        <Text dimColor>
          {running} running · {list.length - running} finished
        </Text>
        {list.length === 0 && <Text dimColor>No model seats yet.</Text>}
        {list
          .slice(-room)
          .reverse()
          .map(seat => {
            const isLive = seat.status === 'running'
            const took = elapsed((seat.endedAt ?? at) - seat.startedAt)
            const model = seat.kind === 'agent'
              ? (seat.model ? `claude/${seat.model}` : 'claude')
              : seat.model === 'default' ? `${seat.provider} default` : `${seat.provider}/${seat.model}`
            const tags = (seat.kind === 'agent'
              ? [model, seat.effort, seat.subagentType]
              : [model, seat.effort, seat.isReadOnly ? 'read-only' : 'write', seat.agent])
              .filter(Boolean)
              .join(' · ')
            const served = !isLive && seat.kind === 'seat' ? seat.served : undefined
            const status = served
              ? `${seat.status} · ${served.models.map(({ model, count }) => `${model} ×${count}`).join(', ')}${served.partial ? ' (partial)' : ''}`
              : seat.status

            return (
              <Box flexDirection="column" marginTop={1}>
                <Text>
                  <Text color={COLOR[seat.status]}>{GLYPH[seat.status]}</Text>{' '}
                  <Text bold={isLive} dimColor={!isLive}>
                    {clip(seat.task, width - took.length - 3)}
                  </Text>{' '}
                  <Text dimColor>{took}</Text>
                </Text>
                <Text dimColor>{clip(`  ${tags}`, width)}</Text>
                <Text dimColor>{clip(`  ${isLive ? seat.last : status}`, width)}</Text>
              </Box>
            )
          })}
      </Box>
    )
  })
}
