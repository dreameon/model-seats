import type { AgentInfo } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import type { PaneState } from '../types'

const PANE = {
  plugin: 'model-seats',
  component: 'Pane',
  requestId: 'model-seats',
  props: {
    title: 'Model seats',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const COMMAND =
  '"/p/skills/seat/scripts/seat-run.mjs" codex /repo gpt-6.1-terra high /s/codex-review.md read-only --agent "/agents/review prompts/reviewer.md"'

test('the pane displays any provider with its default model', async ($, on) => {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('tool.call', () => ({
    result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' },
  }))
  await $.tool.call({
    tool: 'Bash',
    command: 'node /p/skills/seat/scripts/seat-run.mjs example /repo default medium /s/brief.md',
    run_in_background: true,
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /example default/ }))?.text).toBe(
    '  example default · medium · write',
  )
  await ui.unmount()
})

for (const status of ['completed', 'failed'] as const) {
  test(`the seat log marks a background seat ${status}`, async ($, on) => {
    const clock = mock.clock(on)
    const log = `[seat] start provider=codex model=gpt-6.1-terra effort=high mode=read-only\n[seat] end status=${status} exit=${status === 'completed' ? 0 : 37}\n`
    let logPath = ''
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('command.register', (_, e) => ({ value: { command: e.name } }))
    on('ui.open', () => ({ value: { isPlaced: true } }))
    on('fs.stat', (_, e) => {
      logPath = e.path
      return { value: { kind: 'file', size: log.length, mtimeMs: 0, isLink: false } }
    })
    on('fs.read', () => ({ value: log }))
    on('tool.call', () => ({
      result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' },
    }))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: COMMAND, run_in_background: true })
    await clock.advance(1500)
    expect(logPath).toBe('/s/codex-review.seat.log')
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('0 running · 1 finished')
    expect((await ui.find({ type: 'Text', text: new RegExp(`^  ${status}$`) }))?.text).toBe(`  ${status}`)
    await ui.unmount()
  })
}

for (const scenario of ['finished', 'notification first', 'running'] as const) {
  test(`served model display: ${scenario}`, async ($, on) => {
    const clock = mock.clock(on)
    const progress = '[seat] start provider=codex model=subagent-auto effort=high mode=read-only\nWorking on the brief\n'
    const served = '[seat] served gpt-6.2-sol=5 gpt-6.3-astra=1 partial\n'
    const end = '[seat] end status=completed exit=0\n'
    let log = scenario === 'finished' ? progress + served + end
      : scenario === 'running' ? progress + served : progress
    let stored: PaneState | undefined
    let callId = ''
    on('state.set', { plugin: 'model-seats', key: 'seats' }, (_, e, next) => {
      stored = e.value.value
      return next(e)
    })
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('command.register', (_, e) => ({ value: { command: e.name } }))
    on('ui.open', () => ({ value: { isPlaced: true } }))
    on('prompt.submit', (_, e) => ({ text: e.text }))
    on('fs.stat', () => ({ value: { kind: 'file', size: log.length, mtimeMs: 0, isLink: false } }))
    on('fs.read', () => ({ value: log }))
    on('tool.call', (_, e) => {
      callId = e.tool_use_id
      return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }
    })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: COMMAND.replace('gpt-6.1-terra', 'subagent-auto'), run_in_background: true })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    if (scenario === 'notification first') {
      await $.prompt.submit({
        text: `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${callId}</tool-use-id>\n<status>killed</status>\n</task-notification>`,
        wait: false,
        origin: { kind: 'task-notification' },
      })
      const endedAt = stored?.rows[0]?.endedAt
      expect(endedAt).toBeDefined()
      expect((await ui.find({ type: 'Text', text: /^  stopped$/ }))?.text).toBe('  stopped')
      log = progress + served + end
      await clock.advance(1500)
      expect((await ui.find({ type: 'Text', text: /^  stopped ·/ }))?.text).toBe('  stopped · gpt-6.2-sol ×5, gpt-6.3-astra ×1 (partial)')
      expect(stored?.rows[0]?.endedAt).toBe(endedAt)
    } else {
      await clock.advance(1500)
      if (scenario === 'running') {
        expect((await ui.find({ type: 'Text', text: /^  Working on the brief$/ }))?.text).toBe('  Working on the brief')
        expect(await ui.find({ type: 'Text', text: /gpt-6\.2-sol/ })).toBeUndefined()
      } else {
        expect((await ui.find({ type: 'Text', text: /^  completed ·/ }))?.text).toBe('  completed · gpt-6.2-sol ×5, gpt-6.3-astra ×1 (partial)')
      }
    }
    await ui.unmount()
  })
}

