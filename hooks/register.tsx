import { atom, read, update } from 'claude-code'
import type { ElementTable, RenderChildren, EngineInterface, Register, SessionMessage, ToolUseSummary } from 'claude-code'

import type { AgentNode, AgentNodes } from '../types'

const PANE = 'agent-tree'
const TITLE = 'Agent tree'
const MAIN = 'main'
const PAGE = 120

const nodes = atom({ plugin: 'agent-tree', key: 'nodes' } as const, {} as AgentNodes, {
  shape: 'nodes-1',
})
const selected = atom({ plugin: 'agent-tree', key: 'selected' } as const, null as string | null)
const collapsed = atom({ plugin: 'agent-tree', key: 'collapsed' } as const, [] as string[])
const limit = atom({ plugin: 'agent-tree', key: 'limit' } as const, PAGE)
const tick = atom({ plugin: 'agent-tree', key: 'tick' } as const, 0)

type $ = EngineInterface

// ---------- gathering the tree ----------

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Writes the nodes only when something changed, so drawings redraw only then. */
async function commit($: $, fn: (prev: AgentNodes) => AgentNodes): Promise<void> {
  let changed = false
  await update($, nodes, prev => {
    const next = fn(prev)
    changed = JSON.stringify(next) !== JSON.stringify(prev)
    return changed ? next : prev
  })
  if (changed) await update($, tick, n => n + 1)
}

/** Live facts: what `$.agent.list()` knows about running and recent agents. */
async function mergeLive($: $): Promise<void> {
  const list = await $.agent.list()
  if (list.length === 0) return
  await commit($, prev => {
    const out: AgentNodes = { ...prev }
    let order = Object.keys(out).length
    for (const a of list) {
      const old = out[a.id]
      out[a.id] = {
        id: a.id,
        parentId: a.parentId ?? old?.parentId ?? null,
        description: a.description || old?.description || a.name || a.type,
        type: a.type,
        status: a.status,
        order: old?.order ?? order++,
        startTime: a.startTime,
        durationMs: old?.durationMs,
        model: a.model ?? old?.model,
        tokens: a.tokenCount || old?.tokens,
        isError: old?.isError,
      }
    }
    return out
  })
}

/**
 * Walks the transcripts, main first, following every Agent tool use that
 * names the agent it spawned: this finds agents the live list has dropped.
 */
async function discover($: $): Promise<void> {
  const live = new Set((await $.agent.list()).map(a => a.id))
  const found: AgentNode[] = []
  const seen = new Set<string>()
  const queue: (string | undefined)[] = [undefined]
  while (queue.length > 0 && seen.size < 500) {
    const owner = queue.shift()
    const rows = await $.session.messages(owner === undefined ? {} : { agentId: owner })
    if ('deny' in rows) continue
    for (const row of rows) {
      for (const use of row.toolUses) {
        if (!use.agentId || seen.has(use.agentId)) continue
        seen.add(use.agentId)
        queue.push(use.agentId)
        found.push({
          id: use.agentId,
          parentId: owner ?? null,
          description: str(use.input.description) ?? use.tool,
          type: str(use.input.subagent_type) ?? 'general-purpose',
          status: live.has(use.agentId)
            ? 'running'
            : use.isError
              ? 'failed'
              : use.text === undefined
                ? 'running'
                : 'completed',
          order: 0,
          durationMs: use.durationMs,
          model: str(use.input.model),
          isError: use.isError,
        })
      }
    }
  }
  await commit($, prev => {
    const out: AgentNodes = { ...prev }
    let order = Object.keys(out).length
    for (const n of found) {
      const old = out[n.id]
      out[n.id] = old
        ? {
            ...old,
            parentId: old.parentId ?? n.parentId,
            durationMs: n.durationMs ?? old.durationMs,
            isError: n.isError ?? old.isError,
            // A live entry knows its status; a dropped one goes by its result.
            status: live.has(n.id) ? old.status : n.status,
          }
        : { ...n, order: order++ }
    }
    return out
  })
  await mergeLive($)
}

// ---------- drawing helpers ----------

const GLYPH: Record<string, string> = {
  running: '●',
  pending: '○',
  waiting: '◌',
  idle: '◌',
  completed: '✓',
  failed: '✗',
  killed: '■',
}

