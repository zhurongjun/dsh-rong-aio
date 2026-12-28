import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { runtime, storedSession } from './helpers/runtime.ts'

test('列表查询、批量归档复原、打开工作区及过期目标隔离', async (t) => {
  const f = await runtime(t)
  const alpha = await storedSession(f, 'alpha')
  const beta = await storedSession(f, 'beta')
  const api = 'rong-aio.session-manager'

  const rows = (await (await f.request(api)).json()) as Array<{
    id: string
    archived: boolean
    live: boolean
    canOpenDirectory: boolean
    directory?: string
  }>
  const liveRow = rows.find((row) => row.id === f.agent.id)
  const alphaRow = rows.find((row) => row.id === alpha.target.id)
  assert.equal(liveRow?.live, true)
  assert.equal(alphaRow?.archived, false)
  assert.equal(alphaRow?.directory, alpha.directory)
  assert.equal(alphaRow?.canOpenDirectory, true)

  const archiveRes = await f.request(api, {
    action: 'archive',
    targets: [alpha.target, { ...beta.target, createdAt: beta.target.createdAt + 1 }],
  })
  assert.equal(archiveRes.status, 200)
  const archiveOutcomes = (
    (await archiveRes.json()) as { outcomes: Array<{ id: string; error?: string }> }
  ).outcomes
  assert.deepEqual(archiveOutcomes[0], { id: alpha.target.id })
  assert.match(archiveOutcomes[1].error ?? '', /已变更/)

  const afterArchive = (await (await f.request(api)).json()) as typeof rows
  assert.equal(afterArchive.find((row) => row.id === alpha.target.id)?.archived, true)
  assert.equal(afterArchive.find((row) => row.id === beta.target.id)?.archived, false)

  const restoreRes = await f.request(api, { action: 'restore', targets: [alpha.target] })
  assert.deepEqual(await restoreRes.json(), { outcomes: [{ id: alpha.target.id }] })
  const afterRestore = (await (await f.request(api)).json()) as typeof rows
  assert.equal(afterRestore.find((row) => row.id === alpha.target.id)?.archived, false)

  const openRes = await f.request(api, { action: 'open-directory', target: beta.target })
  assert.equal(openRes.status, 200)
  assert.deepEqual(f.openedDirectories, [beta.directory])
})

test('批量删除清理存档、速度设置、工作区引用与孤立 spill 文件，保留跨会话引用', async (t) => {
  const f = await runtime(t, { spills: true })
  const one = await storedSession(f, 'first-session')
  const two = await storedSession(f, 'second-session')
  const other = await storedSession(
    f,
    'another-session',
    undefined,
    '保留引用 deadbeef0002-keep.txt',
  )

  const speedIdentity = (id: string) => ({ sessionId: id, ...f.route })
  const readSpeed = async (id: string) =>
    (
      (await (
        await f.request('rong-aio.speed?' + new URLSearchParams(speedIdentity(id)))
      ).json()) as {
        mode: string
      }
    ).mode

  for (const { target } of [one, other]) {
    const saved = await f.request('rong-aio.speed', { ...speedIdentity(target.id), mode: 'fast' })
    assert.equal(((await saved.json()) as { mode: string }).mode, 'fast')
  }

  for (const item of [one, two, other]) {
    await writeFile(join(item.directory, 'system_inject.json'), 'snapshot')
  }

  const spillDir = join(f.spillsRoot, one.target.id)
  const orphanSpill = join(spillDir, 'deadbeef0001-orphan.txt')
  const sharedSpill = join(spillDir, 'deadbeef0002-keep.txt')
  await mkdir(spillDir, { recursive: true })
  await writeFile(orphanSpill, 'orphan')
  await writeFile(sharedSpill, 'shared')

  const response = await f.request('rong-aio.session-manager', {
    action: 'delete',
    confirmed: true,
    targets: [one.target, two.target],
  })
  assert.deepEqual(await response.json(), {
    outcomes: [{ id: one.target.id }, { id: two.target.id }],
  })

  for (const item of [one, two]) {
    await assert.rejects(access(item.directory), { code: 'ENOENT' })
    assert.equal(await f.ctx.sessionPersistence.stat(item.target.id as never), undefined)
  }

  await assert.rejects(access(orphanSpill), { code: 'ENOENT' })
  assert.equal(await readFile(sharedSpill, 'utf8'), 'shared')
  assert.equal(await readFile(join(other.directory, 'system_inject.json'), 'utf8'), 'snapshot')
  assert.equal(await readSpeed(one.target.id), 'standard')
  assert.equal(await readSpeed(other.target.id), 'fast')
  assert.deepEqual(
    f.ctx.workspaceRegistry.list()[0].sessionIds.filter((id) => id !== f.agent.id),
    [other.target.id],
  )
})