test('a served line that names a model twice is not shown', async ($, on) => {
  const clock = mock.clock(on)
  const log = '[seat] start provider=codex model=subagent-auto effort=high mode=read-only\n[seat] served gpt-6.2-sol=1 gpt-6.2-sol=2\n[seat] end status=completed exit=0\n'
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('fs.stat', () => ({ value: { kind: 'file', size: log.length, mtimeMs: 0, isLink: false } }))
  on('fs.read', () => ({ value: log }))
  on('tool.call', () => ({
    result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' },
  }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: COMMAND.replace('gpt-6.1-terra', 'subagent-auto'), run_in_background: true })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^  completed/ }))?.text).toBe('  completed')
  await ui.unmount()
})

test('an agent named read-only appears as a writing seat', async ($, on) => {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('tool.call', () => ({
    result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' },
  }))

  await $.tool.call({
    tool: 'Bash',
    command: '"/p/skills/seat/scripts/seat-run.mjs" codex /repo gpt-6.1-terra high /s/brief.md --agent read-only',
    run_in_background: true,
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /gpt-6.1-terra/ }))?.text).toBe(
    '  codex/gpt-6.1-terra · high · write · read-only',
  )
  await ui.unmount()
})

test('a seat-run.mjs call becomes a seat, and its notification ends it', async ($, on) => {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  let callId = ''
  on('tool.call', (_, e) => {
    callId = e.tool_use_id
    return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }
  })

  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await $.tool.call({
    tool: 'Bash',
    command: COMMAND,
    description: 'Model: review PR 56',
    run_in_background: true,
  })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /review PR 56/ }))?.text).toContain('review PR 56')
    expect((await ui.find({ type: 'Text', text: /gpt-6.1-terra/ }))?.text).toBe(
      '  codex/gpt-6.1-terra · high · read-only · reviewer',
    )
    expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('1 running · 0 finished')
    await ui.unmount()
  }

  await $.prompt.submit({
    text: `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${callId}</tool-use-id>\n<status>killed</status>\n</task-notification>`,
    wait: false,
    origin: { kind: 'task-notification' },
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('0 running · 1 finished')
  expect((await ui.find({ type: 'Text', text: /^  stopped$/ }))?.text).toBe('  stopped')
  await ui.unmount()
})

const SEAT_ARGS = 'codex /repo gpt-6.2-sol high /s/brief.md read-only --agent /a/how.md'

