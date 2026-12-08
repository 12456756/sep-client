/** @jsxRuntime automatic */
import { createContext, useContext } from 'react'
import { z } from 'zod'
import type { ToolAuthorizationRequest } from '../../shared/types'

export const isInlineFileApproval = (tool: string) => tool === 'file_select_original'
export const InlineFileApprovals = createContext<{ requests: ToolAuthorizationRequest[]; resolve(id: string, approved: boolean): void } | null>(null)
const requestInput = z.object({ path: z.string().min(1) })

export function InlineFileApproval({ taskId }: { taskId: string }) {
  const queue = useContext(InlineFileApprovals)
  if (!queue) return null
  return queue.requests.filter(request => request.taskId === taskId && isInlineFileApproval(request.toolName)).map(request => {
    const input = requestInput.safeParse(request.input)
    if (!input.success) return null
    return <section className="ent-wk-file-approval" key={request.requestId} aria-label="文件操作审批">
      <strong role="status">等待审批</strong>
      <p>请选择要访问的原文件：<bdi>{input.data.path}</bdi></p>
      <div className="ent-wk-file-actions">
        <button type="button" className="ent-btn sm" onClick={() => queue.resolve(request.requestId, false)}>拒绝</button>
        <button type="button" className="ent-btn sm primary" onClick={() => queue.resolve(request.requestId, true)}>选择原文件</button>
      </div>
    </section>
  })
}