test('缺少删除确认时拒绝请求；隔离占用会话与侧聊历史', async (t) => {
  const f = await runtime(t, { side: true })
  const one = await storedSession(f, 'old')
  const eligible = await storedSession(f, 'eligible')
  const live = { id: f.agent.id, createdAt: f.agent.session.header.createdAt }
  const api = 'rong-aio.session-manager'
  const removed: string[] = []
  f.ctx.on('api-session/removed' as never, (id: string) => {
    removed.push(id)
  })

  assert.equal((await f.request(api, { action: 'delete', targets: [one.target] })).status, 400)

  const batchRes = await f.request(api, {
    action: 'delete',
    confirmed: true,
    targets: [live, { ...one.target, createdAt: one.target.createdAt + 1 }, eligible.target],
  })
  const { outcomes } = (await batchRes.json()) as {
    outcomes: Array<{ id: string; error?: string }>
  }
  assert.match(outcomes[0].error ?? '', /占用/)
  assert.match(outcomes[1].error ?? '', /已变更/)
  assert.deepEqual(outcomes[2], { id: eligible.target.id })
  await access(one.directory)
  await assert.rejects(access(eligible.directory), { code: 'ENOENT' })
  assert.deepEqual(removed, [eligible.target.id])

  const writer = await f.ctx.sessionPersistence.open(one.target.id as never, 'write')
  const deleteOne = async () =>
    (
      await f.request(api, { action: 'delete', confirmed: true, targets: [one.target] })
    ).json() as Promise<{
      outcomes: Array<{ id: string; error?: string }>
    }>

  try {
    assert.match((await deleteOne()).outcomes[0].error ?? '', /占用/)
    await access(one.directory)
  } finally {
    await writer.close()
  }
  assert.deepEqual(await deleteOne(), { outcomes: [{ id: one.target.id }] })
  await assert.rejects(access(one.directory), { code: 'ENOENT' })
  assert.deepEqual(removed, [eligible.target.id, one.target.id])

  const draftRes = await f.request('rong-aio.side', { parent: f.agent.id, action: 'draft' })
  const { fork } = (await draftRes.json()) as { fork: Record<string, unknown> }
  const createRes = await f.request('rong-aio.side', {
    ...fork,
    action: 'create',
    key: randomUUID(),
    text: '侧聊隔离测试',
    permission: 'read',
  })
  const { id: sideId } = (await createRes.json()) as { id: string }
  await f.getAgent(sideId).whenIdle()

  const rows = (await (await f.request(api)).json()) as Array<{ id: string }>
  assert.equal(
    rows.some((row) => row.id === sideId),
    false,
  )

  const sideDelete = await f.request(api, {
    action: 'delete',
    confirmed: true,
    targets: [{ id: sideId, createdAt: f.getAgent(sideId).session.header.createdAt }],
  })
  const sideOutcomes = (
    (await sideDelete.json()) as {
      outcomes: Array<{ id: string; error?: string }>
    }
  ).outcomes
  assert.equal(sideOutcomes.length, 1)
  assert.match(sideOutcomes[0].error ?? '', /侧聊历史/)
})

