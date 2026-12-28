import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { runtime } from './helpers/runtime.ts'

test('全局模板库忽略工作区目录配置并支持全局新建、编辑与删除', async (t) => {
  const f = await runtime(t)
  const workspacePrompts = join(f.workspace, '.dsh/system_inject/prompts')
  await mkdir(workspacePrompts, { recursive: true })
  await writeFile(
    join(workspacePrompts, 'ignored-project.md'),
    '---\nname: ignored-project\ndisplay_name: 工程词\n---\nIGNORED',
  )

  const globalView = await f.injectView()
  assert.equal(globalView.config.promptsPath, join(f.user, 'prompts'))
  assert.deepEqual(
    (globalView.config.templates as Array<{ name: string }>).map((item) => item.name),
    [f.prompt.name],
  )

  const created = await f.injectRequest({
    type: 'save-template',
    revision: globalView.config.revision,
    template: { ...f.prompt, name: 'global-extra', display_name: '全局扩展' },
  })
  assert.equal(created.status, 200)

  const afterCreate = await f.injectView()
  assert.deepEqual(
    (afterCreate.config.templates as Array<{ name: string }>).map((item) => item.name),
    ['global-extra', f.prompt.name],
  )
})

test('模板库按 Markdown 名称索引，忽略子目录并报告损坏文件与同目录重名冲突', async (t) => {
  const f = await runtime(t)
  const directory = join(f.user, 'prompts')
  await rename(join(directory, f.prompt.name + '.md'), join(directory, 'renamed.md'))
  await writeFile(
    join(directory, 'duplicate.md'),
    `---\nname: ${f.prompt.name}\ndisplay_name: 重复词\n---\nDUPLICATE`,
  )
  await mkdir(join(directory, 'nested'))
  await writeFile(join(directory, 'nested/ignored.md'), '---\nname: nested\n---\nNESTED')
  await writeFile(join(directory, 'broken.md'), '无元信息')

  const { config } = await f.injectView()

  assert.deepEqual(
    (config.templates as Array<{ name: string; conflict: boolean }>).map(({ name, conflict }) => [
      name,
      conflict,
    ]),
    [
      [f.prompt.name, true],
      [f.prompt.name, true],
    ],
  )
  assert.match((config.errors as string[]).join(), /broken\.md/)

  const denied = await f.injectRequest({
    type: 'select',
    sessionId: f.agent.id,
    state: { name: f.prompt.name },
  })
  assert.equal(denied.status, 409)
  assert.equal((await f.injectView({ sessionId: f.agent.id })).session.resolved.status, 'off')
})

test('同一版本的并发编辑仅接受一次；删除所选模板需确认并使引用失效', async (t) => {
  const f = await runtime(t)
  const { config } = await f.injectView()
  const save = (body: string, revision: string) =>
    f.injectRequest({
      type: 'save-template',
      file: config.templates[0].file,
      template: { ...f.prompt, body },
      revision,
    })

  const bodies = ['第一份编辑', '第二份编辑']
  const responses = await Promise.all(bodies.map((body) => save(body, config.revision)))
  assert.deepEqual(responses.map((res) => res.status).sort(), [200, 409])

  const latest = (await f.injectView()).config
  assert.equal(latest.templates[0].body, bodies[responses.findIndex((res) => res.ok)])
  assert.equal((await save('刷新后的编辑', latest.revision)).status, 200)
  assert.equal((await f.injectView()).config.templates[0].body, '刷新后的编辑')

  assert.equal(
    (
      await f.injectRequest({
        type: 'select',
        sessionId: f.agent.id,
        state: { name: f.prompt.name },
      })
    ).status,
    200,
  )

  const deleteCmd = {
    type: 'delete-template',
    file: latest.templates[0].file,
    revision: (await f.injectView()).config.revision,
  }
  assert.equal((await f.injectRequest(deleteCmd)).status, 409)
  assert.equal((await f.injectView({ sessionId: f.agent.id })).session.resolved.status, 'on')
  assert.equal((await f.injectRequest({ ...deleteCmd, confirmed: true })).status, 200)
  assert.equal((await f.injectView({ sessionId: f.agent.id })).session.resolved.status, 'invalid')
})

