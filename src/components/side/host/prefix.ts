import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  isAgentLoopRequest,
  type GenerateOptions,
  type RequestMessage,
  type ToolSchema,
  type ToolHistory,
} from '@deepseek-ai/dsh-llm'
import {
  deriveEventMessage,
  isReplacementSurfaceEvent,
  isSurfaceEvent,
  type SessionEvent,
  type Session,
  type SessionStore,
} from '@deepseek-ai/dsh-session'
import { canonicalHeader, foldSurface } from '@deepseek-ai/dsh-session-store'
import * as z from 'zod'
import { readObservedEvents } from '../../../host/dsh-adapter.ts'
import { effectiveSystemBlocks } from '../../../host/system-messages.ts'
import { isSideSession } from '../shared/protocol.ts'

export const prefixSchema = z.object({
  count: z.number().int().nonnegative(),
  messages: z.string(),
  tools: z.string(),
  system: z.string().optional(),
  offset: z.number().int().nonnegative(),
  generation: z.number().int().nonnegative(),
})
type Prefix = z.infer<typeof prefixSchema>

const digests = new WeakMap<RequestMessage, Buffer>()

function messageDigest(message: RequestMessage) {
  let digest = digests.get(message)
  if (!digest) {
    const value = message.role === 'system' ? [message.role, message.content] : message
    digest = createHash('sha256').update(JSON.stringify(value)).digest()
    if (Object.isFrozen(message)) digests.set(message, digest)
  }
  return digest
}

function messageHash(messages: readonly RequestMessage[], count: number) {
  const hash = createHash('sha256')
  for (let i = 0; i < count; i++) hash.update(messageDigest(messages[i]))
  return hash.digest('hex')
}

function toolHash(tools: readonly ToolSchema[] = [], history?: ToolHistory) {
  return createHash('sha256')
    .update(JSON.stringify([tools, history]))
    .digest('hex')
}

function systemHash(messages: readonly RequestMessage[]) {
  return createHash('sha256')
    .update(JSON.stringify(effectiveSystemBlocks(messages)))
    .digest('hex')
}

function matches(prefix: Prefix, messages: readonly RequestMessage[], tools: string) {
  return (
    prefix.tools === tools &&
    prefix.count <= messages.length &&
    prefix.messages === messageHash(messages, prefix.count) &&
    (prefix.system ?? systemHash(messages.slice(0, prefix.count))) === systemHash(messages)
  )
}

function checkpoint(session: Session, messages: readonly RequestMessage[], tools: string): Prefix {
  return {
    count: messages.length,
    messages: messageHash(messages, messages.length),
    tools,
    system: systemHash(messages),
    offset: session.seq,
    generation: session.surface.contentGeneration,
  }
}

export function forkPrefix(session: Session) {
  const header = session.requestHeader()
  if (header) {
    return checkpoint(
      session,
      session.deriveMessages(),
      toolHash(header.tools, session.toolHistory()),
    )
  }
}

function surfaceMessages(series: readonly SessionEvent[], sessions: SessionStore) {
  const surface = foldSurface(series, sessions.messageProjections)
  const messages = surface.nodes.flatMap(
    (seq) => deriveEventMessage(series[seq], surface.projectedMessages) ?? [],
  )
  return { surface, messages }
}

function hasLegacySystem(series: readonly SessionEvent[], nodes: readonly number[]) {
  return nodes.some((seq) => {
    const event = series[seq]
    return event?.type === 'system/message' && !Array.isArray(event.data.message.source.sections)
  })
}

function isSystemRebuildEvent(
  event: SessionEvent,
): event is Extract<SessionEvent, { type: 'system/message' }> {
  return (
    event.type === 'system/message' &&
    isReplacementSurfaceEvent(event) &&
    Array.isArray(event.data.message.source.sections)
  )
}

function isCompactionEdit(event: SessionEvent, events: readonly SessionEvent[]) {
  if (String(event.type) === 'image/offload') return true
  if (!isReplacementSurfaceEvent(event)) return false
  if (event.type === 'user/message') return String(event.data.source.kind) === 'compact-checkpoint'
  return event.type === 'tool/result' && String(events[event.seq - 1]?.type) === 'compaction/prune'
}

/**
 * DSH 0.3 performs a one-time reset rebuild when upgrading a pre-sectioned system message
 * (`source.sections === undefined`), which also coincides with upgraded tool schemas.
 * Accept that single native transition only while all non-system history stays intact.
 */