test('子会话继承主会话工作区与归档状态，禁止单独操作并随主会话连带删除', async (t) => {
  const f = await runtime(t, { spills: true })
  const api = 'rong-aio.session-manager'
  const parent = await storedSession(f, 'main-parent', undefined, '主引用 deadbeef2222-child.txt')
  const child = await storedSession(f, 'child-sub', undefined, undefined, {
    parentSession: 'main-parent' as never,
    origin: 'subagent',
  })
  const grand = await storedSession(f, 'grand-sub', undefined, undefined, {
    parentSession: 'child-sub' as never,
    origin: 'subagent',
  })
  const ordinaryFork = await storedSession(f, 'ordinary-fork', undefined, undefined, {
    parentSession: 'main-parent' as never,
  })

  type Row = {
    id: string
    archived: boolean
    subagent: boolean
    parentId?: string
    workspace: { key: string; title: string }
  }
  const fetchRows = async () => (await (await f.request(api)).json()) as Row[]

  const initial = await fetchRows()
  const parentRow = initial.find((row) => row.id === parent.target.id)!
  const childRow = initial.find((row) => row.id === child.target.id)!
  const grandRow = initial.find((row) => row.id === grand.target.id)!
  const forkRow = initial.find((row) => row.id === ordinaryFork.target.id)!

  assert.equal(parentRow.subagent, false)
  assert.equal(childRow.subagent, true)
  assert.equal(childRow.parentId, parent.target.id)
  assert.deepEqual(childRow.workspace, parentRow.workspace)
  assert.equal(grandRow.subagent, true)
  assert.equal(grandRow.parentId, child.target.id)
  assert.deepEqual(grandRow.workspace, parentRow.workspace)
  assert.equal(forkRow.subagent, false)
  assert.equal(forkRow.parentId, undefined)

  for (const action of ['archive', 'restore'] as const) {
    const res = (await (await f.request(api, { action, targets: [child.target] })).json()) as {
      outcomes: Array<{ id: string; error?: string }>
    }
    assert.match(res.outcomes[0].error ?? '', /子会话跟随所属主会话/)
  }
  const directDelete = (await (
    await f.request(api, { action: 'delete', confirmed: true, targets: [grand.target] })
  ).json()) as { outcomes: Array<{ id: string; error?: string }> }
  assert.match(directDelete.outcomes[0].error ?? '', /子会话不支持单独删除/)

  await f.request(api, { action: 'archive', targets: [parent.target] })
  const archivedRows = await fetchRows()
  assert.equal(archivedRows.find((row) => row.id === parent.target.id)?.archived, true)
  assert.equal(archivedRows.find((row) => row.id === child.target.id)?.archived, true)
  assert.equal(archivedRows.find((row) => row.id === grand.target.id)?.archived, true)
  assert.equal(archivedRows.find((row) => row.id === ordinaryFork.target.id)?.archived, false)

  await f.request(api, { action: 'restore', targets: [parent.target] })
  const restoredRows = await fetchRows()
  assert.equal(restoredRows.find((row) => row.id === grand.target.id)?.archived, false)

  const liveGrand = await f.ctx.agents.resume({
    resumeSessionId: 'grand-sub' as never,
    agentOptions: f.route,
  })
  const blockedDelete = (await (
    await f.request(api, { action: 'delete', confirmed: true, targets: [parent.target] })
  ).json()) as { outcomes: Array<{ id: string; error?: string }> }
  assert.match(blockedDelete.outcomes[0].error ?? '', /子会话.*占用/)
  await access(parent.directory)
  await access(child.directory)
  await access(grand.directory)
  await liveGrand.dispose()

  const parentSpillDir = join(f.spillsRoot, parent.target.id)
  const childSpillDir = join(f.spillsRoot, child.target.id)
  const parentSpill = join(parentSpillDir, 'deadbeef1111-parent.txt')
  const childSpill = join(childSpillDir, 'deadbeef2222-child.txt')
  await mkdir(parentSpillDir, { recursive: true })
  await mkdir(childSpillDir, { recursive: true })
  await writeFile(parentSpill, 'parent-spill')
  await writeFile(childSpill, 'child-spill')

  for (const target of [parent.target, child.target, grand.target]) {
    await f.request('rong-aio.speed', { sessionId: target.id, ...f.route, mode: 'fast' })
  }

  const removed: string[] = []
  f.ctx.on('api-session/removed' as never, (id: string) => {
    removed.push(id)
  })

  const cascadeRes = await f.request(api, {
    action: 'delete',
    confirmed: true,
    targets: [parent.target],
  })
  assert.deepEqual(await cascadeRes.json(), { outcomes: [{ id: parent.target.id }] })

  for (const item of [parent, child, grand]) {
    await assert.rejects(access(item.directory), { code: 'ENOENT' })
    assert.equal(await f.ctx.sessionPersistence.stat(item.target.id as never), undefined)
    const speed = (await (
      await f.request(
        'rong-aio.speed?' + new URLSearchParams({ sessionId: item.target.id, ...f.route }),
      )
    ).json()) as { mode: string }
    assert.equal(speed.mode, 'standard')
  }
  await assert.rejects(access(parentSpill), { code: 'ENOENT' })
  await assert.rejects(access(childSpill), { code: 'ENOENT' })
  await access(ordinaryFork.directory)
  assert.deepEqual(removed, [grand.target.id, child.target.id, parent.target.id])
})

