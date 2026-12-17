import type { ContentBlock, RequestMessage } from '@deepseek-ai/dsh-llm'

type SystemRequestMessage = Extract<RequestMessage, { role: 'system' }>

export function effectiveSystemBlocks(messages: readonly RequestMessage[]): ContentBlock[] {
  const systems = messages.filter(
    (message): message is SystemRequestMessage => message.role === 'system',
  )
  if (!systems.length) return []

  let start = 0
  for (let i = systems.length - 1; i >= 0; i--) {
    if (systems[i].source?.reset === true && Array.isArray(systems[i].source?.sections)) {
      start = i
      break
    }
  }

  const tail = systems.slice(start)
  if (!tail.every((message) => Array.isArray(message.source?.sections))) {
    return tail.flatMap((message) => message.content)
  }

  const active = new Map<string, { name: string; order: number; block: ContentBlock }>()
  for (const message of tail) {
    const sections = message.source.sections!
    if (!message.source.reset && !sections.length) continue
    if (message.source.reset) active.clear()
    for (const section of sections) {
      if (section.state === 'retired') {
        active.delete(section.name)
        continue
      }
      const block = message.content[section.contentIndex]
      if (block) active.set(section.name, { name: section.name, order: section.order, block })
    }
  }

  return [...active.values()]
    .sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((entry) => entry.block)
}

export function effectiveSystemText(messages: readonly RequestMessage[]): string {
  return effectiveSystemBlocks(messages)
    .filter(
      (part): part is Extract<ContentBlock, { type: 'text' }> =>
        part.type === 'text' && part.text.length > 0,
    )
    .map((part) => part.text)
    .join('\n\n')
}
