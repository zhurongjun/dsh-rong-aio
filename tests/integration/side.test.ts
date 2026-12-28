import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import TeamService from '@deepseek-ai/dsh-agent-team'
import { createMessage, createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  defineTool,
  type ToolDefinition,
  type ToolRegistry,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { runtime, type RuntimeFixture } from './helpers/runtime.ts'

interface WireMessage {
  role: string
  isError?: boolean
  toolCallId?: string
  source: { kind: string }
  content: Array<{ text?: string }>
}

async function draft(f: RuntimeFixture, parent: string = f.agent.id) {
  const response = await f.request('rong-aio.side', { parent, action: 'draft' })
  const body = (await response.json()) as { fork: Record<string, unknown> }
  assert.equal(response.status, 200, JSON.stringify(body))
  return body.fork
}

async function sendFirst(
  f: RuntimeFixture,
  point: Record<string, unknown>,
  text = '侧聊首条消息',
  key = randomUUID(),
) {
  const response = await f.request('rong-aio.side', {
    ...point,
    action: 'create',
    key,
    text,
    permission: 'read',
  })
  const body = (await response.json()) as { id: string }
  assert.equal(response.status, 200, JSON.stringify(body))
  return body.id
}

async function say(f: RuntimeFixture, agentId: string, text: string) {
  const signal = new AbortController().signal
  await f.ctx.sessionController.prompt(
    { sessionId: agentId as SessionId, content: [{ type: 'text', text }] } as never,
    signal,
  )
  await f.getAgent(agentId).whenIdle()
}

function assertSideOpening(input: WireMessage[], parent: string, question: string): number {
  const policies = input.filter((m) =>
    m.content[0]?.text?.startsWith('<system-reminder>\nYou are in a side conversation'),
  )
  const boundaries = input.filter((m) =>
    m.content[0]?.text?.startsWith('Side conversation boundary.\n'),
  )
  assert.equal(policies.length, 1)
  assert.equal(boundaries.length, 1)

  const start = input.indexOf(policies[0])
  assert.deepEqual(
    input.slice(start, start + 3).map((m) => m.role),
    ['user', 'user', 'user'],
  )
  assert.equal(input[start + 1], boundaries[0])
  assert.notEqual(policies[0].source.kind, 'user')
  assert.notEqual(boundaries[0].source.kind, 'user')
  assert.match(
    policies[0].content[0].text ?? '',
    /Only instructions submitted after the side-conversation boundary are active/,
  )
  assert.match(policies[0].content[0].text ?? '', /Sub-agents are off-limits/)
  assert.ok(
    boundaries[0].content[0].text?.includes(
      'Parent chat: ' + JSON.stringify({ sessionId: parent }),
    ),
  )
  assert.equal(input[start + 2].source.kind, 'user')
  assert.equal(input[start + 2].content[0].text, question)
  return start
}

test('从未发言的主会话新建侧聊时，原生系统提示在前，首问前仅一组侧聊规则和边界', async (t) => {
  const f = await runtime(t, { side: true })
  const id = await sendFirst(f, await draft(f), '空主会话的首问')
  await f.getAgent(id).whenIdle()

  const input = f.wire.at(-1)?.input as WireMessage[]
  assert.equal(input[0].role, 'system')
  assert.ok(assertSideOpening(input, f.agent.id, '空主会话的首问') >= 1)
})

test('侧聊冻结分叉上下文，隔离主会话后续消息并支持重载恢复与删除', async (t) => {
  const f = await runtime(t, { side: true })
  const parent = f.agent.id
  const history = async () =>
    (
      (await (await f.request('rong-aio.side?parent=' + parent)).json()) as {
        rows: Array<{ title: string }>
      }
    ).rows

  await say(f, parent, '主会话的分叉点')
  const key = randomUUID()
  const point = await draft(f)
  assert.deepEqual(await history(), [])
  assert.equal(await f.ctx.sessionPersistence.stat(('rong-side-' + key) as SessionId), undefined)

  await say(f, parent, '主会话稍后的消息')
  const parentRequest = f.wire.at(-1) as {
    model: string
    tools: unknown
    input: WireMessage[]
  }

  const id = await sendFirst(f, point, '只在侧聊出现的问题', key)
  assert.equal(await sendFirst(f, point, '只在侧聊出现的问题', key), id)
  assert.equal((await f.request('rong-aio.side', { parent, action: 'open', id })).status, 200)
  const child = f.getAgent(id)
  await child.whenIdle()

  const sideRequest = f.wire.at(-1) as { model: string; tools: unknown; input: WireMessage[] }
  assert.equal(sideRequest.model, parentRequest.model)
  assert.deepEqual(sideRequest.tools, parentRequest.tools)
  assert.deepEqual(sideRequest.input.slice(0, parentRequest.input.length), parentRequest.input)
  const policyIndex = assertSideOpening(sideRequest.input, parent, '只在侧聊出现的问题')
  const sideSerialized = JSON.stringify(sideRequest.input)
  assert.match(sideSerialized, /主会话的分叉点/)
  assert.match(sideSerialized, /主会话稍后的消息/)

  await say(f, parent, '回到主会话')
  const nextParent = f.wire.at(-1)?.input as WireMessage[]
  const nextQuestion = nextParent.findIndex((m) => m.content[0]?.text === '回到主会话')
  assert.deepEqual(sideRequest.input.slice(0, policyIndex), nextParent.slice(0, nextQuestion))
  assert.doesNotMatch(
    JSON.stringify(nextParent),
    /只在侧聊出现的问题|Side conversation boundary|You are in a side conversation/,
  )
  assert.equal((await history())[0].title, '只在侧聊出现的问题')
  assert.deepEqual(child.model.current(), f.agent.model.current())

  assert.equal(((await draft(f, id)) as { parent: string }).parent, parent)
  const nested = await f.request('rong-aio.side', {
    ...point,
    action: 'create',
    text: 'nested',
    permission: 'read',
    parent: id,
    key: randomUUID(),
  })
  assert.equal(nested.status, 409)
  assert.equal((await f.request('rong-aio.side', { parent, action: 'delete', id })).status, 400)

  await f.enable('rong-aio-side', false)
  await f.enable('rong-aio-side', true)
  assert.equal((await f.request('rong-aio.side', { parent, action: 'open', id })).status, 200)
  await say(f, id, '恢复后继续')

  const restoredInput = f.wire.at(-1)?.input as WireMessage[]
  assert.deepEqual(restoredInput.slice(0, sideRequest.input.length), sideRequest.input)
  assertSideOpening(restoredInput, parent, '只在侧聊出现的问题')
  assert.doesNotMatch(JSON.stringify(restoredInput), /回到主会话/)

  assert.equal(
    (await f.request('rong-aio.side', { parent, action: 'delete', id, confirmed: true })).status,
    200,
  )
  assert.deepEqual(await history(), [])
  assert.equal(await f.ctx.sessionPersistence.stat(id as SessionId), undefined)
})

test('侧聊独立控制只读与跟随权限，禁止通过命令修改权限', async (t) => {
  const f = await runtime(t, { side: true })
  const parent = f.agent.id
  const signal = new AbortController().signal
  let writes = 0

  f.ctx.tools.register({
    name: 'write',
    description: '测试写入',
    parameters: { type: 'object' } as never,
    output: { schema: { type: 'boolean' } as never, render: () => [{ type: 'text', text: 'ok' }] },
    execute: async () => {
      writes++
      return true
    },
  })

  await say(f, parent, '主会话消息')
  const id = await sendFirst(f, await draft(f), '权限测试')
  const child = f.getAgent(id)
  await child.whenIdle()

  const runWrite = () =>
    f.ctx.tools.execute({
      agent: child,
      signal,
      calls: [
        { type: 'tool-call', id: randomUUID() as ToolCallId, name: 'write', arguments: '{}' },
      ],
    })

  await runWrite()
  assert.equal(writes, 0)

  const override = await f.ctx.commands.execute(child, '/permission danger-full-access', [], signal)
  assert.ok(override)
  assert.equal(override.result.kind, 'error')
  await runWrite()
  assert.equal(writes, 0)

  assert.equal(
    (await f.request('rong-aio.side', { parent, action: 'permission', id, permission: 'follow' }))
      .status,
    200,
  )
  await runWrite()
  assert.equal(writes, 1)

  f.ctx.permissionPresets.set(f.agent.session, 'danger-full-access')
  await Promise.resolve()
  assert.equal(f.ctx.permissionPresets.current(child.session), 'danger-full-access')

  assert.equal(
    (await f.request('rong-aio.side', { parent, action: 'permission', id, permission: 'read' }))
      .status,
    200,
  )
  await runWrite()
  assert.equal(writes, 1)
})

test('主会话可以在侧聊等待审批时继续，侧聊的两次审批单独留痕', { timeout: 15000 }, async (t) => {
  const f = await runtime(t, { side: true })
  const parent = f.agent.id
  await f.run()
  const post = (action: string, fields: Record<string, unknown>) =>
    f.request('rong-aio.side', { parent, action, ...fields })

  const id = await sendFirst(f, await draft(f))
  await f.getAgent(id).whenIdle()
  assert.equal((await post('permission', { id, permission: 'follow' })).status, 200)
  const child = f.getAgent(id)

  const history = async () =>
    (
      (await (await f.request('rong-aio.side?parent=' + parent)).json()) as {
        rows: Array<{ pending: boolean }>
      }
    ).rows

  let asked = Promise.withResolvers<void>()
  let answer = Promise.withResolvers<string>()
  f.ctx.on(
    'approval/request' as never,
    (request: { agent: { id: string } }, next: () => unknown) => {
      if (request.agent.id !== id) return next()
      asked.resolve()
      return answer.promise
    },
  )
  f.ctx.on(
    'agent/pre-step' as never,
    async (
      { agent, signal }: { agent?: typeof child; signal: AbortSignal },
      next: () => Promise<unknown>,
    ) => {
      if (agent?.id === id) {
        await f.ctx.approval.request({ agent, signal, toolName: 'test-write' })
      }
      return next()
    },
  )

  for (const decision of ['allowed-once', 'rejected']) {
    asked = Promise.withResolvers<void>()
    answer = Promise.withResolvers<string>()
    const turn = f.run(child)
    try {
      await asked.promise
      assert.equal((await history())[0].pending, true)
      assert.equal((await post('delete', { id, confirmed: true })).status, 409)
      assert.deepEqual(await f.run(), { kind: 'completed' })
    } finally {
      answer.resolve(decision)
    }
    await turn
    assert.equal((await history())[0].pending, false)
  }

  const audit = (await f.ctx.sessionQuery.readSession(id as SessionId)).events
  assert.deepEqual(
    audit
      .filter((e) => e.type === 'approval/decided')
      .map((e) => (e.data as { outcome: string }).outcome),
    ['allowed-once', 'rejected'],
  )
  assert.ok(
    !(await f.ctx.sessionQuery.readSession(parent as SessionId)).events.some(
      (e) => e.type === 'approval/asked',
    ),
  )
})

test(
  '工具执行半轮分叉保留已完成工具结果与回放状态，系统前缀漂移时拒绝发送',
  { timeout: 15000 },
  async (t) => {
    const pending = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const streaming = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    let step = 0

    const f = await runtime(t, {
      side: true,
      async *reply(options) {
        const parent = options.sessionId === f.agent.id
        if (parent) step++
        const tool = parent && step <= 2
        const block = tool
          ? { type: 'tool-call', id: 'read-' + step, name: 'read', arguments: '{}' }
          : { type: 'text', text: parent ? '父会话稍后完成' : '侧聊回答' }
        yield { type: 'block-start', index: 0, blockType: block.type }
        if (parent && step === 3) {
          yield { type: 'text-delta', index: 0, text: '父会话稍后' }
          streaming.resolve()
          await finish.promise
        }
        yield { type: 'block-end', index: 0, block }
        yield {
          type: 'finish',
          reason: { kind: 'stop' },
          replayState: { response: { token: 'reply-replay-' + step } },
        }
      },
    })

    let reads = 0
    f.ctx.tools.register({
      name: 'read',
      description: '读取示例',
      parameters: { type: 'object' } as never,
      output: {
        schema: { type: 'string' } as never,
        render: (_args: unknown, text: string) => [{ type: 'text', text }],
      },
      execute: async () => {
        if (++reads === 2) {
          pending.resolve()
          await release.promise
          return '分叉后返回的结果'
        }
        return '分叉前返回的结果'
      },
    })

    const point = await draft(f)
    const running = f.run()
    try {
      await pending.promise
      f.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '父会话队列' }],
        }),
      )
      const child = f.getAgent(await sendFirst(f, point))
      await child.whenIdle()

      const side = f.wire.at(-1) as { input: WireMessage[]; tools: unknown; toolHistory: unknown }
      const pendingResult = side.input.findIndex(
        (m) => m.role === 'tool' && m.toolCallId === 'read-2',
      )
      assert.ok(pendingResult > 0)
      assert.equal(assertSideOpening(side.input, f.agent.id, '侧聊首条消息'), pendingResult + 1)
      assert.equal(side.input[pendingResult].isError, true)
      assert.match(JSON.stringify(side.input), /分叉前返回的结果/)
      assert.match(JSON.stringify(side.input), /reply-replay-2/)
      assert.doesNotMatch(JSON.stringify(side.input), /父会话队列|分叉后返回的结果/)

      release.resolve()
      await streaming.promise
      const parent = f.wire.at(-1) as { input: WireMessage[]; tools: unknown; toolHistory: unknown }
      assert.deepEqual(side.input.slice(0, pendingResult), parent.input.slice(0, pendingResult))
      assert.deepEqual(side.tools, parent.tools)
      assert.deepEqual(side.toolHistory, parent.toolHistory)

      const before = f.wire.length
      const remove = f.ctx.systemPrompt.section({
        name: 'test:drift',
        order: 1,
        text: '新的系统前缀',
      })
      assert.equal(((await f.run(child)) as { kind: string }).kind, 'error')
      assert.equal(f.wire.length, before)

      remove()
      assert.deepEqual(await f.run(child), { kind: 'completed' })
      const resumed = f.wire.at(-1) as {
        input: WireMessage[]
        tools: unknown
        toolHistory: unknown
      }
      const [system, ...history] = resumed.input.slice(0, side.input.length)
      assert.equal(system.role, 'system')
      assert.deepEqual(system.content, side.input[0].content)
      assert.deepEqual(history, side.input.slice(1))
      assert.deepEqual(resumed.tools, side.tools)
      assert.deepEqual(resumed.toolHistory, side.toolHistory)
    } finally {
      release.resolve()
      finish.resolve()
      await running
    }
  },
)

