import { diagnoseJsonWithBackup, readJsonWithBackup, writeJsonAtomic, type JsonReadDiagnostic } from './atomic-file'
import { ScopePath, type TaskOwnerScope } from './scope-path'
import type { WorkPlan } from '../domain/arrangement-plan'
import { TaskPersistenceError } from './task-store'
import { knowledgeSelectionSchema } from '../../src/shared/knowledge-selection'
import { scheduledOutputRequirementsSchema } from '../../src/shared/scheduled-output-requirements'

export interface WorkPlanStorePort {
  save(scope: TaskOwnerScope, plan: WorkPlan): Promise<void>
  get(scope: TaskOwnerScope, taskId: string, options?: { readOnly?: boolean }): Promise<WorkPlan | null>
  diagnose?(scope: TaskOwnerScope, taskId: string): Promise<JsonReadDiagnostic<WorkPlan>>
}

function parsePlan(value: unknown, scope: TaskOwnerScope, taskId: string): WorkPlan | null {
  if (!value || typeof value !== 'object') return null
  const plan = value as Partial<WorkPlan>
  if (
    (plan.schemaVersion !== 1 && plan.schemaVersion !== 2) || plan.id !== taskId ||
    !plan.owner || plan.owner.memberId !== scope.memberId || plan.owner.enterpriseId !== scope.enterpriseId ||
    !plan.sourceDraftId || typeof plan.sourceDraftRevision !== 'number' ||
    (plan.mode !== 'conversation' && plan.mode !== 'auto' && plan.mode !== 'manual') ||
    typeof plan.title !== 'string' || typeof plan.goal !== 'string' ||
    !Array.isArray(plan.nodes) || !plan.workspace || plan.workspace.mode !== 'shared' ||
    !plan.permissions || typeof plan.planHash !== 'string' || typeof plan.createdAt !== 'number'
  ) return null
  if (plan.knowledge !== undefined && !knowledgeSelectionSchema.safeParse(plan.knowledge).success) return null
  if (plan.nodes.some(node => node.knowledge !== undefined && !knowledgeSelectionSchema.safeParse(node.knowledge).success)) return null
  if (plan.scheduledOrigin?.outputRequirements !== undefined &&
    !scheduledOutputRequirementsSchema.safeParse(plan.scheduledOrigin.outputRequirements).success) return null
  const parsed = structuredClone(plan as WorkPlan)
  if (parsed.conversationFullFileAccess !== true || parsed.mode !== 'conversation' ||
      parsed.permissions.preset !== 'full-local' || parsed.scheduledOrigin) delete parsed.conversationFullFileAccess
  return parsed
}

export class WorkPlanStore implements WorkPlanStorePort {
  private readonly paths: ScopePath

  constructor(userDataDir: string) {
    this.paths = new ScopePath(userDataDir)
  }

  async save(scope: TaskOwnerScope, plan: WorkPlan): Promise<void> {
    try {
      await writeJsonAtomic(this.paths.workPlanFile(scope, plan.id), plan)
    } catch (error) {
      throw new TaskPersistenceError(error instanceof Error ? error.message : 'Work plan could not be persisted.')
    }
  }

  async get(scope: TaskOwnerScope, taskId: string, options?: { readOnly?: boolean }): Promise<WorkPlan | null> {
    if (options?.readOnly) {
      const result = await this.diagnose(scope, taskId)
      return result.state === 'found' ? result.value : null
    }
    return readJsonWithBackup(this.paths.workPlanFile(scope, taskId), value => parsePlan(value, scope, taskId))
  }

  async diagnose(scope: TaskOwnerScope, taskId: string): Promise<JsonReadDiagnostic<WorkPlan>> {
    return diagnoseJsonWithBackup(this.paths.workPlanFile(scope, taskId), value => parsePlan(value, scope, taskId))
  }
}


