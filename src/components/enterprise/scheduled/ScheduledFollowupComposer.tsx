import { useState, type ComponentProps } from 'react'
import type { WorkItem } from '../../../features/enterprise/types'
import type { EnterpriseWorkspace } from '../../../features/enterprise/useEnterpriseWorkspace'
import { defaultConversationRunSettings, type RunSettings } from '../../../features/enterprise/run-settings'
import { generalAssistant } from '../../../features/enterprise/general-assistant'
import { useTaskModel } from '../../../features/enterprise/use-task-model'
import { useModelPreference } from '../../workspace/model-preference-scope'
import { ChatArrange } from '../arrange/ChatArrange'

export function ScheduledFollowupComposer({ work, workspace, resultFiles }: {
  work: WorkItem; workspace: EnterpriseWorkspace; resultFiles: NonNullable<ComponentProps<typeof ChatArrange>['resultFiles']>
}) {
  const employees = workspace.myEmployees.filter(item => item.availability !== 'unavailable')
  const assistant = generalAssistant(employees)
  const chatEmployees = [assistant, ...employees].filter(item => item.allowedModels.length)
  const [selectedEmployeeId, setEmployeeId] = useState<string>()
  const employee = chatEmployees.find(item => item.id === (selectedEmployeeId ?? work.currentEmployeeId))
    ?? chatEmployees[0] ?? assistant
  const [settings, setSettings] = useState(() => defaultConversationRunSettings('workspace-edit'))
  const { defaultModelId } = useModelPreference()
  const taskModel = useTaskModel(employee.id, employee.allowedModels, defaultModelId)
  const changeSettings = ({ modelId, knowledge }: Partial<RunSettings>) => {
    if (modelId !== undefined) taskModel.select(modelId)
    if (knowledge) setSettings(current => ({ ...current, knowledge }))
  }
  return <ChatArrange employees={chatEmployees} busy={workspace.busy} employeeId={employee.id}
    onEmployeeChange={setEmployeeId} models={employee.allowedModels} settings={{ ...settings, modelId: taskModel.modelId }}
    onSettingsChange={changeSettings} onChooseFolder={workspace.chooseFolder} attachmentBindingKey={workspace.attachmentScopeKey}
    resultFiles={resultFiles} onStart={(employeeId, text, attachments, session) => {
      taskModel.commit()
      void workspace.startConversation(employeeId, text, {
        scheduledSourceTaskId: work.id, permissions: settings.permissions, modelId: taskModel.modelId, knowledge: settings.knowledge,
        attachmentSessionId: session?.sessionId,
        attachmentRefs: attachments.map(({ attachmentId, sha256 }) => ({ attachmentId, sha256 })),
      })
    }} />
}