function matchesLegacyRebuild(
  events: readonly SessionEvent[],
  sessions: SessionStore,
  prefix: Prefix,
  options: GenerateOptions,
) {
  if (prefix.offset > events.length) return false
  const before = events.slice(0, prefix.offset)
  const { surface: beforeSurface, messages: beforeMessages } = surfaceMessages(before, sessions)
  if (!hasLegacySystem(before, beforeSurface.nodes)) return false
  if (
    prefix.count > beforeMessages.length ||
    messageHash(beforeMessages, prefix.count) !== prefix.messages
  ) {
    return false
  }

  let rebuildIndex = -1
  for (let index = prefix.offset; index < events.length; index++) {
    const event = events[index]
    if (
      event.type === 'system/message' &&
      isReplacementSurfaceEvent(event) &&
      event.data.message.source.reset === true &&
      Array.isArray(event.data.message.source.sections)
    ) {
      rebuildIndex = index
      break
    }
  }
  if (rebuildIndex === -1) return false

  const series = events.slice(0, rebuildIndex + 1)
  const { surface: afterSurface, messages: afterMessages } = surfaceMessages(series, sessions)
  if (hasLegacySystem(series, afterSurface.nodes)) return false

  let compacted = false
  for (let index = prefix.offset; index < rebuildIndex; index++) {
    if (isCompactionEdit(events[index], events)) {
      compacted = true
      break
    }
  }
  if (!compacted) {
    const beforeNonSystem = beforeMessages.slice(0, prefix.count).filter((m) => m.role !== 'system')
    const afterNonSystem = afterMessages
      .filter((m) => m.role !== 'system')
      .slice(0, beforeNonSystem.length)
    if (
      beforeNonSystem.length !== afterNonSystem.length ||
      messageHash(beforeNonSystem, beforeNonSystem.length) !==
        messageHash(afterNonSystem, afterNonSystem.length)
    ) {
      return false
    }
  }

  return (
    afterMessages.length <= options.messages.length &&
    messageHash(afterMessages, afterMessages.length) ===
      messageHash(options.messages, afterMessages.length) &&
    systemHash(afterMessages) === systemHash(options.messages)
  )
}

async function matchesNativeTransition(
  ctx: Context,
  sessions: SessionStore,
  session: Session,
  prefix: Prefix,
  options: GenerateOptions,
) {
  if (session.surface.contentGeneration === prefix.generation) return false

  using cut = await ctx.sessionQuery.observeSession(session.id, { projectionMode: 'none' })
  const events = await readObservedEvents(cut)
  if (matchesLegacyRebuild(events, sessions, prefix, options)) return true

  for (let index = events.length - 1; index >= prefix.offset; index--) {
    if (!isCompactionEdit(events[index], events)) continue

    let seriesEnd = index
    for (let next = index + 1; next < events.length; next++) {
      const candidate = events[next]
      if (isSystemRebuildEvent(candidate)) {
        seriesEnd = next
        if (candidate.data.message.source.reset === true) break
      } else if (isSurfaceEvent(candidate)) {
        break
      }
    }

    const series = events.slice(0, seriesEnd + 1)
    const { messages } = surfaceMessages(series, sessions)
    let tools: readonly ToolSchema[] | undefined
    for (let i = series.length - 1; i >= 0; i--) {
      const candidate = series[i]
      if (candidate.type === 'request/header') {
        tools = canonicalHeader(candidate.data.header).tools
        break
      }
    }
    const expectedSystem =
      prefix.system ??
      systemHash(
        surfaceMessages(events.slice(0, Math.min(prefix.offset, events.length)), sessions).messages,
      )
    return (
      messages.length <= options.messages.length &&
      messageHash(messages, messages.length) === messageHash(options.messages, messages.length) &&
      toolHash(tools) === toolHash(options.tools) &&
      expectedSystem === systemHash(options.messages)
    )
  }
  return false
}

export function protectPrefix(
  ctx: Context,
  sessions: SessionStore,
  read: (id: string) => Prefix | undefined,
  save: (id: string, prefix: Prefix) => Promise<unknown>,
) {
  const steps = new WeakMap<Session, Prefix>()

  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const result = await next()
    const session = agent.session
    if (result.kind === 'reject' || !isSideSession(agent.id) || !session.header.isSeeded) {
      return result
    }

    const previous = read(agent.id)
    if (!previous) return result

    const messages = session.deriveMessages()
    const tools = toolHash(session.requestHeader()?.tools, session.toolHistory())
    steps.set(
      session,
      matches(previous, messages, tools) ? checkpoint(session, messages, tools) : previous,
    )
    return result
  })

  ctx.on('llm/stream', (options, next) => {
    const id = options.sessionId
    if (!id || !isSideSession(id) || !isAgentLoopRequest(options)) return next()

    const session = ctx.agents.get(id)?.session
    if (!session?.header.isSeeded) return next()

    return (async function* () {
      const prefix = steps.get(session) ?? read(id)
      const tools = toolHash(options.tools, options.toolHistory)
      if (
        prefix &&
        !matches(prefix, options.messages, tools) &&
        !(await matchesNativeTransition(ctx, sessions, session, prefix, options))
      ) {
        throw new Error(
          '侧聊请求的历史前缀或工具定义已改变。请恢复原来的提示词和工具配置，或从当前主会话新建侧聊。',
        )
      }

      const accepted = checkpoint(session, options.messages, tools)
      await save(id, accepted)
      steps.set(session, accepted)
      yield* next()
    })()
  })
}