for (const [command, label] of [
  [`cat > /s/brief.md <<EOF\nMO's brief\nEOF\nnode /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}`, 'an unquoted heredoc'],
  [`cat > /s/brief.md <<'EOF'\nMO's brief\nEOF\nnode /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}`, 'a single-quoted heredoc'],
  [`cat > /s/brief.md <<"EOF"\nMO's brief\nEOF\nnode /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}`, 'a double-quoted heredoc'],
  [`cat > /s/brief.md <<-EOF\n\tMO's brief\n\tEOF\nnode /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}`, 'a tab-stripping heredoc'],
  [`cat > /s/brief.md <<FIRST <<'SECOND'\nFirst brief\nFIRST\nMO's brief\nSECOND\nnode /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}`, 'two heredocs on one line'],
  [`cat <<<EOF\nnode /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}`, 'a here-string'],
  [`# <<EOF\nnode /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}`, 'a heredoc operator in a comment'],
  [`cat > /s/brief.md <<'EOF'; node /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}\nMO's brief\nEOF`, 'the seat on the heredoc operator line'],
  [`echo $((1<<2))\nnode /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}`, 'an arithmetic shift without spaces'],
  [`echo $(( x << 2 ))\nnode /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}`, 'an arithmetic shift with spaces'],
  [`((x<<=2))\nnode /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}`, 'an arithmetic shift assignment'],
  [`S=/p/skills/seat/scripts/seat-run.mjs; node $S ${SEAT_ARGS}`, '$S'],
  [`S=/p/skills/seat/scripts/seat-run.mjs; node "\${S}" ${SEAT_ARGS}`, '"${S}"'],
  [`chmod +x /p/skills/seat/scripts/seat-run.mjs && node /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}`, 'a repeated script path'],
  [`node /p/skills/seat/scripts/seat-run.mjs ${SEAT_ARGS}; cat /p/skills/seat/scripts/seat-run.mjs`, 'a later mention of the script'],
] as const) {
  test(`the pane displays and tails a seat-run.mjs call with ${label}`, async ($, on) => {
    const clock = mock.clock(on)
    const log = '[seat] Working on the brief\n'
    let logPath = ''
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('command.register', (_, e) => ({ value: { command: e.name } }))
    on('ui.open', () => ({ value: { isPlaced: true } }))
    on('fs.stat', () => ({ value: { kind: 'file', size: log.length, mtimeMs: 0, isLink: false } }))
    on('fs.read', (_, e) => {
      logPath = e.path
      return { value: log }
    })
    on('tool.call', () => ({
      result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' },
    }))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await $.tool.call({
      tool: 'Bash',
      command,
      run_in_background: true,
    })
    await clock.advance(1500)

    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /^  \S+ · / }))?.text).toBe(
      '  codex/gpt-6.2-sol · high · read-only · how',
    )
    expect(logPath).toBe('/s/brief.seat.log')
    expect((await ui.find({ type: 'Text', text: /^  Working on the brief$/ }))?.text).toBe('  Working on the brief')
    await ui.unmount()
  })
}