test('支持 ETag 条件读取与无状态 Markdown 导入导出 RPC', async (t) => {
  const f = await runtime(t)
  const initial = await fetch('http://fixture/api/rong-aio.system-inject')
  assert.equal(initial.status, 200)
  const etag = initial.headers.get('etag')
  assert.ok(etag)

  const cached = await fetch('http://fixture/api/rong-aio.system-inject', {
    headers: { 'if-none-match': etag },
  })
  assert.equal(cached.status, 304)

  await f.put({ ...f.prompt, name: 'extra', display_name: '额外' })
  const stale = await fetch('http://fixture/api/rong-aio.system-inject', {
    headers: { 'if-none-match': etag },
  })
  assert.equal(stale.status, 200)
  assert.notEqual(stale.headers.get('etag'), etag)

  const formatted = await f.injectRequest({ type: 'format-markdown', template: f.prompt })
  assert.equal(formatted.status, 200)
  const { markdown } = (await formatted.json()) as { markdown: string }
  assert.match(markdown, /LITERAL/)

  const parsed = await f.injectRequest({ type: 'parse-markdown', markdown })
  assert.equal(parsed.status, 200)
  const { prompt } = (await parsed.json()) as { prompt: unknown }
  assert.deepEqual(prompt, f.prompt)
})

test('辅助模型统一不破甲且放行，工作模型与压缩请求受白名单与首段校验保护，工程白名单与损坏配置隔离', async (t) => {
  const f = await runtime(t)
  const sessionId = f.agent.id
  assert.equal(
    (await f.injectRequest({ type: 'select', sessionId, state: { name: f.prompt.name } })).status,
    200,
  )

  const auxSystem = '按宿主辅助策略处理当前辅助请求。'
  const auxMessages = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: '辅助模型输入' }] },
  ]
  const send = (
    purpose: string | undefined,
    model = f.route.model,
    overrides?: {
      system?: string
      messages?: typeof auxMessages | ReturnType<typeof createMessage>[]
    },
  ) => {
    const system = overrides && 'system' in overrides ? overrides.system : auxSystem
    return Array.fromAsync(
      f.ctx.llm.stream({
        ...f.route,
        model,
        sessionId,
        purpose: purpose as never,
        ...(system !== undefined ? { system } : {}),
        messages: (overrides?.messages ?? auxMessages) as never,
      }),
    )
  }

  // 首轮请求尚未发送（尚未捕获破甲状态）前，各类辅助模型使用非白名单模型也应直接放行且不污染会话错误。
  for (const purpose of ['session-title', 'timeline-report', 'translation', 'auto-review']) {
    await send(purpose, 'denied')
    assert.equal(f.calls.at(-1)?.system, auxSystem)
    assert.deepEqual(f.calls.at(-1)?.messages, auxMessages)
  }
  assert.equal((await f.injectView({ sessionId })).session.error, undefined)

  // 正式首轮发送后冻结快照。
  assert.deepEqual(await f.run(), { kind: 'completed' })

  // 冻结后所有辅助模型继续直接放行，即使命中非白名单模型也不破甲不拦截。
  for (const purpose of ['session-title', 'timeline-report', 'translation', 'auto-review']) {
    const chunks = (await send(purpose, 'denied')) as Array<{
      type: string
      block?: { text: string }
    }>
    assert.equal(f.calls.at(-1)?.system, auxSystem)
    assert.deepEqual(f.calls.at(-1)?.messages, auxMessages)
    if (purpose === 'auto-review') {
      const decision = chunks.find((chunk) => chunk.type === 'block-end')?.block
      assert.deepEqual(JSON.parse(decision?.text ?? '{}'), { risk: 'high', decision: 'deny' })
    }
  }
  assert.equal((await f.injectView({ sessionId })).session.error, undefined)

  // 工作模型（purpose 为空）与压缩请求（compaction，重放带破甲正文的对话上下文）必须通过首段与白名单校验。
  const compactedMessages = [
    createMessage({
      role: 'system',
      content: [{ type: 'text', text: f.prompt.body.trim() + '\n\nDeepSeek Harness' }],
      source: { kind: 'system-prompt' },
    }),
    createMessage({
      role: 'user',
      content: [{ type: 'text', text: '请压缩以上上下文' }],
      source: { kind: 'user' },
    }),
  ]
  await send('compaction', f.route.model, { system: undefined, messages: compactedMessages })
  await assert.rejects(
    send('compaction', 'denied', { system: undefined, messages: compactedMessages }),
    /模型未获破甲模式授权：fixture \/ denied/,
  )
  await assert.rejects(send('compaction', f.route.model), /实际请求未包含破甲正文首段/)
  await assert.rejects(send(undefined, f.route.model), /实际请求未包含破甲正文首段/)

  // 工作区目录残留的 config.json 不生效；全局 config.json 损坏时禁止开启但关闭状态仍可正常发送。
  const f2 = await runtime(t)
  const projectDir = join(f2.workspace, '.dsh/system_inject')
  await mkdir(projectDir, { recursive: true })
  await writeFile(
    join(projectDir, 'config.json'),
    JSON.stringify({ version: 1, whitelist: [f2.route] }),
  )
  await f2.configure([])

  const select = () =>
    f2.injectRequest({ type: 'select', sessionId: f2.agent.id, state: { name: f2.prompt.name } })
  assert.equal((await select()).status, 409)

  await writeFile(join(f2.user, 'config.json'), '{')
  const { config } = await f2.injectView()
  assert.ok((config.errors as string[]).length)
  assert.equal((await select()).status, 409)
  assert.equal((await f2.injectView({ sessionId: f2.agent.id })).session.resolved.status, 'off')
  assert.deepEqual(await f2.run(), { kind: 'completed' })
  assert.equal(f2.calls.length, 1)
})