test('破甲与 Agent Team 主会话分叉侧聊时保留完整前缀，切换关闭后不影响已分叉前缀且禁止团队工具', async (t) => {
  const f = await runtime(t, { side: true })
  f.ctx.provide('subagents' as never, { rootOf: (agent: unknown) => agent } as never)
  await f.ctx.plugin(TeamService as Parameters<typeof f.ctx.plugin>[0], {})
  const parent = f.agent.id
  const signal = new AbortController().signal
  let teamCreated = 0

  f.ctx.systemPrompt.section({
    name: 'team:policy',
    order: f.ctx.systemPrompt.getSectionOrder('TEAM_POLICY'),
    text: ({ agent }) =>
      agent && f.ctx.agentTeams.isEnabled(agent) ? 'Agent Teams is available in this session.' : '',
  })
  const teamTaskTool = defineTool({
    name: 'team_task_create',
    description: 'Create team task',
    parameters: {},
    output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'ok' }] },
    execute: async () => {
      teamCreated++
      return 'ok'
    },
  } as never)
  const hasTeam = (scope: unknown) =>
    typeof scope === 'object' &&
    scope !== null &&
    'session' in scope &&
    f.ctx.agentTeams.isEnabled(scope as never)
  f.ctx.tools.include({
    get: (name, scope) =>
      name === 'team_task_create' && hasTeam(scope) ? teamTaskTool : undefined,
    getAll: (scope) => (hasTeam(scope) ? [teamTaskTool] : []),
  })

  assert.equal(
    (
      await f.injectRequest({
        type: 'select',
        sessionId: parent,
        state: { name: f.prompt.name },
      })
    ).status,
    200,
  )
  await f.ctx.agentTeams.setEnabled(f.agent, true)
  assert.deepEqual(await f.run(), { kind: 'completed' })

  const parentRequest = f.wire.at(-1) as { input: WireMessage[]; tools: Array<{ name: string }> }
  assert.equal(parentRequest.input[0].content[0].text, f.prompt.body.trim())
  assert.ok(
    parentRequest.input[0].content.some((part) =>
      /Agent Teams is available in this session/.test(part.text ?? ''),
    ),
  )
  assert.ok(parentRequest.tools?.some((tool) => tool.name === 'team_task_create'))

  const point = await draft(f)
  const id = await sendFirst(f, point, '破甲与 Team 下的侧聊')
  const child = f.getAgent(id)
  await child.whenIdle()
  const sideRequest = f.wire.at(-1) as { input: WireMessage[]; tools: unknown }
  assert.deepEqual(sideRequest.input.slice(0, parentRequest.input.length), parentRequest.input)
  assert.deepEqual(sideRequest.tools, parentRequest.tools)

  assert.equal(
    (await f.request('rong-aio.side', { parent, action: 'permission', id, permission: 'follow' }))
      .status,
    200,
  )
  await f.ctx.tools.execute({
    agent: child,
    signal,
    calls: [
      {
        type: 'tool-call',
        id: randomUUID() as ToolCallId,
        name: 'team_task_create',
        arguments: '{}',
      },
    ],
  })
  assert.equal(teamCreated, 0)

  await f.ctx.agentTeams.setEnabled(f.agent, false)
  const secondId = await sendFirst(f, await draft(f), '末轮切换后新建侧聊')
  await f.getAgent(secondId).whenIdle()
  const secondRequest = f.wire.at(-1) as { input: WireMessage[]; tools: unknown }
  assert.deepEqual(secondRequest.input.slice(0, parentRequest.input.length), parentRequest.input)
  assert.deepEqual(secondRequest.tools, parentRequest.tools)
})

