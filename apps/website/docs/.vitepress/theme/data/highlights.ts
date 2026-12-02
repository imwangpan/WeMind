import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'

export interface HighlightAct {
  id: 'accounts' | 'tasks' | 'commands' | 'local'
  index: string
  kicker: MessageDescriptor
  title: MessageDescriptor
  body: MessageDescriptor
  points: MessageDescriptor[]
  note?: MessageDescriptor
}

export const highlightActs: HighlightAct[] = [
  {
    id: 'accounts',
    index: '02',
    kicker: msg`02 · 多账号`,
    title: msg`多个微信号，一个地方收发`,
    body: msg`工作号、生活号可以同时接进来，各自收消息、各自回复；文字、图片、文件、视频、语音都能收发。消息多时自动控制节奏、补发失败，长回复会整理成文件。`,
    points: [
      msg`每个微信号独立运行，互不打扰`,
      msg`消息多时自动放慢，失败会补发`,
      msg`长回复自动整理成文件`,
    ],
  },
  {
    id: 'tasks',
    index: '03',
    kicker: msg`03 · 不阻塞`,
    title: msg`你继续聊，任务在后台跑`,
    body: msg`复杂的活会自动转到后台；你也可以直接发「任务：…」，一次派几个，让它们同时跑。微信这边继续聊，不用等。`,
    points: [
      msg`自动派发：复杂任务交给后台`,
      msg`手动派发：一句话开新任务`,
      msg`进度、回复、结束都在微信里`,
    ],
  },
  {
    id: 'commands',
    index: '04',
    kicker: msg`04 · 指令与 MCP`,
    title: msg`在微信里指挥，也让 Agent 指挥 WeMind`,
    body: msg`20+ 条微信指令，管会话、任务和 Agent；本机 control MCP 让其它 Agent 查任务、派活、回复、结束。`,
    points: [
      msg`切换 Agent、交接、会话列表、任务列表`,
      msg`外部 Agent 可以查任务、派活、回复、结束`,
      msg`默认只在本机开放，带 Bearer 鉴权`,
    ],
  },
  {
    id: 'local',
    index: '05',
    kicker: msg`05 · 数据安全`,
    title: msg`你的数据，只存在你的设备上`,
    body: msg`WeMind 没有自己的服务器；账号、会话、任务、附件都保存在你的电脑上。代码 MIT 开源，可以自己审计。`,
    points: [msg`不用注册云端账号`, msg`数据目录在你自己的电脑上`, msg`代码开源，随时可查`],
    note: msg`微信消息仍经腾讯 iLink；模型请求会发给对应 Agent 提供商；Windows 凭证明文，建议磁盘加密。`,
  },
]
