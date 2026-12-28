import { lstat, readdir, readFile, realpath, rm, rmdir } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import { findActiveEntry } from './dsh-adapter.ts'

interface LocalSpills {
  sessionDir(root: string, id: string): string
  discoverDefaultRoots(warn: (message: string) => void): Promise<string[]>
  privateRoot(): string
}

export interface SpillScanCache {
  texts: Map<SessionId, string>
  excludingIds?: ReadonlySet<string>
}

export function createSpillScanCache(excludingIds?: ReadonlySet<string>): SpillScanCache {
  return { texts: new Map(), excludingIds }
}

async function readSessionCorpusText(ctx: Context, id: SessionId): Promise<string> {
  if (!ctx.get('sessions')?.get(id)) {
    const stored = await ctx.sessionPersistence.stat(id)
    if (stored?.location?.kind === 'jsonl' && !stored.location.path.endsWith('.zstd')) {
      return readFile(stored.location.path, 'utf8')
    }
  }
  const other = await ctx.sessionQuery.readSession(id)
  return JSON.stringify(other.events)
}

async function collectSpillCandidates(
  ctx: Context,
  sessionIds: readonly SessionId[],
  backend: LocalSpills,
  activeRoot: string,
): Promise<Map<string, string>> {
  const roots = await backend.discoverDefaultRoots((message) => ctx.logger.warn(message))
  const candidates = new Map<string, string>()

  for (const id of sessionIds) {
    let ownEvents: string | undefined

    for (const root of new Set([activeRoot, ...roots])) {
      const dir = backend.sessionDir(root, id)
      if (relative(root, dirname(dir)) !== '') throw new Error('无法确认会话工具输出目录')

      const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!info || !info.isDirectory() || info.isSymbolicLink()) continue

      const directory = await realpath(dir)
      if (relative(await realpath(root), dirname(directory)) !== '') {
        throw new Error('工具输出目录指向其他位置')
      }

      for (const file of await readdir(directory, { withFileTypes: true })) {
        if (!file.isFile() || !/^[0-9a-f]{12}-/.test(file.name)) continue
        if (root !== activeRoot) {
          ownEvents ??= await readSessionCorpusText(ctx, id)
          if (!ownEvents.includes(file.name)) continue
        }
        candidates.set(join(directory, file.name), file.name)
      }
    }
  }

  return candidates
}

async function pruneReferencedSpills(
  ctx: Context,
  candidates: Map<string, string>,
  ownIds: ReadonlySet<string>,
  cache?: SpillScanCache,
): Promise<boolean> {
  for (const { header } of await ctx.sessionQuery.listSessions()) {
    if (ownIds.has(header.id) || cache?.excludingIds?.has(header.id)) continue
    try {
      let text = cache?.texts.get(header.id)
      if (text === undefined) {
        text = await readSessionCorpusText(ctx, header.id)
        cache?.texts.set(header.id, text)
      }
      for (const [path, name] of candidates) {
        const escaped = JSON.stringify(name).slice(1, -1)
        if (text.includes(name) || (escaped !== name && text.includes(escaped))) {
          candidates.delete(path)
        }
      }
      if (!candidates.size) return false
    } catch {
      return false
    }
  }
  return candidates.size > 0
}

export async function planSpillCleanup(
  ctx: Context,
  sessionIds: readonly SessionId[],
  cache?: SpillScanCache,
): Promise<string[]> {
  const entry = findActiveEntry(ctx, '@deepseek-ai/dsh-spill-local')
  const backend = entry?.moduleNamespace as LocalSpills | undefined
  if (!backend || !sessionIds.length) return []

  const config = entry?.fiber?.effectiveConfig as { root?: string } | undefined
  const activeRoot = config?.root === undefined ? backend.privateRoot() : resolve(config.root)
  const candidates = await collectSpillCandidates(ctx, sessionIds, backend, activeRoot)
  if (!candidates.size) return []
  if (!(await pruneReferencedSpills(ctx, candidates, new Set<string>(sessionIds), cache))) return []
  return [...candidates.keys()]
}

export async function applySpillCleanup(paths: readonly string[]): Promise<void> {
  if (!paths.length) return
  const directories = new Set<string>()
  const failures: unknown[] = []

  for (const path of paths) {
    try {
      await rm(path, { force: true })
      directories.add(dirname(path))
    } catch (error) {
      failures.push(error)
    }
  }

  for (const dir of directories) {
    try {
      await rmdir(dir)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
        failures.push(error)
      }
    }
  }

  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, '清理工具输出文件失败')
}
