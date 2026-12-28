import { isAbsolute, join, resolve, basename } from 'node:path'
import { nameSchema } from './schemas.ts'

export class Paths {
  readonly user: string

  constructor(user: string) {
    if (!isAbsolute(user)) throw new Error('破甲模式用户目录必须是绝对路径')
    this.user = resolve(user)
  }

  config(): string {
    return join(this.user, 'config.json')
  }

  prompts(): string {
    return join(this.user, 'prompts')
  }

  newPrompt(name: string): string {
    nameSchema.parse(name)
    if (name.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
      throw new Error('name 不能用作跨平台文件名，请换一个短标识')
    }
    const file = name + '.md'
    if (basename(file) !== file) throw new Error('无效文件名')
    return join(this.prompts(), file)
  }

  locks(): string[] {
    return [this.user]
  }
}
