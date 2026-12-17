import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMessage, type RequestMessage } from '@deepseek-ai/dsh-llm'
import { effectiveSystemBlocks, effectiveSystemText } from '../../src/host/system-messages.ts'

test('effectiveSystemBlocks 与 effectiveSystemText：按节排序、更新、退役与 reset 折叠系统提示', () => {
  assert.deepEqual(effectiveSystemBlocks([]), [])
  assert.equal(effectiveSystemText([]), '')

  const messages: RequestMessage[] = [
    createMessage({
      role: 'system',
      content: [
        { type: 'text', text: 'section-b' },
        { type: 'text', text: 'section-a' },
      ],
      source: {
        kind: 'system-prompt',
        sections: [
          { name: 'b', order: 20, state: 'active', contentIndex: 0 },
          { name: 'a', order: 10, state: 'active', contentIndex: 1 },
        ],
      },
    }),
    createMessage({
      role: 'system',
      content: [
        { type: 'text', text: 'notice: replacing b' },
        { type: 'text', text: 'section-b-v2' },
        { type: 'text', text: 'notice: retiring a' },
      ],
      source: {
        kind: 'system-prompt',
        sections: [
          { name: 'b', order: 20, state: 'active', contentIndex: 1, noticeIndex: [0] },
          { name: 'a', state: 'retired', noticeIndex: [2] },
        ],
      },
    }),
    createMessage({
      role: 'system',
      content: [],
      source: { kind: 'system-prompt', sections: [] },
    }),
  ]

  assert.equal(effectiveSystemText(messages), 'section-b-v2')
  assert.deepEqual(effectiveSystemBlocks(messages), [{ type: 'text', text: 'section-b-v2' }])

  const resetMessages: RequestMessage[] = [
    ...messages,
    createMessage({
      role: 'system',
      content: [
        { type: 'text', text: 'supersession notice' },
        { type: 'text', text: 'fresh-z' },
        { type: 'text', text: 'fresh-a' },
      ],
      source: {
        kind: 'system-prompt',
        reset: true,
        sections: [
          { name: 'z', order: 10, state: 'active', contentIndex: 1 },
          { name: 'a', order: 10, state: 'active', contentIndex: 2 },
        ],
      },
    }),
  ]
  assert.equal(effectiveSystemText(resetMessages), 'fresh-a\n\nfresh-z')
})

test('effectiveSystemBlocks：兼容无分段旧消息，以及旧消息后由 reset 分段消息接管', () => {
  const legacy: RequestMessage = createMessage({
    role: 'system',
    content: [
      { type: 'text', text: 'legacy-1' },
      { type: 'text', text: '' },
      { type: 'text', text: 'legacy-2' },
    ],
    source: { kind: 'system-prompt' },
  })
  assert.equal(effectiveSystemText([legacy]), 'legacy-1\n\nlegacy-2')

  const upgraded: RequestMessage[] = [
    legacy,
    createMessage({
      role: 'system',
      content: [{ type: 'text', text: 'sectioned-after-reset' }],
      source: {
        kind: 'system-prompt',
        reset: true,
        sections: [{ name: 'main', order: 1, state: 'active', contentIndex: 0 }],
      },
    }),
  ]
  assert.equal(effectiveSystemText(upgraded), 'sectioned-after-reset')

  const resetThenLegacy: RequestMessage[] = [
    ...upgraded,
    createMessage({
      role: 'system',
      content: [{ type: 'text', text: 'legacy-after-reset' }],
      source: { kind: 'system-prompt' },
    }),
  ]
  assert.equal(effectiveSystemText(resetThenLegacy), 'sectioned-after-reset\n\nlegacy-after-reset')
})
