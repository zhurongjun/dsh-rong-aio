import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-team'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import { readObservedEvents } from '../../../host/dsh-adapter.ts'
import type {} from '../../../shared/session-events.ts'

const TURN_EVENTS = new Set(['turn/start', 'user/message', 'assistant/message', 'request/header'])

function isUntouchedBlankRootEvents(
  header: SessionHeader,
  inheritedEventCount: number,
  events: readonly SessionEvent[],
): boolean {
  if (header.origin === 'subagent' || header.origin === 'side') return false
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (TURN_EVENTS.has(event.type)) return false
    if (i >= inheritedEventCount && (event.type === 'team/mode' || event.type === 'team/task')) {
      return false
    }
  }
  return true
}

function isClaimedSession(scope: Context, id: string): boolean {
  return (
    id.startsWith('rong-side-') || Boolean(scope.bail('rong-aio/session-claim', id as SessionId))
  )
}

export function installDefaultTeam(ctx: Context): (sessionId: string) => Promise<void> {
  let ensureSessionTeam: ((sessionId: string) => Promise<void>) | undefined

  ctx.inject(['agentTeams', 'agents'], (scope) => {
    const shouldEnableDefaultTeam = async (agent: Agent): Promise<boolean> => {
      if (isClaimedSession(scope, agent.id)) return false
      const boundary = scope.agents.turnBoundaryOf(agent.session)
      if (boundary.lastTurn > 0 || boundary.openTurnStartSeq !== null) return false
      const events = await agent.session.readEvents()
      return isUntouchedBlankRootEvents(
        agent.session.header,
        Number(agent.session.inheritedEventCount),
        events,
      )
    }

    for (const agent of scope.agents.list()) {
      void shouldEnableDefaultTeam(agent)
        .then((enable) => (enable ? scope.agentTeams.setEnabled(agent, true) : undefined))
        .catch(() => {})
    }

    scope.on('agent/created', async ({ agent, signal }) => {
      if (await shouldEnableDefaultTeam(agent)) {
        await scope.agentTeams.setEnabled(agent, true, signal)
      }
      return undefined
    })

    scope.inject(['sessionQuery', 'sessionController'], (coldScope) => {
      const pending = new Map<string, Promise<void>>()
      const settledNonBlank = new Set<string>()

      coldScope.on('rong-aio/session-removing', (id) => {
        settledNonBlank.delete(id)
      })

      ensureSessionTeam = (sessionId: string) => {
        if (
          settledNonBlank.has(sessionId) ||
          isClaimedSession(coldScope, sessionId) ||
          coldScope.agents.get(sessionId as SessionId)
        ) {
          return Promise.resolve()
        }
        const inflight = pending.get(sessionId)
        if (inflight) return inflight

        const task = (async () => {
          try {
            let blank = false
            {
              using cut = await coldScope.sessionQuery.observeSession(sessionId as SessionId, {
                projectionMode: 'none',
              })
              const events = await readObservedEvents(cut)
              blank =
                Boolean(cut.header.cwd) &&
                isUntouchedBlankRootEvents(cut.header, Number(cut.inheritedEventCount), events)
            }
            if (blank) {
              await coldScope.sessionController.resolveAgent(sessionId as SessionId)
            } else {
              settledNonBlank.add(sessionId)
            }
          } catch {}
        })().finally(() => {
          if (pending.get(sessionId) === task) pending.delete(sessionId)
        })
        pending.set(sessionId, task)
        return task
      }

      coldScope.effect(() => () => {
        ensureSessionTeam = undefined
        settledNonBlank.clear()
      })
    })
  })

  return (sessionId: string) => ensureSessionTeam?.(sessionId) ?? Promise.resolve()
}
