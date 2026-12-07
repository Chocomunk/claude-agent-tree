import type { SessionMessage } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'agent-tree',
  component: 'Pane',
  requestId: 'agent-tree',
  props: {
    title: 'Agent tree',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

// Main spawns "Survey repo" (a1), which spawns "Read docs" (a2).
const TRANSCRIPTS: Record<string, SessionMessage[]> = {
  main: [
    { role: 'user', text: 'Look around', toolUses: [] },
    {
      role: 'assistant',
      text: 'Spawning a helper.',
      toolUses: [
        {
          tool_use_id: 't1',
          tool: 'Agent',
          input: { description: 'Survey repo', subagent_type: 'Explore', prompt: 'go' },
          text: 'done',
          agentId: 'a1',
          durationMs: 4000,
        },
      ],
    },
  ],
  a1: [
    { role: 'user', text: 'Survey the repository please', toolUses: [] },
    {
      role: 'assistant',
      text: 'Delegating docs.',
      toolUses: [
        {
          tool_use_id: 't2',
          tool: 'Agent',
          input: { description: 'Read docs', prompt: 'read' },
          text: 'ok',
          agentId: 'a2',
        },
        { tool_use_id: 't3', tool: 'Bash', input: { command: 'ls -la' }, text: 'README.md' },
      ],
    },
  ],
  a2: [{ role: 'user', text: 'Read the docs folder', toolUses: [] }],
}

test('the tree nests agents and opens each transcript', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'agent-tree' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: [] }))
  on('session.messages', (_, e) => ({
    value: TRANSCRIPTS[(e as { agentId?: string }).agentId ?? 'main'] ?? [],
  }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  // session.start schedules the transcript walk half a second in.
  await clock.advance(1000)

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /Survey repo/ }))?.text).toContain('Survey repo')
    expect((await ui.find({ type: 'Text', text: /Read docs/ }))?.text).toContain('Read docs')
    expect((await ui.find({ type: 'Text', text: /2 agents/ }))?.text).toContain('2 agents')

    // Open the nested agent's transcript.
    await ui.press({ key: 'open-a1' })
    expect(await ui.find({ type: 'Text', text: /ls -la/ })).toBeTruthy()
    await ui.press({ key: 'child-a2' })
    expect(await ui.find({ type: 'Markdown', text: /Read the docs folder/ })).toBeTruthy()
    // Breadcrumb back up to the parent, then the tree.
    await ui.press({ key: 'crumb-a1' })
    expect(await ui.find({ type: 'Text', text: /ls -la/ })).toBeTruthy()
    await ui.press({ key: 'back' })
    expect(await ui.find({ type: 'Text', text: /Main conversation/ })).toBeTruthy()

    // Folding hides the child.
    await ui.press({ key: 'fold-a1' })
    expect(await ui.find({ type: 'Text', text: /Read docs/ })).toBeFalsy()
    await ui.press({ key: 'fold-a1' })
    await ui.unmount()
  }
})