test('旧版无分段系统提示的主会话在升级后新建侧聊可完成一次性重建，重建后仍保持漂移校验', async (t) => {
  const f = await runtime(t, { side: true })
  const removeOldTool = f.ctx.tools.register({
    name: 'inspect_legacy',
    description: '旧版工具说明',
    parameters: { type: 'object' } as never,
    output: {
      schema: { type: 'string' } as never,
      render: (_args: unknown, text: string) => [{ type: 'text', text }],
    },
    execute: async () => 'ok',
  })
  const signal = new AbortController().signal
  await f.ctx.sessionController.prompt(
    {
      sessionId: f.agent.id,
      requestId: randomUUID() as never,
      mode: 'queue',
      content: [{ type: 'text', text: '旧版本主会话问题' }],
    },
    signal,
  )
  await f.agent.whenIdle()

  // 模拟 DSH 0.2.x 遗留日志：首轮 system/message 没有 source.sections，且工具定义随升级更新。
  const recorded = await f.ctx.sessionQuery.readSession(f.agent.id)
  const legacyEvents = recorded.events.map((event) =>
    event.type === 'system/message'
      ? {
          ...event,
          data: {
            ...event.data,
            message: createMessage({
              role: 'system',
              content: [{ type: 'text', text: 'legacy 0.2.2 system prompt' }],
              source: { kind: 'system-prompt' },
            }),
          },
        }
      : event,
  )
  const legacyId = 'legacy-parent' as SessionId
  const legacyData = await f.ctx.sessionData.create(
    legacyId,
    { cwd: f.workspace },
    { seed: legacyEvents },
  )
  const legacyHandle = await f.ctx.agents.createFromData(legacyData, { agentOptions: f.route })
  await f.ctx.sessions.flush(legacyHandle.agent.session)
  removeOldTool()
  f.ctx.tools.register({
    name: 'inspect_legacy',
    description: '新版工具说明',
    parameters: { type: 'object' } as never,
    output: {
      schema: { type: 'string' } as never,
      render: (_args: unknown, text: string) => [{ type: 'text', text }],
    },
    execute: async () => 'ok',
  })

  const id = await sendFirst(f, await draft(f, legacyId), '升级后的侧聊首问')
  const child = f.getAgent(id)
  await child.whenIdle()
  const firstEnd = (await child.session.readEvents()).at(-1) as
    { data?: { reason?: { kind?: string } } } | undefined
  assert.equal(firstEnd?.data?.reason?.kind, 'completed')
  const upgraded = f.wire.at(-1) as {
    input: Array<WireMessage & { source: { sections?: unknown[] } }>
    tools: Array<{ name: string; description?: string }>
  }
  assert.equal(upgraded.input[0].role, 'system')
  assert.ok(Array.isArray(upgraded.input[0].source.sections))
  assert.match(JSON.stringify(upgraded.input), /旧版本主会话问题/)
  assertSideOpening(upgraded.input, legacyId, '升级后的侧聊首问')
  assert.equal(
    upgraded.tools.find((tool) => tool.name === 'inspect_legacy')?.description,
    '新版工具说明',
  )

  // 完成一次性升级重建后，后续提示词漂移仍必须被拦截。
  const before = f.wire.length
  const removeDrift = f.ctx.systemPrompt.section({
    name: 'test:post-upgrade-drift',
    order: 1,
    text: '升级后的额外漂移段落',
  })
  assert.equal(((await f.run(child)) as { kind?: string }).kind, 'error')
  assert.equal(f.wire.length, before)
  removeDrift()
  assert.equal(((await f.run(child)) as { kind?: string }).kind, 'completed')
})

