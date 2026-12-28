import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import TeamService from '@deepseek-ai/dsh-agent-team'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { runtime, storedSession } from './helpers/runtime.ts'

const openai = { sessionId: 'a', provider: 'openai', model: 'gpt-6-astra' }

test('支持的速度档位取决于型号和连接协议，未开放的组合拒绝写入', async (t) => {
  const f = await runtime(t)
  const call = (identity: typeof openai, mode?: string) =>
    mode === undefined
      ? f.request('rong-aio.speed?' + new URLSearchParams(identity))
      : f.request('rong-aio.speed', { ...identity, mode })

  for (const model of [openai.model, 'catalog-alias', 'gpt-6-astra-2026-09-01']) {
    const response = await call({ ...openai, model })
    assert.equal(response.status, 200)
    assert.deepEqual(((await response.json()) as { modes: string[] }).modes, [
      'standard',
      'fast',
      'ultrafast',
    ])
  }

  for (const model of ['gpt-6-astra-mini', 'deepseek-v4']) {
    assert.equal((await call({ ...openai, model }, 'fast')).status, 400)
  }
  assert.equal((await call(openai, 'invalid')).status, 400)

  f.protocols.openai = 'openai-completions'
  assert.deepEqual(((await (await call(openai)).json()) as { modes: string[] }).modes, [
    'standard',
    'fast',
  ])
  assert.equal((await call(openai, 'ultrafast')).status, 400)

  f.protocols.openai = 'openai-codex-responses'
  assert.deepEqual(((await (await call(openai)).json()) as { modes: string[] }).modes, [])
  assert.equal((await call(openai, 'fast')).status, 400)
})

test('速度设置隔离会话与模型，保存失败后仍可读回最后一次成功的档位', async (t) => {
  const f = await runtime(t)
  const call = (identity: typeof openai, mode?: string) =>
    mode === undefined
      ? f.request('rong-aio.speed?' + new URLSearchParams(identity))
      : f.request('rong-aio.speed', { ...identity, mode })

  assert.equal((await call(openai, 'fast')).status, 200)
  for (const other of [
    { ...openai, sessionId: 'b' },
    { ...openai, model: 'gpt-6.1-sol' },
  ]) {
    assert.equal(((await (await call(other)).json()) as { mode: string }).mode, 'standard')
  }

  f.failStorageWrites()
  assert.equal((await call(openai, 'ultrafast')).status, 503)
  assert.equal(((await (await call(openai)).json()) as { mode: string }).mode, 'fast')
})

test('并行会话各自使用已选速度；标题生成和其他模型的请求保持原样', async (t) => {
  const f = await runtime(t)
  const firstIdentity = { sessionId: 'first', provider: 'openai', model: 'gpt-6-astra' }
  const secondIdentity = { ...firstIdentity, sessionId: 'second' }
  const claudeIdentity = { sessionId: 'third', provider: 'anthropic', model: 'claude-opus-5' }

  assert.equal(
    (await f.request('rong-aio.speed', { ...firstIdentity, mode: 'ultrafast' })).status,
    200,
  )
  assert.equal((await f.request('rong-aio.speed', { ...claudeIdentity, mode: 'fast' })).status, 200)

  const messages = [{ role: 'user', content: '保持原文' }]
  const send = async (identity: typeof firstIdentity, purpose?: string, model = identity.model) => {
    let received: { payload: Record<string, unknown>; beta: string | null } | undefined
    const endpoint = identity.provider === 'anthropic' ? 'messages' : 'responses'
    const stream = f.ctx.waterfall(
      'llm/stream' as never,
      { ...identity, purpose, messages } as never,
      async function* () {
        const http = await fetch(`https://fixture.invalid/v1/${endpoint}`, {
          method: 'POST',
          headers: { 'anthropic-beta': 'existing' },
          body: JSON.stringify({ model, messages }),
        })
        received = (await http.json()) as { payload: Record<string, unknown>; beta: string | null }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } as never,
    ) as unknown as AsyncIterable<unknown>
    for await (const chunk of stream) void chunk
    assert.ok(received)
    return received
  }

  const [first, second, anthropic, title, mismatch] = await Promise.all([
    send(firstIdentity),
    send(secondIdentity),
    send(claudeIdentity),
    send(firstIdentity, 'session-title'),
    send(firstIdentity, undefined, 'other'),
  ])

  assert.deepEqual(first.payload, {
    model: firstIdentity.model,
    messages,
    service_tier: 'ultrafast',
  })
  assert.deepEqual(second.payload, {
    model: secondIdentity.model,
    messages,
    service_tier: 'default',
  })
  assert.deepEqual(anthropic.payload, { model: claudeIdentity.model, messages, speed: 'fast' })
  assert.deepEqual(
    new Set((anthropic.beta ?? '').split(',')),
    new Set(['existing', 'fast-mode-2026-02-01']),
  )
  assert.deepEqual(title.payload, { model: firstIdentity.model, messages })
  assert.deepEqual(mismatch.payload, { model: 'other', messages })
})

