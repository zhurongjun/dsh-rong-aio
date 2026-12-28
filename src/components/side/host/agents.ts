import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type {} from '@deepseek-ai/dsh-agent-team'
import type {} from '@deepseek-ai/dsh-commands'
import {
  SessionLogOffset,
  type SessionEvent,
  type SessionId,
  type SessionStore,
} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-data'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import type { Permission } from '../shared/protocol.ts'

const TRAILING_UNCOMMITTED = new Set([
  'model/selection',
  'team/mode',
  'plan/mode',
  'command/run',
  'command/done',
  'agent/inbox/spliced',
])

function lastRequestHeaderSeq(events: readonly SessionEvent[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'request/header') return events[i].seq
  }
  return undefined
}

function forkBoundary(events: readonly SessionEvent[], lastHeaderSeq: number | undefined) {
  if (!events.length) return undefined
  let index = events.length - 1
  if (lastHeaderSeq !== undefined) {
    while (index > lastHeaderSeq && TRAILING_UNCOMMITTED.has(events[index].type)) index--
  }
  return events[index]?.seq
}

function teamEnabledAtHeader(
  events: readonly SessionEvent[],
  inheritedEventCount: number,
  lastHeaderSeq: number,
): boolean {
  let enabled: boolean | undefined
  for (const event of events) {
    if (event.seq < inheritedEventCount) continue
    if (event.seq > lastHeaderSeq) break
    if (event.type === 'team/mode') enabled = event.data.enabled
    else if (event.type === 'team/task') enabled ??= true
  }
  return enabled === true
}

export function sideAgents(ctx: Context, permissionOf: (id: string) => Permission | undefined) {
  const handles = new Map<SessionId, AgentHandle>()
  const releasing = new Map<SessionId, Promise<void>>()

  function configure(scoped: Context) {
    installModelSelection(scoped)
    scoped.inject(['commands'], (bound) => {
      bound.commands.register({
        name: 'permission',
        description: '查看侧聊权限',
        input: { hint: '权限' },
        handler: ({ rawInput, agent }) =>
          rawInput.trim()
            ? { kind: 'error', text: '请在这条侧聊的输入框中修改权限。' }
            : {
                kind: 'success',
                text: permissionOf(agent.id) === 'follow' ? '跟随主会话' : '只读',
              },
      })
    })
  }

  async function fork(parent: Agent, id: SessionId, cut: SessionObservation) {
    if (parent.session.header.createdAt !== cut.header.createdAt) {
      throw new Error('主会话已更换，请重新打开侧聊')
    }

    const limit = cut.persistedEventCount ?? SessionLogOffset(cut.cursor + 1)
    const events = await cut.data.readEvents(SessionLogOffset(0), limit)
    const lastHeaderSeq = lastRequestHeaderSeq(events)
    const boundary = forkBoundary(events, lastHeaderSeq)
    const teamEnabled =
      lastHeaderSeq !== undefined
        ? teamEnabledAtHeader(events, cut.inheritedEventCount, lastHeaderSeq)
        : ctx.get('agentTeams')
          ? false
          : undefined
    const fallback = parent.model.current() ?? ctx.agentDefaultModel.currentSelection()
    const presets = parent.ctx.get('agentPresets')
    const agentPreset = presets?.composedPreset(parent.ctx)

    const meta = {
      cwd: parent.session.header.cwd,
      origin: 'side' as const,
      agentPreset,
      ...(lastHeaderSeq !== undefined && { parentSession: parent.id }),
    }
    const data =
      boundary !== undefined
        ? await cut.data.fork(id, { at: boundary, meta })
        : await ctx.sessionData.create(
            id,
            { ...meta, isSeeded: true },
            { seed: [], inheritedEventCount: SessionLogOffset(0) },
          )

    const handle = await ctx.agents.createFromData(data, {
      agentOptions: fallback,
      setup(scoped, agent) {
        agent.inbox.clear()
        configure(scoped)
        presets?.composeFrom(scoped, parent.ctx)
        agent.model.select(agent.session.requestHeader()?.config ?? fallback)
        if (teamEnabled !== undefined) agent.session.append('team/mode', { enabled: teamEnabled })
      },
    })

    handles.set(id, handle)
    return handle.agent
  }

  async function open(id: SessionId) {
    const active = ctx.agents.get(id)
    if (active) return active

    let recordedPreset: string | undefined
    try {
      using cut = await ctx.sessionQuery.observeSession(id)
      recordedPreset = cut.projections?.values.agentPreset ?? cut.header.agentPreset ?? undefined
    } catch (error) {
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new Error('找不到侧聊日志', { cause: error })
      }
      throw error
    }

    const presets = ctx.get('agentPresets')
    if (recordedPreset && !presets) throw new Error('恢复侧聊需要原会话的 Agent 预设服务')
    const targetPreset =
      recordedPreset ?? (presets?.defaultId ? (await presets.resolve(undefined)).id : undefined)

    const handle = await ctx.agents.resume({
      resumeSessionId: id,
      agentOptions: ctx.agentDefaultModel.currentSelection(),
      setup: async (scoped) => {
        configure(scoped)
        if (targetPreset && presets) await presets.mount(scoped, targetPreset)
      },
    })

    handles.set(id, handle)
    return handle.agent
  }

  async function release(id: SessionId, flushTo?: SessionStore) {
    const pending = releasing.get(id)
    if (pending) return pending
    const handle = handles.get(id)
    if (!handle) {
      if (ctx.agents.get(id)) throw new Error('侧聊正被其他操作占用')
      return
    }
    const task = (async () => {
      try {
        if (flushTo) await flushTo.flush(handle.agent.session)
      } finally {
        try {
          await handle.dispose()
        } finally {
          if (handles.get(id) === handle) handles.delete(id)
        }
      }
    })()
    const tracked = task.finally(() => {
      if (releasing.get(id) === tracked) releasing.delete(id)
    })
    releasing.set(id, tracked)
    return tracked
  }

  return {
    fork,
    open,
    release,
    dispose: () => Promise.all([...handles.keys()].map((id) => release(id))),
  }
}