test('侧聊压缩后触发系统提示重建时保持放行，但压缩期间发生提示词漂移仍被拦截', async (t) => {
  const f = await runtime(t, { side: true })
  let toggle = false
  f.ctx.systemPrompt.section({
    name: 'test:dynamic-before-fork',
    order: 50,
    text: () => (toggle ? '分段更新后的说明' : '初始说明'),
  })

  // 主会话在第一轮后发生过一次系统分段增量更新，产生多条 system/message 节点。
  assert.deepEqual(await f.run(), { kind: 'completed' })
  toggle = true
  assert.deepEqual(await f.run(), { kind: 'completed' })

  const id = await sendFirst(f, await draft(f), '压缩前侧聊提问')
  const child = f.getAgent(id)
  await child.whenIdle()

  // 模拟 DSH 原生压缩：写入 compaction/summary 与 compact-checkpoint 替换节点（遮蔽 head system 之后的全部节点）。
  const compact = async (target: typeof child) => {
    await target.runMaintenance(async () => {
      const { session } = target
      const shadowed = session.surface.nodes.slice(1)
      assert.ok(shadowed.length >= 2)
      ;(session.append as (type: string, data: unknown) => void)('compaction/summary', {
        turn: 1,
        summary: '压缩摘要',
      })
      session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'compact-checkpoint' } as never,
          content: [{ type: 'text', text: '压缩后的上下文摘要' }],
        }),
        {
          surfaceOp: {
            op: 'replace',
            startSeq: shadowed[0],
            endSeq: shadowed.at(-1)!,
          },
          sourceEventSeqs: shadowed,
        },
      )
    })
  }

  await compact(child)

  // 压缩后系统提示未发生语义漂移，DSH 重建折叠为单一 system/message 应放行。
  assert.deepEqual(await f.run(child), { kind: 'completed' })
  const afterCompact = f.wire.at(-1) as { input: WireMessage[] }
  const systemNodes = afterCompact.input.filter((m) => m.role === 'system')
  assert.equal(systemNodes.length, 1)

  // 压缩期间若系统提示发生漂移，即使触发了原生重建也必须拦截。
  await compact(child)
  const before = f.wire.length
  const removeDrift = f.ctx.systemPrompt.section({
    name: 'test:compact-drift',
    order: 60,
    text: '压缩期间漂移段落',
  })
  assert.equal(((await f.run(child)) as { kind?: string }).kind, 'error')
  assert.equal(f.wire.length, before)
  removeDrift()

  // 即使旧记录缺少 prefix.system（如 0.2.x 升级而来），部分压缩保留增量系统节点后重建也应放行。
  let tailToggle = false
  f.ctx.systemPrompt.section({
    name: 'test:tail-delta',
    order: 55,
    text: () => (tailToggle ? '尾部增量系统段落' : ''),
  })
  tailToggle = true
  // 先通过重新分叉拿到带增量 system/message 的新侧聊，再清除其存储中的 prefix.system 模拟迁移记录。
  assert.deepEqual(await f.run(), { kind: 'completed' })
  const migratedId = await sendFirst(f, await draft(f), '保留尾部系统节点压缩测试')
  const migratedChild = f.getAgent(migratedId)
  await migratedChild.whenIdle()
  const sideTable = f.ctx.storageDomain.get('rong_aio_side')?.table('chats')
  assert.ok(sideTable)
  await sideTable.update(migratedId, (current) => {
    const row = current as Record<string, any>
    return {
      ...row,
      prefix: row.prefix ? { ...row.prefix, system: undefined } : undefined,
    }
  })
  await migratedChild.runMaintenance(async () => {
    const { session } = migratedChild
    const events = await session.readEvents()
    const additionIdx = session.surface.nodes.findIndex(
      (seq, idx) => idx > 0 && events[seq]?.type === 'system/message',
    )
    assert.ok(additionIdx > 1)
    const shadowed = session.surface.nodes.slice(1, additionIdx)
    ;(session.append as (type: string, data: unknown) => void)('compaction/summary', {
      turn: 1,
      summary: '部分压缩摘要',
    })
    session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'compact-checkpoint' } as never,
        content: [{ type: 'text', text: '部分压缩摘要文本' }],
      }),
      {
        surfaceOp: {
          op: 'replace',
          startSeq: shadowed[0],
          endSeq: shadowed.at(-1)!,
        },
        sourceEventSeqs: shadowed,
      },
    )
  })
  assert.deepEqual(await f.run(migratedChild), { kind: 'completed' })
  const afterPartial = f.wire.at(-1) as { input: WireMessage[] }
  assert.equal(afterPartial.input.filter((m) => m.role === 'system').length, 1)
})