test('主会话缺失时聚合多级孤立子会话并支持统一归档、复原与级联清理', async (t) => {
  const f = await runtime(t, { spills: true })
  const api = 'rong-aio.session-manager'
  const orphanChild = await storedSession(f, 'orphan-child', undefined, undefined, {
    parentSession: 'deleted-main' as never,
    origin: 'subagent',
  })
  const orphanGrand = await storedSession(f, 'orphan-grand', undefined, undefined, {
    parentSession: 'orphan-child' as never,
    origin: 'subagent',
  })
  const orphanSibling = await storedSession(f, 'orphan-sibling', undefined, undefined, {
    parentSession: 'deleted-main' as never,
    origin: 'subagent',
  })

  type Row = {
    id: string
    createdAt: number
    title: string
    archived: boolean
    canOpenDirectory: boolean
    live: boolean
    subagent: boolean
    missing?: boolean
    parentId?: string
    workspace: { key: string; title: string }
  }
  const fetchRows = async () => (await (await f.request(api)).json()) as Row[]

  const initial = await fetchRows()
  const missingRoot = initial.find((row) => row.id === 'deleted-main')!
  assert.equal(missingRoot.missing, true)
  assert.equal(missingRoot.subagent, false)
  assert.equal(missingRoot.title, '主会话已缺失')
  assert.equal(missingRoot.archived, false)
  assert.equal(missingRoot.canOpenDirectory, false)
  assert.equal(missingRoot.live, false)
  assert.equal(missingRoot.createdAt, orphanChild.target.createdAt)

  const childRow = initial.find((row) => row.id === 'orphan-child')!
  const grandRow = initial.find((row) => row.id === 'orphan-grand')!
  const siblingRow = initial.find((row) => row.id === 'orphan-sibling')!
  assert.equal(childRow.parentId, 'deleted-main')
  assert.equal(siblingRow.parentId, 'deleted-main')
  assert.equal(grandRow.parentId, 'orphan-child')
  assert.deepEqual(childRow.workspace, missingRoot.workspace)
  assert.deepEqual(grandRow.workspace, missingRoot.workspace)

  const missingTarget = { id: 'deleted-main', createdAt: missingRoot.createdAt }

  for (const action of ['archive', 'restore'] as const) {
    const res = (await (
      await f.request(api, { action, targets: [orphanChild.target] })
    ).json()) as {
      outcomes: Array<{ id: string; error?: string }>
    }
    assert.match(res.outcomes[0].error ?? '', /子会话跟随所属主会话/)
  }
  const directDelete = (await (
    await f.request(api, { action: 'delete', confirmed: true, targets: [orphanGrand.target] })
  ).json()) as { outcomes: Array<{ id: string; error?: string }> }
  assert.match(directDelete.outcomes[0].error ?? '', /子会话不支持单独删除/)

  const archiveRes = await f.request(api, { action: 'archive', targets: [missingTarget] })
  assert.deepEqual(await archiveRes.json(), { outcomes: [{ id: 'deleted-main' }] })
  const archivedRows = await fetchRows()
  for (const id of ['deleted-main', 'orphan-child', 'orphan-grand', 'orphan-sibling']) {
    assert.equal(archivedRows.find((row) => row.id === id)?.archived, true)
  }

  const restoreRes = await f.request(api, { action: 'restore', targets: [missingTarget] })
  assert.deepEqual(await restoreRes.json(), { outcomes: [{ id: 'deleted-main' }] })
  const restoredRows = await fetchRows()
  for (const id of ['deleted-main', 'orphan-child', 'orphan-grand', 'orphan-sibling']) {
    assert.equal(restoredRows.find((row) => row.id === id)?.archived, false)
  }

  const childSpillDir = join(f.spillsRoot, orphanChild.target.id)
  const childSpill = join(childSpillDir, 'deadbeef3333-orphan.txt')
  await mkdir(childSpillDir, { recursive: true })
  await writeFile(childSpill, 'orphan-spill')
  await f.request('rong-aio.speed', {
    sessionId: orphanGrand.target.id,
    ...f.route,
    mode: 'fast',
  })

  const removed: string[] = []
  f.ctx.on('api-session/removed' as never, (id: string) => {
    removed.push(id)
  })

  const deleteRes = await f.request(api, {
    action: 'delete',
    confirmed: true,
    targets: [missingTarget],
  })
  assert.deepEqual(await deleteRes.json(), { outcomes: [{ id: 'deleted-main' }] })

  for (const item of [orphanChild, orphanGrand, orphanSibling]) {
    await assert.rejects(access(item.directory), { code: 'ENOENT' })
    assert.equal(await f.ctx.sessionPersistence.stat(item.target.id as never), undefined)
  }
  await assert.rejects(access(childSpill), { code: 'ENOENT' })
  const speed = (await (
    await f.request(
      'rong-aio.speed?' + new URLSearchParams({ sessionId: orphanGrand.target.id, ...f.route }),
    )
  ).json()) as { mode: string }
  assert.equal(speed.mode, 'standard')
  assert.deepEqual(removed, [orphanGrand.target.id, orphanChild.target.id, orphanSibling.target.id])

  const afterDelete = await fetchRows()
  for (const id of ['deleted-main', 'orphan-child', 'orphan-grand', 'orphan-sibling']) {
    assert.equal(
      afterDelete.some((row) => row.id === id),
      false,
    )
  }
})

test('已通过 DSH 浏览激活的空闲会话（含已归档）不视为占用且可直接删除', async (t) => {
  const f = await runtime(t)
  const browsedOpen = await storedSession(f, 'browsed-open', undefined, '浏览过的未归档会话')
  const browsedArchived = await storedSession(
    f,
    'browsed-archived',
    undefined,
    '浏览过的已归档会话',
  )
  const api = 'rong-aio.session-manager'

  await f.ctx.sessionController.resolveAgent(browsedOpen.target.id as never)
  await f.ctx.sessionController.resolveAgent(browsedArchived.target.id as never)
  assert.ok(f.ctx.sessions.get(browsedOpen.target.id as never))
  assert.ok(f.ctx.agents.get(browsedOpen.target.id as never))
  assert.ok(f.ctx.sessions.get(browsedArchived.target.id as never))
  assert.ok(f.ctx.agents.get(browsedArchived.target.id as never))

  const archiveRes = await f.request(api, { action: 'archive', targets: [browsedArchived.target] })
  assert.deepEqual(await archiveRes.json(), { outcomes: [{ id: browsedArchived.target.id }] })

  const rows = (await (await f.request(api)).json()) as Array<{
    id: string
    archived: boolean
    live: boolean
  }>
  const openRow = rows.find((row) => row.id === browsedOpen.target.id)
  const archivedRow = rows.find((row) => row.id === browsedArchived.target.id)
  assert.equal(openRow?.archived, false)
  assert.equal(openRow?.live, false)
  assert.equal(archivedRow?.archived, true)
  assert.equal(archivedRow?.live, false)

  const removed: string[] = []
  f.ctx.on('api-session/removed' as never, (id: string) => {
    removed.push(id)
  })

  const deleteRes = await f.request(api, {
    action: 'delete',
    confirmed: true,
    targets: [browsedOpen.target, browsedArchived.target],
  })
  assert.deepEqual(await deleteRes.json(), {
    outcomes: [{ id: browsedOpen.target.id }, { id: browsedArchived.target.id }],
  })

  for (const item of [browsedOpen, browsedArchived]) {
    assert.equal(f.ctx.sessions.get(item.target.id as never), undefined)
    assert.equal(f.ctx.agents.get(item.target.id as never), undefined)
    await assert.rejects(access(item.directory), { code: 'ENOENT' })
    assert.equal(await f.ctx.sessionPersistence.stat(item.target.id as never), undefined)
  }
  assert.deepEqual(
    f.ctx.workspaceRegistry.list()[0].sessionIds.filter((id) => id !== f.agent.id),
    [],
  )
  assert.equal(f.ctx.workspaceRegistry.archivedSessionIds.length, 0)
  assert.deepEqual(removed, [browsedOpen.target.id, browsedArchived.target.id])
})

