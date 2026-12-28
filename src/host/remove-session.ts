import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-storage-domain'
import {
  WorkspaceSessionDeleteFailedError,
  WorkspaceSessionDeleteOriginError,
  WorkspaceSessionDeleteUnsupportedError,
  WorkspaceSessionReleaseTimeoutError,
  WorkspaceUnknownSessionError,
} from '@deepseek-ai/dsh-workspace'
import { errorMessage } from '../shared/error.ts'
import type {} from '../shared/session-events.ts'
import { applySpillCleanup, planSpillCleanup, type SpillScanCache } from './session-spill.ts'

interface Target {
  id: string
  createdAt: number
}

function collectDeletionTree(rootId: SessionId, headers: readonly SessionHeader[]): SessionId[] {
  const children = new Map<SessionId, SessionId[]>()
  for (const header of headers) {
    if (header.parentSession === undefined) continue
    if (header.origin !== 'subagent' && header.origin !== 'side') continue
    const siblings = children.get(header.parentSession)
    if (!siblings) children.set(header.parentSession, [header.id])
    else if (!siblings.includes(header.id)) siblings.push(header.id)
  }

  const collected: SessionId[] = [rootId]
  const seen = new Set<SessionId>(collected)
  for (let index = 0; index < collected.length; index++) {
    for (const child of children.get(collected[index]) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      collected.push(child)
    }
  }
  return collected
}

function flattenErrors(errors: readonly unknown[]): unknown[] {
  const flattened: unknown[] = []
  const seen = new Set<unknown>()
  const visit = (error: unknown) => {
    if (error instanceof AggregateError && error.errors.length && !seen.has(error)) {
      seen.add(error)
      for (const item of error.errors) visit(item)
      return
    }
    flattened.push(error)
  }
  for (const error of errors) visit(error)
  return flattened
}

export function summarizeCleanupError(failures: readonly unknown[]): AggregateError {
  const causes = flattenErrors(failures)
  const details = [...new Set(causes.map((error) => errorMessage(error)).filter(Boolean))]
  const suffix = details.length ? `：${details.join('；')}` : ''
  return new AggregateError(causes, `会话已永久删除，但部分后续清理失败${suffix}`)
}

async function finalizeDeletedSessions(
  ctx: Context,
  deletedIds: readonly SessionId[],
  spillPaths: readonly string[],
): Promise<unknown[]> {
  const failures: unknown[] = []
  const run = async (step: () => unknown) => {
    try {
      await step()
    } catch (error) {
      failures.push(error)
    }
  }

  const orderedIds = [...deletedIds].reverse()

  let cache: { delete(key: string): unknown } | undefined
  await run(() => {
    cache = ctx.storageDomain.get('session_projcache')?.table('sessions')
  })

  for (const deletedId of orderedIds) {
    await run(() => cache?.delete(deletedId))
  }

  await run(() => applySpillCleanup(spillPaths))

  for (const deletedId of orderedIds) {
    await run(() => ctx.parallel('rong-aio/session-removing', deletedId))
  }

  for (const deletedId of orderedIds) {
    await run(() => ctx.emit('api-session/removed', deletedId))
  }

  return failures
}

function mapDeleteError(error: unknown): Error {
  if (
    error instanceof SessionAlreadyOwnedError ||
    (error instanceof Error && error.name === 'SessionAlreadyOwnedError')
  ) {
    return new Error('会话的写入仍被 DSH 占用，请在释放后重试', { cause: error })
  }
  if (error instanceof WorkspaceSessionDeleteUnsupportedError) {
    return new Error('当前会话存储后端不支持永久删除', { cause: error })
  }
  if (error instanceof WorkspaceSessionReleaseTimeoutError) {
    return new Error('释放会话占用超时，请重试', { cause: error })
  }
  if (error instanceof WorkspaceUnknownSessionError) {
    return new Error('会话已变更或已移除，请刷新列表', { cause: error })
  }
  if (error instanceof WorkspaceSessionDeleteOriginError) {
    return new Error('子会话不支持单独删除，请删除所属主会话', { cause: error })
  }
  if (error instanceof WorkspaceSessionDeleteFailedError) {
    return new Error('永久删除会话未完全完成，请刷新列表后重试', { cause: error })
  }
  return error instanceof Error ? error : new Error(String(error))
}

export async function removeSession(
  ctx: Context,
  id: SessionId,
  target: Target,
  spillCache?: SpillScanCache,
): Promise<readonly SessionId[]> {
  const persistence = ctx.sessionPersistence
  if (!persistence.capabilities().delete) {
    throw new Error('当前会话存储后端不支持永久删除')
  }

  const stored = await persistence.stat(id)
  if (stored?.header.id !== target.id || stored.header.createdAt !== target.createdAt) {
    throw new Error('会话已变更或已移除，请刷新列表')
  }

  const headers = [
    ...(await persistence.list()).map((item) => item.header),
    ...(ctx.get('sessions')?.list() ?? []).map((session) => session.header),
  ]
  const plannedIds = collectDeletionTree(id, headers)

  for (const memberId of plannedIds) {
    const activity = await ctx.waterfall(
      'workspace/session-activity',
      { sessionId: memberId },
      async () => [],
    )
    if (activity.length) throw new Error('会话有正在进行的任务，请在任务结束后重试')
  }

  const spillPaths = await planSpillCleanup(ctx, plannedIds, spillCache)

  let deletedIds: readonly SessionId[]
  try {
    deletedIds = await ctx.workspaceRegistry.deleteSession(id)
  } catch (error) {
    if (error instanceof WorkspaceSessionDeleteFailedError) {
      const remaining = new Set(error.remainingSessionIds)
      const goneIds: SessionId[] = []
      for (const memberId of plannedIds) {
        if (remaining.has(memberId)) continue
        try {
          if (!ctx.get('sessions')?.get(memberId) && !(await persistence.stat(memberId))) {
            goneIds.push(memberId)
          }
        } catch {
          // Best-effort probe; keep primary WorkspaceSessionDeleteFailedError.
        }
      }
      if (goneIds.length) {
        const secondaryFailures = await finalizeDeletedSessions(ctx, goneIds, [])
        if (secondaryFailures.length) {
          ctx.logger.warn(summarizeCleanupError(secondaryFailures).message)
        }
      }
    }
    throw mapDeleteError(error)
  }

  const cleanupFailures = await finalizeDeletedSessions(ctx, deletedIds, spillPaths)
  if (cleanupFailures.length) {
    throw summarizeCleanupError(cleanupFailures)
  }

  return deletedIds
}