test('PTC 预设下侧聊只读拦截 run_code，跟随模式允许嵌套工具调用并继续拦截子代理/团队工具', async (t) => {
  const f = await runtime(t, { side: true })
  let reads = 0
  let writes = 0
  let teamCreates = 0

  const makeTool = (name: string, onRun: () => void): ToolDefinition =>
    defineTool({
      name,
      description: name,
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_a: unknown, text: string) => [{ type: 'text', text }],
      },
      execute: async () => {
        onRun()
        return 'ok'
      },
    } as never)

  const bindings = new Map<string, ToolDefinition>([
    ['read', makeTool('read', () => reads++)],
    ['write', makeTool('write', () => writes++)],
    ['team_task_create', makeTool('team_task_create', () => teamCreates++)],
  ])
  const innerPipeline = new ToolExecutionPipeline(f.ctx, { get: (name) => bindings.get(name) })

  const runCode = defineTool({
    name: 'run_code',
    description: 'PTC entry',
    parameters: { target: { type: 'string' } },
    output: {
      schema: { type: 'string' },
      render: (_a: unknown, text: string) => [{ type: 'text', text }],
    },
    execute: async (args: { target: string }, exec: ToolRunContext) => {
      const prepared = await innerPipeline.prepare({
        callId: randomUUID() as ToolCallId,
        rootCallId: exec.rootCallId,
        name: args.target,
        arguments: {},
        agent: exec.agent,
        parent: { token: exec.token, host: exec.host },
        signal: exec.signal,
      })
      const outcome =
        prepared.kind === 'dispatch' ? await innerPipeline.dispatch(prepared.exec) : prepared
      const result = await innerPipeline.complete(prepared.exec, outcome)
      if (result.isError) throw new Error(result.error.message)
      return 'ok'
    },
  } as never)

  const ptcRoot: ToolRegistry = {
    register: () => () => {},
    include: () => () => {},
    get: (name) => (name === 'run_code' ? runCode : undefined),
    getAll: () => [runCode],
  }
  const disposeParentRoot = f.agent.ctx.tools.setRoot(ptcRoot)

  assert.deepEqual(await f.run(), { kind: 'completed' })
  const id = await sendFirst(f, await draft(f), 'PTC 权限测试')
  const child = f.getAgent(id)
  await child.whenIdle()
  assert.equal(child.session.header.origin, 'side')
  child.ctx.tools.setRoot(ptcRoot)

  const signal = new AbortController().signal
  const invokeRunCode = (target: string) =>
    f.ctx.tools.execute({
      agent: child,
      signal,
      calls: [
        {
          type: 'tool-call',
          id: randomUUID() as ToolCallId,
          name: 'run_code',
          arguments: JSON.stringify({ target }),
        },
      ],
    })

  // 只读模式拦截 run_code。
  await invokeRunCode('read')
  assert.equal(reads, 0)

  // 跟随主会话允许 run_code 及其嵌套 read/write 调用，但仍拦截团队/子代理工具。
  assert.equal(
    (
      await f.request('rong-aio.side', {
        parent: f.agent.id,
        action: 'permission',
        id,
        permission: 'follow',
      })
    ).status,
    200,
  )
  await invokeRunCode('read')
  await invokeRunCode('write')
  await invokeRunCode('team_task_create')
  assert.equal(reads, 1)
  assert.equal(writes, 1)
  assert.equal(teamCreates, 0)

  // 主会话回退为不含 run_code 的原生根时，跟随模式也应拒绝 run_code。
  disposeParentRoot()
  await invokeRunCode('write')
  assert.equal(writes, 1)
})