test('浏览会话正在执行对话回合时仍标记为占用并拒绝删除，空闲后恢复可删', async (t) => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const f = await runtime(t, {
    async *reply() {
      started.resolve()
      await release.promise
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    },
  })
  const busy = await storedSession(f, 'browsed-running')
  const resolved = await f.ctx.sessionController.resolveAgent(busy.target.id as never)
  assert.ok('agent' in resolved)
  const api = 'rong-aio.session-manager'

  resolved.agent.followup(
    createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '运行中' }] }),
  )
  await started.promise

  const runningRows = (await (await f.request(api)).json()) as Array<{ id: string; live: boolean }>
  assert.equal(runningRows.find((row) => row.id === busy.target.id)?.live, true)

  const blocked = (await (
    await f.request(api, { action: 'delete', confirmed: true, targets: [busy.target] })
  ).json()) as { outcomes: Array<{ id: string; error?: string }> }
  assert.match(blocked.outcomes[0].error ?? '', /占用/)
  await access(busy.directory)

  release.resolve()
  await resolved.agent.whenIdle()

  const idleRows = (await (await f.request(api)).json()) as Array<{ id: string; live: boolean }>
  assert.equal(idleRows.find((row) => row.id === busy.target.id)?.live, false)

  const deleted = await f.request(api, {
    action: 'delete',
    confirmed: true,
    targets: [busy.target],
  })
  assert.deepEqual(await deleted.json(), { outcomes: [{ id: busy.target.id }] })
  await assert.rejects(access(busy.directory), { code: 'ENOENT' })
})

test('含侧聊的主会话在侧聊运行期间拒绝删除与归档，空闲后连同空白父侧聊与分叉侧聊一并清理', async (t) => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let blockNextSide = false
  const f = await runtime(t, {
    side: true,
    async *reply(options) {
      if (blockNextSide && String(options.sessionId ?? '').startsWith('rong-side-')) {
        started.resolve()
        await release.promise
      }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    },
  })
  const api = 'rong-aio.session-manager'
  const main = await storedSession(f, 'main-with-sides')
  const resolved = await f.ctx.sessionController.resolveAgent(main.target.id as never)
  assert.ok('agent' in resolved)

  // 1. 主会话尚未发言时创建空白父侧聊（无 header.parentSession）
  const blankDraft = (
    (await (
      await f.request('rong-aio.side', { parent: main.target.id, action: 'draft' })
    ).json()) as { fork: Record<string, unknown> }
  ).fork
  const blankSideId = (
    (await (
      await f.request('rong-aio.side', {
        ...blankDraft,
        action: 'create',
        key: randomUUID(),
        text: '空白主会话侧聊',
        permission: 'read',
      })
    ).json()) as { id: string }
  ).id
  await f.getAgent(blankSideId).whenIdle()

  // 2. 主会话发言后再创建普通分叉侧聊（带 header.parentSession），并在运行期间验证拒绝删除与归档
  assert.deepEqual(await f.run(resolved.agent, '主会话首轮'), { kind: 'completed' })
  const forkedDraft = (
    (await (
      await f.request('rong-aio.side', { parent: main.target.id, action: 'draft' })
    ).json()) as { fork: Record<string, unknown> }
  ).fork
  blockNextSide = true
  const forkedSideId = (
    (await (
      await f.request('rong-aio.side', {
        ...forkedDraft,
        action: 'create',
        key: randomUUID(),
        text: '运行中的侧聊',
        permission: 'read',
      })
    ).json()) as { id: string }
  ).id
  await started.promise

  try {
    const activeDelete = (await (
      await f.request(api, { action: 'delete', confirmed: true, targets: [main.target] })
    ).json()) as { outcomes: Array<{ id: string; error?: string }> }
    assert.match(activeDelete.outcomes[0].error ?? '', /正在进行的任务/)

    const activeArchive = (await (
      await f.request(api, { action: 'archive', targets: [main.target] })
    ).json()) as { outcomes: Array<{ id: string; error?: string }> }
    assert.match(activeArchive.outcomes[0].error ?? '', /active|rong-side/)
  } finally {
    release.resolve()
  }
  await f.getAgent(forkedSideId).whenIdle()

  // 3. 侧聊空闲后（即使两个侧聊仍处于打开态），删除主会话会连带释放并清理两条侧聊及记录
  const deleted = await f.request(api, {
    action: 'delete',
    confirmed: true,
    targets: [main.target],
  })
  assert.deepEqual(await deleted.json(), { outcomes: [{ id: main.target.id }] })
  await assert.rejects(access(main.directory), { code: 'ENOENT' })
  assert.equal(await f.ctx.sessionPersistence.stat(main.target.id as never), undefined)
  assert.equal(await f.ctx.sessionPersistence.stat(blankSideId as never), undefined)
  assert.equal(await f.ctx.sessionPersistence.stat(forkedSideId as never), undefined)

  const sideHistory = (await (
    await f.request('rong-aio.side?parent=' + main.target.id)
  ).json()) as { rows: unknown[] }
  assert.deepEqual(sideHistory.rows, [])
})