test('a provider word before the colon is stripped from the seat task', async ($, on) => {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('tool.call', () => ({
    result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' },
  }))
  const command = '"/p/skills/seat/scripts/seat-run.mjs" codex /repo gpt-6.1-terra high /s/brief.md'

  await $.tool.call({ tool: 'Bash', command, description: 'Codex: review', run_in_background: true })
  await $.tool.call({ tool: 'Bash', command, description: 'Gemini: trace', run_in_background: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const review = (await ui.find({ type: 'Text', text: /review/ }))?.text ?? ''
  const trace = (await ui.find({ type: 'Text', text: /trace/ }))?.text ?? ''
  expect(review).toContain('review')
  expect(review).not.toContain('Codex:')
  expect(trace).toContain('trace')
  expect(trace).not.toContain('Gemini:')
  await ui.unmount()
})

const AGENT: AgentInfo = {
  id: 'a1',
  description: 'Review Agent rows',
  type: 'Explore',
  kind: 'local_agent',
  status: 'running',
  taskStatus: 'running',
  label: 'Checking lifecycle handling',
  startTime: 0,
  cwd: '/repo',
  model: 'sonnet',
  effort: 'high',
  tokenCount: 0,
  tokenSamples: [],
  hasRow: true,
}

test('a new running Agent opens the pane once across ticks', async ($, on) => {
  const clock = mock.clock(on)
  let opens = 0
  let agents: AgentInfo[] = []
  on('agent.list', () => ({ value: agents }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', (_, e) => {
    expect(e.id).toBe('model-seats')
    expect(e.title).toBe('Model seats')
    opens++
    return { value: { isPlaced: true } }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(1500)
  expect(opens).toBe(0)
  agents = [{ ...AGENT }, { ...AGENT, id: 'a2' }]
  await clock.advance(1500)
  expect(opens).toBe(1)
  await clock.advance(3000)
  expect(opens).toBe(1)
  agents = agents.map(agent => ({ ...agent, label: 'Updated progress' }))
  await clock.advance(1500)
  expect(opens).toBe(1)
})

test('a finished Agent first seen by polling does not open the pane', async ($, on) => {
  const clock = mock.clock(on)
  let opens = 0
  on('agent.list', () => ({ value: [{ ...AGENT, taskStatus: 'completed' }] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => {
    opens++
    return { value: { isPlaced: true } }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(1500)
  expect(opens).toBe(0)
  await clock.advance(3000)
  expect(opens).toBe(0)
})

test('polling keeps a running seat and removes the oldest finished Agent rows', async ($, on) => {
  const clock = mock.clock(on)
  const agents = Array.from({ length: 25 }, (_, i) => ({
    ...AGENT,
    id: `a${i}`,
    description: `Finished Agent ${i}`,
    taskStatus: 'completed' as const,
  }))
  on('agent.list', () => ({ value: agents }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: COMMAND, description: 'Live runner', run_in_background: true })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', viewport: { columns: 80, rows: 100 } })
  expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('1 running · 19 finished')
  expect(await ui.find({ type: 'Text', text: /Live runner/ })).toBeDefined()
  for (let i = 0; i < 25; i++) {
    const row = await ui.find({ type: 'Text', text: new RegExp(`Finished Agent ${i}\\b`) })
    if (i < 6) expect(row).toBeUndefined()
    else expect(row).toBeDefined()
  }
  const rows: string[][] = []
  for (let tick = 0; tick < 2; tick++) {
    await clock.advance(1500)
    const visible = await ui.findAll({ type: 'Text', text: /^✓ Finished Agent \d+ / })
    expect(visible).toHaveLength(19)
    rows.push(visible.map(row => row.text))
    expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('1 running · 19 finished')
    expect(await ui.find({ type: 'Text', text: /Live runner/ })).toBeDefined()
  }
  expect(rows[1]).toEqual(rows[0])
  await $.tool.call({ tool: 'Bash', command: COMMAND, description: 'New runner', run_in_background: true })
  expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('2 running · 18 finished')
  expect(await ui.find({ type: 'Text', text: /Live runner/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /New runner/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Finished Agent 6\b/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Finished Agent 7\b/ })).toBeDefined()
  await clock.advance(1500)
  expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('2 running · 18 finished')
  expect(await ui.find({ type: 'Text', text: /Finished Agent 6\b/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Finished Agent 7\b/ })).toBeDefined()
  await ui.unmount()
})

test('starting seats and polling retain more than twenty running rows', async ($, on) => {
  const clock = mock.clock(on)
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 21; i++) {
    await $.tool.call({ tool: 'Bash', command: COMMAND, description: `Live runner ${i}`, run_in_background: true })
  }
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', viewport: { columns: 80, rows: 100 } })
  for (let tick = 0; tick < 2; tick++) {
    expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('21 running · 0 finished')
    for (let i = 0; i < 21; i++) {
      expect(await ui.find({ type: 'Text', text: new RegExp(`Live runner ${i}\\b`) })).toBeDefined()
    }
    if (tick === 0) await clock.advance(1500)
  }
  await ui.unmount()
})

for (const taskStatus of ['pending', 'running', 'paused', 'completed', 'failed', 'killed'] as const) {
  test(`the pane polls Agent progress and transitions to ${taskStatus}`, async ($, on) => {
    const clock = mock.clock(on)
    let agent = { ...AGENT }
    on('agent.list', () => ({ value: [agent] }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('command.register', (_, e) => ({ value: { command: e.name } }))
    on('ui.open', () => ({ value: { isPlaced: true } }))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1500)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /claude\/sonnet/ }))?.text).toBe(
      '  claude/sonnet · high · Explore',
    )
    expect((await ui.find({ type: 'Text', text: /Review Agent rows/ }))?.text).toContain('Review Agent rows')
    expect((await ui.find({ type: 'Text', text: /^  Checking lifecycle handling$/ }))?.text).toBe(
      '  Checking lifecycle handling',
    )
    agent = { ...agent, taskStatus, label: 'Latest Agent summary' }
    await clock.advance(1500)
    const running = ['pending', 'running', 'paused'].includes(taskStatus)
    expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe(
      running ? '1 running · 0 finished' : '0 running · 1 finished',
    )
    const status = taskStatus === 'killed' ? 'stopped' : taskStatus
    expect((await ui.find({ type: 'Text', text: new RegExp(`^  ${running ? 'Latest Agent summary' : status}$`) }))?.text).toBe(
      `  ${running ? 'Latest Agent summary' : status}`,
    )
    if (taskStatus === 'killed') expect(await ui.find({ type: 'Text', text: '■' })).toBeDefined()
    await ui.unmount()
  })
}

test('an Agent missing from the next poll is ended with an end time', async ($, on) => {
  const clock = mock.clock(on)
  let agents: AgentInfo[] = [{ ...AGENT }]
  let stored: PaneState | undefined
  on('state.set', { plugin: 'model-seats', key: 'seats' }, (_, e, next) => {
    stored = e.value.value
    return next(e)
  })
  on('agent.list', () => ({ value: agents }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('1 running · 0 finished')
  agents = []
  await clock.advance(1500)
  expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('0 running · 1 finished')
  expect((await ui.find({ type: 'Text', text: /^  ended$/ }))?.text).toBe('  ended')
  const endedAt = stored?.rows.find(seat => seat.id === 'agent:a1')?.endedAt
  expect(endedAt).toBeDefined()
  await clock.advance(1500)
  expect(stored?.rows.find(seat => seat.id === 'agent:a1')?.endedAt).toBe(endedAt)
  await ui.unmount()
})

for (const effort of [undefined, 0] as const) {
  test(`an Agent without a model displays effort ${effort}`, async ($, on) => {
    const clock = mock.clock(on)
    on('agent.list', () => ({ value: [{ ...AGENT, model: undefined, effort }] }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('command.register', (_, e) => ({ value: { command: e.name } }))
    on('ui.open', () => ({ value: { isPlaced: true } }))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1500)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /  claude/ }))?.text).toBe(
      effort === undefined ? '  claude · Explore' : '  claude · 0 · Explore',
    )
    await ui.unmount()
  })
}

test('clear removes finished Agent and runner rows without restoring cleared Agents', async ($, on) => {
  const clock = mock.clock(on)
  on('agent.list', () => ({ value: [{ ...AGENT, taskStatus: 'completed' }, { ...AGENT, id: 'a2', description: 'Live Agent' }] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: COMMAND, description: 'Completed runner' })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('1 running · 2 finished')
  await $.command.run({
    command: 'model-seats',
    args: 'clear',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 80 },
  })
  await clock.advance(1500)
  expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('1 running · 0 finished')
  expect(await ui.find({ type: 'Text', text: /Review Agent rows|Completed runner/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Live Agent/ })).toBeDefined()
  await ui.unmount()
})

test('a throwing Agent list leaves runner log polling working', async ($, on) => {
  const clock = mock.clock(on)
  let unavailable = false
  on('agent.list', () => {
    if (unavailable) throw new Error('Agent list unavailable')
    return { value: [{ ...AGENT }] }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }))
  const log = '[seat] end status=completed exit=0\n'
  on('fs.stat', () => ({ value: { kind: 'file', size: log.length, mtimeMs: 0, isLink: false } }))
  on('fs.read', () => ({ value: log }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(1500)
  unavailable = true
  await $.tool.call({ tool: 'Bash', command: COMMAND, run_in_background: true })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('1 running · 1 finished')
  expect((await ui.find({ type: 'Text', text: /^  Checking lifecycle handling$/ }))?.text).toBe(
    '  Checking lifecycle handling',
  )
  expect((await ui.find({ type: 'Text', text: /^  completed$/ }))?.text).toBe('  completed')
  await ui.unmount()
})

test('clear overlapping an Agent completion keeps the row dismissed', async ($, on) => {
  const clock = mock.clock(on)
  let agent = { ...AGENT }
  let pauseClear = false
  let release!: () => void
  let reached!: () => void
  const paused = new Promise<void>(resolve => { reached = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  on('agent.list', () => ({ value: [agent, { ...AGENT, id: 'finished', taskStatus: 'completed' }] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('state.set', { plugin: 'model-seats' }, async (_, e, next) => {
    if (pauseClear && e.key !== 'now') {
      pauseClear = false
      reached()
      await gate
    }
    return next(e)
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  pauseClear = true
  const clearing = $.command.run({
    command: 'model-seats', args: 'clear', origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 80 },
  })
  await paused
  try {
    agent = { ...agent, taskStatus: 'completed' }
    await clock.advance(1500)
  } finally {
    release()
  }
  await clearing
  for (let tick = 0; tick < 3; tick++) {
    expect(await ui.find({ type: 'Text', text: /Review Agent rows/ })).toBeUndefined()
    if (tick < 2) await clock.advance(1500)
  }
  await ui.unmount()
})

test('a cleared or trimmed Agent returns when the same id resumes', async ($, on) => {
  const clock = mock.clock(on)
  let agent = { ...AGENT, taskStatus: 'completed' as AgentInfo['taskStatus'] }
  let trimmed: AgentInfo[] = []
  on('agent.list', () => ({ value: [agent, ...trimmed] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  for (const taskStatus of ['running', 'pending', 'paused'] as const) {
    agent = { ...agent, taskStatus: 'completed' }
    await clock.advance(1500)
    await $.command.run({
      command: 'model-seats', args: 'clear', origin: { kind: 'composer' },
      presentation: { isFullscreen: true, columns: 80 },
    })
    expect(await ui.find({ type: 'Text', text: /Review Agent rows/ })).toBeUndefined()
    await clock.advance(1500)
    expect(await ui.find({ type: 'Text', text: /Review Agent rows/ })).toBeUndefined()
    agent = { ...agent, taskStatus }
    await clock.advance(1500)
    expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('1 running · 0 finished')
    expect((await ui.find({ type: 'Text', text: /Review Agent rows/ }))?.text).toContain('●')
  }
  agent = { ...agent, taskStatus: 'completed' }
  trimmed = Array.from({ length: 20 }, (_, i) => ({
    ...AGENT, id: `trimmed-${i}`, description: `Other Agent ${i}`, taskStatus: 'completed',
  }))
  await clock.advance(1500)
  expect(await ui.find({ type: 'Text', text: /Review Agent rows/ })).toBeUndefined()
  await clock.advance(1500)
  expect(await ui.find({ type: 'Text', text: /Review Agent rows/ })).toBeUndefined()
  agent = { ...agent, taskStatus: 'running' }
  await clock.advance(1500)
  expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('1 running · 19 finished')
  expect((await ui.find({ type: 'Text', text: /Review Agent rows/ }))?.text).toContain('●')
  await ui.unmount()
})

test('Agent elapsed time uses startTime and clears endedAt on resume', async ($, on) => {
  const clock = mock.clock(on)
  let stored: PaneState | undefined
  on('state.set', { plugin: 'model-seats', key: 'seats' }, (_, e, next) => {
    stored = e.value.value
    return next(e)
  })
  let agent = { ...AGENT, startTime: Date.now() - 120000 }
  on('agent.list', () => ({ value: [agent] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Review Agent rows/ }))?.text).toContain('2m')
  const row = () => stored?.rows.find(seat => seat.id === 'agent:a1')
  agent = { ...agent, taskStatus: 'completed' }
  await clock.advance(1500)
  const completedAt = row()?.endedAt
  expect(completedAt).toBeDefined()
  await clock.advance(1500)
  expect(row()?.endedAt).toBe(completedAt)
  agent = { ...agent, taskStatus: 'running' }
  await clock.advance(1500)
  expect(row()?.endedAt).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('1 running · 0 finished')
  await ui.unmount()
})

test('unchanged idle ticks do not redraw the pane or write its state', async ($, on) => {
  const clock = mock.clock(on)
  let agents: AgentInfo[] = []
  let renders = 0
  let writes = 0
  on('agent.list', () => ({ value: agents }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('state.get', { plugin: 'model-seats', key: 'now' }, (_, e, next) => {
    renders++
    return next(e)
  })
  on('state.set', { plugin: 'model-seats' }, (_, e, next) => {
    writes++
    return next(e)
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.drawn()
  const beforeEmpty = { renders, writes }
  await clock.advance(1500)
  await ui.drawn()
  expect({ renders, writes }).toEqual(beforeEmpty)
  agents = [{ ...AGENT, taskStatus: 'completed' }]
  await clock.advance(1500)
  expect((await ui.find({ type: 'Text', text: /running ·/ }))?.text).toBe('0 running · 1 finished')
  const beforeFinished = { renders, writes }
  agents = [{ ...AGENT, taskStatus: 'completed', tokenCount: 123, label: 'Finished progress changed' }]
  await clock.advance(3000)
  await ui.drawn()
  expect({ renders, writes }).toEqual(beforeFinished)
  agents = [{ ...AGENT }]
  await clock.advance(1500)
  const beforeRunning = renders
  await clock.advance(1500)
  await ui.drawn()
  expect(renders).toBeGreaterThan(beforeRunning)
  await ui.unmount()
})