function statusColor(status: string): string | undefined {
  if (status === 'running') return 'warning'
  if (status === 'completed') return 'success'
  if (status === 'failed' || status === 'killed') return 'error'
  return undefined
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

function tokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k tok` : `${n} tok`
}

function meta(n: AgentNode, now: number): string {
  const parts = [n.type]
  const ms =
    n.durationMs ??
    (n.startTime && (n.status === 'running' || n.status === 'pending') ? now - n.startTime : undefined)
  if (ms) parts.push(duration(ms))
  if (n.tokens) parts.push(tokens(n.tokens))
  return parts.join(' · ')
}

function childrenOf(all: AgentNodes): Map<string, AgentNode[]> {
  const kids = new Map<string, AgentNode[]>()
  for (const n of Object.values(all)) {
    const parent = n.parentId && all[n.parentId] ? n.parentId : MAIN
    const list = kids.get(parent) ?? []
    list.push(n)
    kids.set(parent, list)
  }
  for (const list of kids.values())
    list.sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0) || a.order - b.order)
  return kids
}

function ancestry(all: AgentNodes, id: string): AgentNode[] {
  const chain: AgentNode[] = []
  let at: AgentNode | undefined = all[id]
  while (at && chain.length < 64) {
    chain.unshift(at)
    at = at.parentId ? all[at.parentId] : undefined
  }
  return chain
}

function summarize(use: ToolUseSummary): string {
  const i = use.input
  const pick =
    str(i.description) ??
    str(i.command) ??
    str(i.file_path) ??
    str(i.path) ??
    str(i.pattern) ??
    str(i.url) ??
    str(i.query) ??
    str(i.skill) ??
    str(i.prompt)
  return clip((pick ?? JSON.stringify(i)).replace(/\s+/g, ' '), 160)
}

// ---------- the module ----------

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'agent-tree',
      description: 'Show the subagent tree of this session, with each agent’s transcript',
    })
    const out = await next(e)
    // Live status every two seconds; the transcript walk once a turn.
    $.clock.every(2000, () => void mergeLive($))
    $.clock.after(500, () => void discover($))
    return out
  })

  on('command.run', { command: 'agent-tree' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    void discover($)
    return { text: 'Agent tree pane opened.' }
  })

  // A spawn shows up at once, with its parent.
  on('agent.spawn', async ($, e, next) => {
    const out = await next(e)
    void mergeLive($)
    return out
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const out = await next(e)
    if (e.agentId === undefined) void discover($)
    else void mergeLive($)
    return out
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Markdown } = $.ui.resolve(e)
    const all = await read($, nodes)
    const pick = await read($, selected)
    await read($, tick)
    const now = Date.now()
    const list = Object.values(all)
    const running = list.filter(n => n.status === 'running' || n.status === 'pending').length

    if (e.props.placement === 'widget') {
      return (
        <Box flexDirection="column">
          <Text bold>Agents</Text>
          <Text dimColor>
            {running} running · {list.length} total
          </Text>
        </Box>
      )
    }

    const select = (id: string | null) => async () => {
      await update($, limit, () => PAGE)
      await update($, selected, () => id)
    }

    // ----- transcript view -----
    if (pick !== null) {
      const isMain = pick === MAIN
      const node = all[pick]
      const max = await read($, limit)
      const rows = await $.session.messages(isMain ? { last: max } : { agentId: pick, last: max })
      const chain = isMain ? [] : ancestry(all, pick)

      const showInChat = async () => {
        const r = await $.ui.view(isMain ? {} : { agentId: pick })
        if (r.deny) $.ui.toast(`Can’t show it in the chat view: ${r.deny}`)
      }

      return (
        <Box flexDirection="column" gap={1}>
          <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
            <Button key="back" plain onPress={select(null)}>
              ← Tree
            </Button>
            <Text dimColor>│</Text>
            <Button key="crumb-main" plain onPress={select(MAIN)}>
              Main
            </Button>
            {chain.flatMap(n => [
              <Text dimColor>›</Text>,
              <Button key={`crumb-${n.id}`} plain onPress={select(n.id)}>
                {clip(n.description, 30)}
              </Button>,
            ])}
          </Box>

          <Box flexDirection="column">
            <Text bold>{isMain ? 'Main conversation' : (node?.description ?? pick)}</Text>
            {node && (
              <Text dimColor>
                <Text color={statusColor(node.status)}>
                  {GLYPH[node.status] ?? '?'} {node.status}
                </Text>{' '}
                · {meta(node, now)}
                {node.model ? ` · ${node.model}` : ''}
              </Text>
            )}
            <Box flexDirection="row" columnGap={2}>
              <Button key="show-in-chat" onPress={showInChat}>
                Show in chat view
              </Button>
            </Box>
          </Box>

          {'deny' in rows ? (
            <Text dimColor>This transcript can’t be read: {rows.deny}</Text>
          ) : (
            <Box flexDirection="column" gap={1}>
              {rows.length >= max && (
                <Button key="earlier" plain onPress={() => update($, limit, n => n + PAGE)}>
                  Show {PAGE} earlier messages
                </Button>
              )}
              {rows.length === 0 && <Text dimColor>No messages yet.</Text>}
              {transcript(rows, all, select, { Box, Text, Button, Markdown }, isMain)}
            </Box>
          )}
        </Box>
      )
    }

    // ----- tree view -----
    const shut = new Set(await read($, collapsed))
    const kids = childrenOf(all)
    const viewing = e.props.view.agentId
    const toggle = (id: string) => () =>
      update($, collapsed, prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))

    const lines: RenderChildren[] = []
    const walk = (parent: string, depth: number) => {
      for (const n of kids.get(parent) ?? []) {
        const has = (kids.get(n.id)?.length ?? 0) > 0
        const isShut = shut.has(n.id)
        lines.push(
          <Box key={`row-${n.id}`} flexDirection="row" paddingLeft={depth * 2} columnGap={1}>
            {has ? (
              <Button key={`fold-${n.id}`} plain onPress={toggle(n.id)}>
                {isShut ? '▸' : '▾'}
              </Button>
            ) : (
              <Text dimColor> </Text>
            )}
            <Button key={`open-${n.id}`} plain onPress={select(n.id)}>
              <Text color={statusColor(n.status)}>{GLYPH[n.status] ?? '?'}</Text>{' '}
              <Text bold={viewing === n.id}>{clip(n.description, 60)}</Text>{' '}
              <Text dimColor>
                {meta(n, now)}
                {isShut ? ` · ${countBelow(kids, n.id)} hidden` : ''}
              </Text>
            </Button>
          </Box>,
        )
        if (has && !isShut) walk(n.id, depth + 1)
      }
    }
    walk(MAIN, 1)

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor>
            {running} running · {list.length} agent{list.length === 1 ? '' : 's'}
          </Text>
          <Button key="refresh" plain onPress={() => discover($)}>
            ↻ Refresh
          </Button>
        </Box>
        <Box flexDirection="column">
          <Box key="row-main" flexDirection="row" columnGap={1}>
            <Text dimColor>◆</Text>
            <Button key="open-main" plain onPress={select(MAIN)}>
              <Text bold={viewing === undefined}>Main conversation</Text>
            </Button>
          </Box>
          {lines}
        </Box>
        {list.length === 0 && <Text dimColor>No subagents in this session yet.</Text>}
      </Box>
    )
  })
}

function countBelow(kids: Map<string, AgentNode[]>, id: string): number {
  let n = 0
  for (const k of kids.get(id) ?? []) n += 1 + countBelow(kids, k.id)
  return n
}

type Els = Pick<ElementTable, 'Box' | 'Text' | 'Button' | 'Markdown'>

function transcript(
  rows: SessionMessage[],
  all: AgentNodes,
  select: (id: string | null) => () => Promise<void>,
  { Box, Text, Button, Markdown }: Els,
  isMain: boolean,
): RenderChildren[] {
  const out: RenderChildren[] = []
  rows.forEach((row, i) => {
    const text = row.text.trim()
    if (row.role === 'user') {
      if (!text) return // tool results: shown under their calls
      const label = i === 0 && !isMain ? 'Prompt' : 'User'
      out.push(
        <Box key={`m-${i}`} flexDirection="column" borderStyle="round" borderDimColor paddingX={1}>
          <Text bold color="suggestion">
            {label}
          </Text>
          <Markdown key={`md-${i}`} text={clip(text, 6000)} />
        </Box>,
      )
      return
    }
    out.push(
      <Box key={`m-${i}`} flexDirection="column">
        {text && <Markdown key={`md-${i}`} text={clip(text, 8000)} />}
        {row.toolUses.map((use, j) => (
          <Box key={`t-${i}-${j}`} flexDirection="column" paddingLeft={2}>
            <Text>
              <Text bold color={use.isError ? 'error' : undefined}>
                {use.isError ? '✗ ' : '⏺ '}
                {use.tool}
              </Text>{' '}
              <Text dimColor>{summarize(use)}</Text>
            </Text>
            {use.agentId ? (
              <Button key={`child-${use.agentId}`} plain onPress={select(use.agentId)}>
                <Text color="suggestion">
                  ↳ Open transcript: {all[use.agentId]?.description ?? str(use.input.description) ?? use.agentId}
                </Text>
              </Button>
            ) : use.text === undefined ? (
              <Text dimColor>  … running</Text>
            ) : (
              <Text dimColor maxLines={6}>
                {'  '}
                {clip(use.text.trim(), 1500)}
              </Text>
            )}
          </Box>
        ))}
      </Box>,
    )
  })
  return out
}