test('多工作区共享同一主目录时按成员归属展示，未归属会话回退到注册表首个工作区', async (t) => {
  const f = await runtime(t)
  const api = 'rong-aio.session-manager'
  const first = f.ctx.workspaceRegistry.list()[0]
  const firstDir = f.ctx.workspaceRegistry.environments.mainDirectory(first.defaultEnvironmentId)

  const extraDir = join(f.root, 'extra-workspace')
  await mkdir(extraDir, { recursive: true })
  const second = await f.ctx.workspaceRegistry.create(extraDir, '共享目录二号工作区')
  await f.ctx.workspaceRegistry.environments.setResources(second.defaultEnvironmentId, [
    { kind: 'dir', path: firstDir },
    { kind: 'dir', path: extraDir },
  ])
  // 新建工作区排在注册表最前，因此按主目录回退应命中 second（注册表首个）。
  const ordered = f.ctx.workspaceRegistry.list()
  assert.equal(ordered[0].id, second.id)

  const inFirst = await storedSession(f, 'shared-dir-first', first, '一号工作区会话')
  const inSecond = await storedSession(f, 'shared-dir-second', second, '二号工作区会话')
  const unattachedHandle = await f.ctx.agents.create({
    sessionId: 'shared-dir-unattached' as never,
    meta: { cwd: firstDir },
    agentOptions: f.route,
  })
  await f.ctx.sessions.flush(unattachedHandle.agent.session)
  await unattachedHandle.dispose()

  const rows = (await (await f.request(api)).json()) as Array<{
    id: string
    workspace: { key: string; title: string }
  }>
  const byId = new Map(rows.map((row) => [row.id, row.workspace]))
  assert.equal(byId.get(inFirst.target.id)?.key, first.id)
  assert.equal(byId.get(inSecond.target.id)?.key, second.id)
  assert.equal(byId.get('shared-dir-unattached')?.key, ordered[0].id)
})