test('恢复冷侧聊时按 agentPreset 投影（含默认预设回退）挂载原会话预设', async (t) => {
  const f = await runtime(t, { side: true })
  await f.ctx.sessionProjections.register(agentPresetProjectionDefinition)

  const mounted: string[] = []
  let activeParentPreset: string | undefined = 'standard'
  ;(f.ctx as unknown as { provide(name: string, impl: unknown): void }).provide('agentPresets', {
    defaultId: 'ptc',
    composedPreset: () => activeParentPreset,
    composeFrom: () => activeParentPreset,
    resolve: async (id?: string) => ({ id: id ?? 'ptc' }),
    mount: async (_scoped: unknown, id?: string) => {
      const resolved = id ?? 'ptc'
      mounted.push(resolved)
      return { id: resolved }
    },
  })

  assert.deepEqual(await f.run(), { kind: 'completed' })

  // 场景 1：日志中通过 agent-preset/selected 记录的预设优先于创建头 header.agentPreset。
  const firstId = await sendFirst(f, await draft(f), '投影预设恢复')
  const firstChild = f.getAgent(firstId)
  await firstChild.whenIdle()
  assert.equal(firstChild.session.header.agentPreset, 'standard')
  await firstChild.runMaintenance(async () => {
    ;(firstChild.session.append as (type: string, data: unknown) => void)('agent-preset/selected', {
      agentPreset: 'ptc',
    })
  })
  await f.ctx.sessions.flush(firstChild.session)

  // 场景 2：旧日志无 agentPreset 记录时，回退挂载当前默认预设。
  activeParentPreset = undefined
  const secondId = await sendFirst(f, await draft(f), '无预设旧侧聊恢复')
  const secondChild = f.getAgent(secondId)
  await secondChild.whenIdle()
  assert.equal(secondChild.session.header.agentPreset, undefined)
  await f.ctx.sessions.flush(secondChild.session)

  // 重载侧聊插件以释放内存句柄，随后重新打开两条冷侧聊。
  await f.enable('rong-aio-side', false)
  await f.enable('rong-aio-side', true)

  assert.equal(
    (await f.request('rong-aio.side', { parent: f.agent.id, action: 'open', id: firstId })).status,
    200,
  )
  assert.equal(
    (await f.request('rong-aio.side', { parent: f.agent.id, action: 'open', id: secondId })).status,
    200,
  )
  assert.deepEqual(mounted, ['ptc', 'ptc'])
})