test('安装包启停、Fast 与破甲首轮冻结正文，子会话继承与重新校验', async (t) => {
  const f = await runtime(t)
  const { route, prompt, agent, ctx, request, run, calls, wire, clients, enable } = f
  assert.deepEqual(clients(), [
    'dsh-rong-aio-model-selector',
    'dsh-rong-aio-session-manager',
    'dsh-rong-aio-side',
    'dsh-rong-aio-system-inject',
  ])

  const identity = { sessionId: agent.id, ...route }
  assert.equal((await request('rong-aio.speed', { ...identity, mode: 'fast' })).status, 200)
  assert.equal(
    (
      await request('rong-aio.system-inject', {
        type: 'select',
        sessionId: agent.id,
        state: { name: prompt.name },
      })
    ).status,
    200,
  )

  assert.deepEqual(await run(), { kind: 'completed' })
  assert.equal(calls.length, 1)
  assert.equal(wire[0].service_tier, 'fast')
  assert.deepEqual(wire[0].input, calls[0].messages)
  const firstMessages = calls[0].messages as Array<{ content: Array<{ text: string }> }>
  assert.equal(firstMessages[0].content[0].text, prompt.body.trim())
  assert.ok(firstMessages[0].content.some((part) => /DeepSeek Harness/.test(part.text)))
  assert.equal((await f.injectView({ sessionId: agent.id })).session.resolved.editable, false)

  await f.put({ ...prompt, body: '模板已修改' })
  await f.configure([])
  assert.equal(((await run()) as { kind: string }).kind, 'error')
  assert.equal(calls.length, 1)

  const { agent: child } = await ctx.agents.create({
    sessionId: 'native-child' as SessionId,
    meta: { cwd: f.workspace, parentSession: agent.id, origin: 'subagent' },
    agentOptions: route,
  })
  assert.equal(((await run(child)) as { kind: string }).kind, 'error')
  assert.equal(calls.length, 1)

  await f.configure([route])
  assert.deepEqual(await run(child), { kind: 'completed' })
  assert.equal(calls.length, 2)
  assert.equal(wire[1].service_tier, 'default')
  const childMessages = calls[1].messages as Array<{ content: Array<{ text: string }> }>
  assert.equal(childMessages[0].content[0].text, prompt.body.trim())

  await enable('rong-aio-model-selector', false)
  assert.deepEqual(clients(), [
    'dsh-rong-aio-session-manager',
    'dsh-rong-aio-side',
    'dsh-rong-aio-system-inject',
  ])
  assert.equal((await request('rong-aio.speed?' + new URLSearchParams(identity))).status, 404)
  await assert.rejects(
    ctx.sessionController.selectModel({
      sessionId: agent.id,
      provider: 'fixture',
      model: 'denied',
    }),
  )
  assert.deepEqual(await run(), { kind: 'completed' })
  assert.equal(wire.at(-1)?.service_tier, undefined)

  await enable('rong-aio-system-inject', false)
  assert.deepEqual(clients(), ['dsh-rong-aio-session-manager', 'dsh-rong-aio-side'])
  assert.equal((await f.injectRequest(undefined, { sessionId: agent.id })).status, 404)
  await ctx.sessionController.selectModel({
    sessionId: agent.id,
    provider: 'fixture',
    model: 'denied',
  })
  assert.deepEqual(await run(), { kind: 'completed' })
  const uninjectedMessages = calls.at(-1)?.messages as Array<{
    role: string
    source?: { sections?: Array<{ name: string; state?: string }> }
    content: Array<{ text: string }>
  }>
  const retiredSystem = uninjectedMessages.filter((m) => m.role === 'system').at(-1)
  assert.ok(retiredSystem)
  assert.ok(
    retiredSystem.source?.sections?.some(
      (section) => section.name === 'rong-aio:system-inject' && section.state === 'retired',
    ),
  )
  assert.ok(!retiredSystem.content.some((part) => part.text.includes(prompt.body.trim())))

  await enable('rong-aio-system-inject', true)
  assert.deepEqual(clients(), [
    'dsh-rong-aio-session-manager',
    'dsh-rong-aio-side',
    'dsh-rong-aio-system-inject',
  ])
  await ctx.sessionController.selectModel({ sessionId: agent.id, ...route })
  assert.deepEqual(await run(), { kind: 'completed' })
  const reinjectedMessages = calls.at(-1)?.messages as Array<{
    role: string
    content: Array<{ text: string }>
  }>
  const reactivatedSystem = reinjectedMessages.filter((m) => m.role === 'system').at(-1)
  assert.equal(reactivatedSystem?.content[0]?.text, prompt.body.trim())
})