test('主会话删除后若空白父侧聊被外部写锁占用，已删除会话仍完成缓存清理与移除广播并上报清理失败', async (t) => {
  const f = await runtime(t, { side: true, spills: true })
  const api = 'rong-aio.session-manager'
  const projDomain = (await f.ctx.storageDomain.open({
    name: 'session_projcache',
    version: 1,
    tables: { sessions: {} },
  } as never)) as {
    table: (name: string) => {
      get: (key: string) => unknown
      put: (key: string, value: unknown) => Promise<void>
    }
  }
  const projCache = projDomain.table('sessions')

  const main = await storedSession(f, 'main-with-locked-blank-side')
  const other = await storedSession(f, 'untouched-sibling-main')
  const resolved = await f.ctx.sessionController.resolveAgent(main.target.id as never)
  assert.ok('agent' in resolved)

  const createSide = async (text: string) => {
    const draft = (
      (await (
        await f.request('rong-aio.side', { parent: main.target.id, action: 'draft' })
      ).json()) as { fork: Record<string, unknown> }
    ).fork
    const id = (
      (await (
        await f.request('rong-aio.side', {
          ...draft,
          action: 'create',
          key: randomUUID(),
          text,
          permission: 'read',
        })
      ).json()) as { id: string }
    ).id
    await f.getAgent(id).whenIdle()
    return id
  }

  // 主会话空白阶段创建两条空白父侧聊（无 header.parentSession）
  const lockedBlankSideId = await createSide('被外部锁占用的空白父侧聊')
  const freeBlankSideId = await createSide('可正常清理的空白父侧聊')

  // 主会话发言后再创建分叉侧聊（带 header.parentSession）与多级子会话
  assert.deepEqual(await f.run(resolved.agent, '主会话首轮发言'), { kind: 'completed' })
  const forkedSideId = await createSide('带父引用的分叉侧聊')

  const child = await storedSession(f, 'locked-side-child', undefined, undefined, {
    parentSession: main.target.id as never,
    origin: 'subagent',
  })
  const grand = await storedSession(f, 'locked-side-grand', undefined, undefined, {
    parentSession: child.target.id as never,
    origin: 'subagent',
  })

  // 通过原生 stopActivity 释放关联侧聊句柄，模拟冷态侧聊被外部进程加写锁
  await f.ctx.workspaceRegistry.archiveSession(main.target.id as never, { stopActivity: true })
  await f.ctx.workspaceRegistry.unarchiveSession(main.target.id as never)

  for (const id of [
    main.target.id,
    child.target.id,
    grand.target.id,
    forkedSideId,
    freeBlankSideId,
    lockedBlankSideId,
    other.target.id,
  ]) {
    await projCache.put(id, { title: `cached-${id}` })
  }
  for (const id of [
    main.target.id,
    child.target.id,
    grand.target.id,
    forkedSideId,
    other.target.id,
  ]) {
    await f.request('rong-aio.speed', { sessionId: id, ...f.route, mode: 'fast' })
  }

  const mainSpillDir = join(f.spillsRoot, main.target.id)
  const mainSpill = join(mainSpillDir, 'deadbeef9001-orphan.txt')
  await mkdir(mainSpillDir, { recursive: true })
  await writeFile(mainSpill, 'orphan-spill')

  const removed: string[] = []
  const cacheStillPresentAtEmit: string[] = []
  f.ctx.on('api-session/removed' as never, (id: string) => {
    removed.push(id)
    if (projCache.get(id) !== undefined) cacheStillPresentAtEmit.push(id)
  })

  const externalLock = await f.ctx.sessionPersistence.open(lockedBlankSideId as never, 'write')
  try {
    const res = await f.request(api, {
      action: 'delete',
      confirmed: true,
      targets: [main.target],
    })
    assert.equal(res.status, 200)
    const { outcomes } = (await res.json()) as {
      outcomes: Array<{ id: string; error?: string }>
    }
    assert.equal(outcomes.length, 1)
    assert.equal(outcomes[0].id, main.target.id)
    assert.match(outcomes[0].error ?? '', /会话已永久删除，但部分后续清理失败/)
    assert.match(outcomes[0].error ?? '', /占用/)

    for (const item of [main, child, grand]) {
      await assert.rejects(access(item.directory), { code: 'ENOENT' })
      assert.equal(await f.ctx.sessionPersistence.stat(item.target.id as never), undefined)
    }
    assert.equal(await f.ctx.sessionPersistence.stat(forkedSideId as never), undefined)
    assert.equal(await f.ctx.sessionPersistence.stat(freeBlankSideId as never), undefined)
    assert.ok(await f.ctx.sessionPersistence.stat(lockedBlankSideId as never))
    await assert.rejects(access(mainSpill), { code: 'ENOENT' })

    for (const id of [
      main.target.id,
      child.target.id,
      grand.target.id,
      forkedSideId,
      freeBlankSideId,
    ]) {
      assert.equal(projCache.get(id), undefined)
    }
    assert.deepEqual(projCache.get(other.target.id), { title: `cached-${other.target.id}` })

    for (const id of [main.target.id, child.target.id, grand.target.id, forkedSideId]) {
      const speed = (await (
        await f.request('rong-aio.speed?' + new URLSearchParams({ sessionId: id, ...f.route }))
      ).json()) as { mode: string }
      assert.equal(speed.mode, 'standard')
    }
    const otherSpeed = (await (
      await f.request(
        'rong-aio.speed?' + new URLSearchParams({ sessionId: other.target.id, ...f.route }),
      )
    ).json()) as { mode: string }
    assert.equal(otherSpeed.mode, 'fast')

    // 所有永久删除的会话（含子会话、分叉侧聊、可删空白侧聊与主会话）均收到移除广播，且广播时投影缓存已清空
    assert.deepEqual(cacheStillPresentAtEmit, [])
    for (const id of [
      grand.target.id,
      child.target.id,
      forkedSideId,
      freeBlankSideId,
      main.target.id,
    ]) {
      assert.ok(removed.includes(id), `missing api-session/removed for ${id}`)
    }
    assert.ok(removed.indexOf(grand.target.id) < removed.indexOf(child.target.id))
    assert.ok(removed.indexOf(child.target.id) < removed.indexOf(main.target.id))
    assert.ok(removed.indexOf(forkedSideId) < removed.indexOf(main.target.id))
    assert.ok(removed.indexOf(freeBlankSideId) < removed.indexOf(main.target.id))

    const sideHistory = (await (
      await f.request('rong-aio.side?parent=' + main.target.id)
    ).json()) as { rows: Array<{ id: string }> }
    assert.deepEqual(
      sideHistory.rows.map((row) => row.id),
      [lockedBlankSideId],
    )
  } finally {
    await externalLock.close()
  }
})

