import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'

export interface StoryAct {
  id: string
  kicker: MessageDescriptor
  title: MessageDescriptor
  body: MessageDescriptor
}

export const storyActs: StoryAct[] = [
  {
    id: 'send',
    kicker: msg`第一步 · 说一句`,
    title: msg`在微信里说一句`,
    body: msg`像平时聊天一样发出去就行。不用开终端，也不用另装 App。`,
  },
  {
    id: 'receive',
    kicker: msg`第二步 · 消息到了`,
    title: msg`WeMind 收到消息`,
    body: msg`文字、图片、文件、语音都能收。消息会留在你自己的电脑上，WeMind 不中转。`,
  },
  {
    id: 'switch',
    kicker: msg`第三步 · 换个 Agent`,
    title: msg`换一个 Agent 接手`,
    body: msg`Claude Code 用着顺手就继续用；想换 Codex、Gemini 这些，发条消息就行。微信还是这个微信。`,
  },
  {
    id: 'work',
    kicker: msg`第四步 · 开始干活`,
    title: msg`Agent 开始干活`,
    body: msg`它会读文件、跑命令、查资料。任务长也没关系，可以交给另一个 Agent 慢慢做，进度会回到微信。`,
  },
  {
    id: 'reply',
    kicker: msg`第五步 · 回微信`,
    title: msg`在微信里看结果`,
    body: msg`做完的总结、图片、文件、视频，会直接发回微信。不用切回终端，也不用再开一个 App。`,
  },
]
