import { useWechatState } from '../../features/enterprise/use-wechat-state'
import { WechatMediaButton } from './WechatMediaButton'

export function WechatConversationAttachments({ taskId }: { taskId: string }) {
  const { state } = useWechatState()
  return state.status === 'online' && state.sharedConversation && state.taskId === taskId
    ? <WechatMediaButton taskId={taskId} label="微信附件" /> : null
}