test('后置清理发生 spill、投影缓存与事件监听多处失败时逐项隔离执行，不中断后续成员并汇总上报', async (t) => {
  const f = await runtime(t, { spills: true })
  const api = 'rong-aio.session-manager'
  const projDomain = (await f.ctx.storageDomain.open({
    name: 'session_projcache',
    version: 1,
    tables: { sessions: {} },
  } as never)) as {
    table: (name: string) => {
      get: (key: string) => unknown
      put: (key: string, value: unknown) => Promise<void>
      delete: (key: string) => Promise<boolean>
    }
  }
  const projCache = projDomain.table('sessions')

  const parent = await storedSession(f, 'cleanup-fault-parent')
  const child = await storedSession(f, 'cleanup-fault-child', undefined, undefined, {
    parentSession: parent.target.id as never,
    origin: 'subagent',
  })
  const grand = await storedSession(f, 'cleanup-fault-grand', undefined, undefined, {
    parentSession: child.target.id as never,
    origin: 'subagent',
  })
  const keep = await storedSession(f, 'cleanup-fault-keep')

  for (const item of [parent, child, grand, keep]) {
    await projCache.put(item.target.id, { title: item.target.id })
    await f.request('rong-aio.speed', { sessionId: item.target.id, ...f.route, mode: 'fast' })
  }

  const originalDelete = projCache.delete.bind(projCache)
  t.mock.method(projCache, 'delete', async (key: string) => {
    if (key === child.target.id) throw new Error('projcache-delete-failed')
    return originalDelete(key)
  })

  // 规划阶段两个 spill 均为常规文件；在 deleteSession 停止阶段将第一个替换为非空目录以触发 applySpillCleanup 失败。
  const parentSpillDir = join(f.spillsRoot, parent.target.id)
  const childSpillDir = join(f.spillsRoot, child.target.id)
  const blockedSpill = join(parentSpillDir, 'deadbeef4441-blocked.txt')
  const removableSpill = join(childSpillDir, 'deadbeef4442-removable.txt')
  await mkdir(parentSpillDir, { recursive: true })
  await mkdir(childSpillDir, { recursive: true })
  await writeFile(blockedSpill, 'blocked')
  await writeFile(removableSpill, 'removable')

  f.ctx.on('workspace/session-stop' as never, async () => {
    await rm(blockedSpill, { force: true })
    await mkdir(blockedSpill, { recursive: true })
    await writeFile(join(blockedSpill, 'nested.txt'), 'keep')
  })

  const removingSeen: string[] = []
  f.ctx.on('rong-aio/session-removing' as never, (id: string) => {
    removingSeen.push(id)
    if (id === grand.target.id) throw new Error('removing-listener-failed')
  })

  const removed: string[] = []
  f.ctx.on('api-session/removed' as never, (id: string) => {
    removed.push(id)
    if (id === grand.target.id) throw new Error('removed-listener-failed')
  })

  const res = await f.request(api, {
    action: 'delete',
    confirmed: true,
    targets: [parent.target],
  })
  assert.equal(res.status, 200)
  const { outcomes } = (await res.json()) as {
    outcomes: Array<{ id: string; error?: string }>
  }
  assert.equal(outcomes.length, 1)
  assert.equal(outcomes[0].id, parent.target.id)
  const message = outcomes[0].error ?? ''
  assert.match(message, /会话已永久删除，但部分后续清理失败/)
  assert.match(message, /projcache-delete-failed/)
  assert.match(message, /removing-listener-failed/)
  assert.match(message, /removed-listener-failed/)
  assert.match(message, /EISDIR|directory|EPERM/i)

  // 磁盘删除、其余 spill、其余缓存、所有速度配置以及完整倒序广播均未被前面步骤的失败中断
  for (const item of [parent, child, grand]) {
    await assert.rejects(access(item.directory), { code: 'ENOENT' })
    assert.equal(await f.ctx.sessionPersistence.stat(item.target.id as never), undefined)
    const speed = (await (
      await f.request(
        'rong-aio.speed?' + new URLSearchParams({ sessionId: item.target.id, ...f.route }),
      )
    ).json()) as { mode: string }
    assert.equal(speed.mode, 'standard')
  }
  await assert.rejects(access(removableSpill), { code: 'ENOENT' })
  assert.equal(projCache.get(grand.target.id), undefined)
  assert.equal(projCache.get(parent.target.id), undefined)
  assert.deepEqual(projCache.get(keep.target.id), { title: keep.target.id })
  assert.deepEqual(removingSeen, [grand.target.id, child.target.id, parent.target.id])
  assert.deepEqual(removed, [grand.target.id, child.target.id, parent.target.id])

  const keepSpeed = (await (
    await f.request(
      'rong-aio.speed?' + new URLSearchParams({ sessionId: keep.target.id, ...f.route }),
    )
  ).json()) as { mode: string }
  assert.equal(keepSpeed.mode, 'fast')
})