test('模型选择器交由原生 TeamService 控制默认开关，读取速度不唤醒冷会话且原生删除同步清理速度', async (t) => {
  const f = await runtime(t, { side: true })
  const persistedBlank = await storedSession(f, 'persisted-blank')
  const persistedHistory = await storedSession(f, 'persisted-history', undefined, '历史首轮消息')

  f.ctx.provide(
    'subagents' as never,
    {
      rootOf: (agent: { session: { header: { parentSession?: string } } }) =>
        agent.session.header.parentSession ? f.getAgent(agent.session.header.parentSession) : agent,
    } as never,
  )
  await f.ctx.plugin(TeamService as Parameters<typeof f.ctx.plugin>[0], {
    defaultEnabled: false,
  })

  // 不再强制开启新空白会话的 Agent Team，交由宿主原生 defaultEnabled 决定。
  assert.equal(f.ctx.agentTeams.isEnabled(f.agent), false)

  const fresh = await f.ctx.agents.create({
    sessionId: 'fresh-main' as SessionId,
    meta: { cwd: f.workspace },
    agentOptions: f.route,
  })
  assert.equal(f.ctx.agentTeams.isEnabled(fresh.agent), false)

  // 读取冷会话的速度档位不应自动唤醒或创建活体 Agent。
  const coldRead = await f.request(
    'rong-aio.speed?' +
      new URLSearchParams({
        sessionId: persistedBlank.target.id,
        provider: f.route.provider,
        model: f.route.model,
      }),
  )
  assert.equal(coldRead.status, 200)
  assert.equal(f.ctx.agents.get(persistedBlank.target.id as SessionId), undefined)

  // 原生 workspaceRegistry.deleteSession 触发 workspace/session-deleted 时应清理已保存的速度档位。
  const speedQuery = {
    sessionId: persistedHistory.target.id,
    provider: f.route.provider,
    model: f.route.model,
  }
  assert.equal((await f.request('rong-aio.speed', { ...speedQuery, mode: 'fast' })).status, 200)
  assert.equal(
    (
      (await (await f.request('rong-aio.speed?' + new URLSearchParams(speedQuery))).json()) as {
        mode: string
      }
    ).mode,
    'fast',
  )

  await f.ctx.workspaceRegistry.deleteSession(persistedHistory.target.id as SessionId)
  // workspace/session-deleted 由 WorkspaceRegistry 异步广播，等待微任务/宏任务队列完成清理。
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(
    (
      (await (await f.request('rong-aio.speed?' + new URLSearchParams(speedQuery))).json()) as {
        mode: string
      }
    ).mode,
    'standard',
  )

  // 显式开启后，空白父会话的侧聊不启用团队模式；即使原生 defaultEnabled 为 true，新根会话自动开启而侧聊仍保持关闭。
  await f.ctx.agentTeams.setEnabled(f.agent, true)
  const draftRes = await f.request('rong-aio.side', {
    parent: f.agent.id,
    action: 'draft',
  })
  const { fork } = (await draftRes.json()) as { fork: Record<string, unknown> }
  const sideRes = await f.request('rong-aio.side', {
    ...fork,
    action: 'create',
    key: randomUUID(),
    text: '侧聊团队隔离验证',
    permission: 'read',
  })
  const { id: sideId } = (await sideRes.json()) as { id: string }
  await f.getAgent(sideId).whenIdle()
  assert.equal(f.ctx.agentTeams.isEnabled(f.getAgent(sideId)), false)

  const fDefaultOn = await runtime(t, { side: true })
  fDefaultOn.ctx.provide(
    'subagents' as never,
    {
      rootOf: (agent: { session: { header: { parentSession?: SessionId } } }) =>
        agent.session.header.parentSession
          ? fDefaultOn.getAgent(agent.session.header.parentSession)
          : agent,
    } as never,
  )
  await fDefaultOn.ctx.plugin(TeamService as Parameters<typeof fDefaultOn.ctx.plugin>[0], {
    defaultEnabled: true,
  })

  const defaultOnRoot = await fDefaultOn.ctx.agents.create({
    sessionId: 'default-on-root' as SessionId,
    meta: { cwd: fDefaultOn.workspace },
    agentOptions: fDefaultOn.route,
  })
  assert.equal(fDefaultOn.ctx.agentTeams.isEnabled(defaultOnRoot.agent), true)

  const blankParentDraft = (
    (await (
      await fDefaultOn.request('rong-aio.side', {
        parent: defaultOnRoot.agent.id,
        action: 'draft',
      })
    ).json()) as { fork: Record<string, unknown> }
  ).fork
  const defaultOnSideId = (
    (await (
      await fDefaultOn.request('rong-aio.side', {
        ...blankParentDraft,
        action: 'create',
        key: randomUUID(),
        text: '默认开启团队时的空白父侧聊',
        permission: 'read',
      })
    ).json()) as { id: string }
  ).id
  await fDefaultOn.getAgent(defaultOnSideId).whenIdle()
  assert.equal(fDefaultOn.ctx.agentTeams.isEnabled(fDefaultOn.getAgent(defaultOnSideId)), false)
})