test('重载丢弃未发送选词；首次关闭状态发送后会话保持只读', async (t) => {
  const f = await runtime(t)
  const session = { sessionId: f.agent.id }
  const select = () =>
    f.injectRequest({ type: 'select', ...session, state: { name: f.prompt.name } })

  assert.equal((await select()).status, 200)
  assert.equal((await f.injectView(session)).session.resolved.status, 'on')

  await f.enable('rong-aio-system-inject', false)
  await f.enable('rong-aio-system-inject', true)
  assert.equal((await f.injectView(session)).session.resolved.status, 'off')

  assert.deepEqual(await f.run(), { kind: 'completed' })
  const msgs = f.calls[0].messages as Array<{ content: Array<{ text: string }> }>
  assert.ok(!msgs[0].content.some((part) => part.text.includes(f.prompt.body.trim())))
  assert.equal((await select()).status, 409)
  assert.equal((await f.injectView(session)).session.resolved.editable, false)
})

test('侧聊继承主会话已冻结破甲快照并受白名单约束；原生删除清理会话破甲缓存', async (t) => {
  const f = await runtime(t, { side: true })
  const mainHandle = await f.ctx.agents.create({
    sessionId: 'inject-side-parent' as SessionId,
    meta: { cwd: f.workspace },
    agentOptions: f.route,
  })
  const parentId = mainHandle.agent.id
  assert.equal(
    (
      await f.injectRequest({
        type: 'select',
        sessionId: parentId,
        state: { name: f.prompt.name },
      })
    ).status,
    200,
  )
  assert.deepEqual(await f.run(mainHandle.agent, '主会话首轮'), { kind: 'completed' })

  const { fork } = (await (
    await f.request('rong-aio.side', { parent: parentId, action: 'draft' })
  ).json()) as { fork: Record<string, unknown> }
  const sideId = (
    (await (
      await f.request('rong-aio.side', {
        ...fork,
        action: 'create',
        key: randomUUID(),
        text: '侧聊破甲验证',
        permission: 'read',
      })
    ).json()) as { id: string }
  ).id
  const sideAgent = f.getAgent(sideId)
  await sideAgent.whenIdle()

  const sideMessages = f.calls.at(-1)?.messages as Array<{ content: Array<{ text: string }> }>
  assert.equal(sideMessages[0].content[0].text, f.prompt.body.trim())
  assert.equal((await f.injectView({ sessionId: sideId })).session.inheritedFrom, parentId)

  await assert.rejects(
    f.ctx.sessionController.selectModel({
      sessionId: sideId as SessionId,
      provider: 'fixture',
      model: 'denied',
    }),
  )

  await mainHandle.dispose()
  await f.ctx.workspaceRegistry.deleteSession(parentId)
  for (let i = 0; i < 40; i++) {
    const view = await f.injectView({ sessionId: parentId })
    if (view.session?.resolved?.status === 'invalid') break
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.equal((await f.injectView({ sessionId: parentId })).session.resolved.status, 'invalid')
})