test('宿主原生删除主会话时，侧聊响应 session-stop 与 session-deleted 释放句柄并隔离单条清理失败', async (t) => {
  const f = await runtime(t, { side: true })
  const mainHandle = await f.ctx.agents.create({
    sessionId: 'native-delete-main' as SessionId,
    meta: { cwd: f.workspace },
    agentOptions: f.route,
  })
  const parentId = mainHandle.agent.id
  await f.ctx.sessions.flush(mainHandle.agent.session)

  // 两条空白主会话侧聊（无 parentSession），其中一条将被外部写锁占用以验证故障隔离。
  const lockedBlankSideId = await sendFirst(f, await draft(f, parentId), '被占用的空白父侧聊')
  await f.getAgent(lockedBlankSideId).whenIdle()
  const freeBlankSideId = await sendFirst(f, await draft(f, parentId), '可清理的空白父侧聊')
  await f.getAgent(freeBlankSideId).whenIdle()

  // 主会话发言后创建普通分叉侧聊（有 parentSession）
  assert.deepEqual(await f.run(mainHandle.agent, '主会话首问'), { kind: 'completed' })
  const forkedSideId = await sendFirst(f, await draft(f, parentId), '分叉父侧聊')
  await f.getAgent(forkedSideId).whenIdle()

  // 先通过 stopActivity 归档（触发 workspace/session-stop 释放所有关联侧聊句柄），再外部锁定其中一条空白父侧聊。
  await f.ctx.workspaceRegistry.archiveSession(parentId, { stopActivity: true })
  assert.equal(f.ctx.agents.get(forkedSideId as SessionId), undefined)
  assert.equal(f.ctx.agents.get(lockedBlankSideId as SessionId), undefined)
  assert.equal(f.ctx.agents.get(freeBlankSideId as SessionId), undefined)

  // 重新打开分叉侧聊并模拟宿主释放主会话句柄，同时外部持有 lockedBlankSideId 的写锁。
  assert.equal(
    (await f.request('rong-aio.side', { parent: parentId, action: 'open', id: forkedSideId }))
      .status,
    200,
  )
  const externalLock = await f.ctx.sessionPersistence.open(lockedBlankSideId as SessionId, 'write')
  try {
    await mainHandle.dispose()
    const deleted = await f.ctx.workspaceRegistry.deleteSession(parentId)
    assert.deepEqual(deleted, [parentId, forkedSideId])

    // workspace/session-deleted 为异步广播，等待可清理的空白父侧聊被删除，同时被锁定的那条保留记录不丢失。
    for (let i = 0; i < 40; i++) {
      const freeRemaining = await f.ctx.sessionPersistence.stat(freeBlankSideId as SessionId)
      const rows = (
        (await (await f.request('rong-aio.side?parent=' + parentId)).json()) as {
          rows: Array<{ id: string }>
        }
      ).rows
      if (!freeRemaining && rows.length === 1 && rows[0].id === lockedBlankSideId) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }

    assert.equal(f.ctx.agents.get(forkedSideId as SessionId), undefined)
    assert.equal(f.ctx.agents.get(freeBlankSideId as SessionId), undefined)
    assert.equal(await f.ctx.sessionPersistence.stat(parentId), undefined)
    assert.equal(await f.ctx.sessionPersistence.stat(forkedSideId as SessionId), undefined)
    assert.equal(await f.ctx.sessionPersistence.stat(freeBlankSideId as SessionId), undefined)
    assert.ok(await f.ctx.sessionPersistence.stat(lockedBlankSideId as SessionId))
    assert.deepEqual(
      (
        (await (await f.request('rong-aio.side?parent=' + parentId)).json()) as {
          rows: Array<{ id: string }>
        }
      ).rows.map((row) => row.id),
      [lockedBlankSideId],
    )
  } finally {
    await externalLock.close()
  }
})
