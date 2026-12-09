import { CalendarClock, History, Pencil, Plus, Trash2 } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import type { WorkItem } from '../../../features/enterprise/types'
import type { EnterpriseWorkspace } from '../../../features/enterprise/useEnterpriseWorkspace'
import type { ScheduledTasksModel } from '../../../features/enterprise/use-scheduled-tasks'
import {
  MAX_SCHEDULED_OUTPUT_REQUIREMENTS, scheduledOutputRequirementsSchema, supportsScheduledOutputRequirement,
  type ScheduledOutputRequirement,
} from '../../../shared/scheduled-output-requirements'
import type { ScheduledFollowup } from '../../../shared/scheduled-output-requirements'
import type { ScheduledDefinition } from '../../../shared/scheduled-tasks'
import { scheduledRunRecordedAt } from '../../../shared/scheduled-task-state'
import { scheduledHistoryRoute, scheduledTaskRestrictions, scheduleTime } from '../../../features/enterprise/scheduled-task-model'
import { ownsScheduledDefinition } from '../../../shared/scheduled-creation'
import { useOperationFeedback } from '../../feedback/use-operation-feedback'
const ScheduledTaskEditor = lazy(() => import('./ScheduledTaskEditor').then(module => ({ default: module.ScheduledTaskEditor })))
const WorkScheduleDialog = lazy(() => import('./WorkScheduleDialog').then(module => ({ default: module.WorkScheduleDialog })))

export function ScheduledFollowupSource({ source, schedule, fallbackTitle, workspace, children }: {
  source: ScheduledFollowup; schedule: ScheduledTasksModel; fallbackTitle?: string; workspace: EnterpriseWorkspace; children?: ReactNode
}) {
  const data = schedule.data
  const run = data?.occurrences.find(item => item.id === source.occurrenceId &&
    item.definitionId === source.definitionId && item.taskId === source.taskId)
  const definition = data?.definitions.find(item => item.id === source.definitionId)
  const runs = data?.occurrences.filter(item => item.definitionId === source.definitionId) ?? []
  const command = schedule.taskCommands.get(source.definitionId)
  const { editReason } = scheduledTaskRestrictions(runs, command?.pending ? command.action : undefined)
  const creationOwnsDefinition = data?.creations?.some(item => ownsScheduledDefinition(item, source.definitionId))
  const disabledReason = creationOwnsDefinition ? '任务正在创建中。' : editReason
  const [editing, setEditing] = useState(false)
  const [savedRevision, setSavedRevision] = useState<number | null>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const historyButton = useRef<HTMLButtonElement>(null)
  const restoreFocus = () => (editButton.current && !editButton.current.disabled ? editButton.current : historyButton.current)?.focus({ preventScroll: true })
  const close = () => setEditing(false)
  const saved = (item: ScheduledDefinition) => {
    setSavedRevision(item.revision)
    close()
    void schedule.refresh()
  }
  const configure = () => workspace.navigate({ name: 'scheduled', taskId: source.definitionId, view: 'configuration' })
  const awaitingEnable = savedRevision !== null && definition && !definition.deleted && !definition.enabled && definition.revision >= savedRevision
  return <div className="ent-scheduled-followup-source" role="group" aria-label="定时任务来源">
    <div className="ent-scheduled-followup-identity">
      <CalendarClock size={15} aria-hidden />
      <strong title={run?.input.name ?? definition?.input.name ?? fallbackTitle}>{run?.input.name ?? definition?.input.name ?? fallbackTitle ?? '定时任务'}</strong>
      {run && <time dateTime={new Date(scheduledRunRecordedAt(run)).toISOString()} title={run.input.timezone}>{scheduleTime(scheduledRunRecordedAt(run), run.input.timezone)}</time>}
    </div>
    <div className="ent-scheduled-followup-toolbar">
      <button ref={historyButton} type="button" className="ent-btn sm ghost" aria-label="查看本次执行记录" onClick={() => workspace.navigate(scheduledHistoryRoute(source))}>
        <History size={15} aria-hidden />执行记录
      </button>
      {definition && !definition.deleted && <button ref={editButton} type="button" className="ent-btn sm ghost" aria-haspopup="dialog"
        disabled={Boolean(disabledReason)} title={disabledReason} onClick={() => setEditing(true)}><Pencil size={14} aria-hidden />编辑任务</button>}
      {children}
      {awaitingEnable && <button type="button" className="ent-btn sm ghost" onClick={configure}>已保存，待确认启用</button>}
    </div>
    {editing && definition && !definition.deleted && <Suspense fallback={null}>{definition.plan?.kind === 'arrangement' && definition.plan.source
      ? <WorkScheduleDialog key={definition.id} definition={definition} scopeKey={workspace.attachmentScopeKey} onClose={close}
        onCreated={saved} restoreFocus={restoreFocus} />
      : <ScheduledTaskEditor key={definition.id} definition={definition} workspace={workspace} model={schedule} onClose={close}
        onSaved={saved} restoreFocus={restoreFocus} />}</Suspense>}
  </div>
}

const ruleLabels = { 'text-contains': '包含文字', 'xlsx-sheet': '包含工作表', 'xlsx-header': '包含列名' } as const
type RuleKind = keyof typeof ruleLabels
type RuleTarget = { nodeId: string; deliverableId: string; fileName: string; format: string }
type RuleDraft = { key: number; nodeId: string; deliverableId: string; kind: RuleKind; value: string; sheet?: string }

function ruleTargets(definition: ScheduledDefinition): RuleTarget[] {
  const plan = definition.plan
  if (!plan) return []
  const nodes = plan.kind === 'arrangement' ? plan.nodes : [{ id: 'employee-work', deliverables: plan.deliverables }]
  return nodes.flatMap(node => (node.deliverables ?? []).flatMap(file => !file.contentPolicy && (!file.artifact || file.artifact.source === 'workspace') && Object.keys(ruleLabels).some(kind =>
    supportsScheduledOutputRequirement(kind as RuleKind, file.format))
    ? [{ nodeId: node.id, deliverableId: file.id, fileName: file.name, format: file.format }] : []))
}

function suggestedRules(text: string, targets: RuleTarget[]): ScheduledOutputRequirement[] {
  const xlsx = targets.filter(target => target.format.toLowerCase() === 'xlsx')
  const plain = targets.filter(target => supportsScheduledOutputRequirement('text-contains', target.format))
  const rules: ScheduledOutputRequirement[] = []
  if (xlsx.length === 1) {
    const { nodeId, deliverableId } = xlsx[0]!
    const sheet = /(?:新建|新增|添加)[“「『"]([^”」』"]{1,31})[”」』"](?:工作表|表)|(?:把|将)([\p{L}\p{N}_ -]{1,22})(?:区)?单独(?:列|做)(?:出)?一张(?:工作)?表/u.exec(text)
    const header = /(?:加上?|增加|添加|新增)(?:一)?列(?:[“「『"]([^”」』"]{1,31})[”」』"]|([\p{L}\p{N}_-]{1,16})|[ \t]+([\p{L}\p{N}_-]{1,16}))/u.exec(text)
    const sheetName = sheet?.[1] ?? sheet?.[2]
    const headerName = header?.[1] ?? header?.[2] ?? header?.[3]
    if (sheetName) rules.push({ kind: 'xlsx-sheet', nodeId, deliverableId, value: sheetName })
    if (headerName) rules.push({ kind: 'xlsx-header', nodeId, deliverableId, value: headerName, ...(sheetName ? { sheet: sheetName } : {}) })
  }
  if (plain.length === 1) {
    const { nodeId, deliverableId } = plain[0]!
    const textMatch = /(?:包含|保留|写入)[“「『"]([^”」』"]{1,160})[”」』"]/u.exec(text)
    if (textMatch?.[1]) rules.push({ kind: 'text-contains', nodeId, deliverableId, value: textMatch[1] })
  }
  const parsed = scheduledOutputRequirementsSchema.safeParse(rules)
  return parsed.success ? parsed.data : []
}

function sameRequirement(left: ScheduledOutputRequirement, right: ScheduledOutputRequirement) {
  return left.kind === right.kind && left.nodeId === right.nodeId && left.deliverableId === right.deliverableId &&
    left.value === right.value && (left.kind !== 'xlsx-header' || (right.kind === 'xlsx-header' && left.sheet === right.sheet))
}

export function ScheduledFollowupRequirements({ work, workspace, schedule }: { work: WorkItem; workspace: EnterpriseWorkspace; schedule: ScheduledTasksModel }) {
  const source = work.scheduledFollowup!
  const definition = schedule.data?.definitions.find(item => item.id === source.definitionId && !item.deleted)
  const targets = definition ? ruleTargets(definition) : []
  const [draft, setDraft] = useState<{ revision: number; requirementsRevision: number; rules: RuleDraft[] } | null>(null)
  const [pending, setPending] = useState(false)
  const [saved, setSaved] = useState(false)
  const submitting = useRef(false)
  const sequence = useRef(0)
  const formRef = useRef<HTMLFormElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const { capture } = useOperationFeedback(`${workspace.attachmentScopeKey}:${work.id}`)
  const keyOf = (target: Pick<RuleTarget, 'nodeId' | 'deliverableId'>) => JSON.stringify([target.nodeId, target.deliverableId])
  const newRule = (target: RuleTarget): RuleDraft => ({ key: ++sequence.current, nodeId: target.nodeId,
    deliverableId: target.deliverableId, kind: target.format.toLowerCase() === 'xlsx' ? 'xlsx-sheet' : 'text-contains', value: '' })
  const begin = () => {
    if (!definition || !targets.length) return
    const existing = definition.outputRequirements ?? []
    let suggestions: ScheduledOutputRequirement[] = []
    for (let index = work.messages.length - 1; index >= 0; index--) {
      const message = work.messages[index]!
      if (message.role !== 'user') continue
      suggestions = suggestedRules(message.content, targets)
      if (suggestions.length) break
    }
    suggestions = suggestions.filter(candidate => !existing.some(rule => sameRequirement(rule, candidate)))
    const rules = [...existing, ...suggestions].slice(0, MAX_SCHEDULED_OUTPUT_REQUIREMENTS)
    setDraft({ revision: definition.revision, requirementsRevision: definition.outputRequirementsRevision ?? 0,
      rules: rules.length ? rules.map(rule => ({ ...rule, key: ++sequence.current })) : [newRule(targets[0]!)] })
    setSaved(false)
  }
  const editing = !!draft
  const stale = !!draft && (!definition || definition.revision !== draft.revision ||
    (definition.outputRequirementsRevision ?? 0) !== draft.requirementsRevision)
  useEffect(() => { if (editing) formRef.current?.querySelector<HTMLElement>('select, input')?.focus() }, [editing])
  const replace = (key: number, update: Partial<RuleDraft>) => {
    setDraft(current => current ? { ...current, rules: current.rules.map(rule => rule.key === key ? { ...rule, ...update } : rule) } : current)
  }
  const closeEditor = () => { setDraft(null); trigger.current?.focus() }
  const parsed = draft && scheduledOutputRequirementsSchema.safeParse(draft.rules.map(rule => ({
    nodeId: rule.nodeId, deliverableId: rule.deliverableId, kind: rule.kind, value: rule.value,
    ...(rule.kind === 'xlsx-header' && rule.sheet?.trim() ? { sheet: rule.sheet } : {}),
  })))
  const apply = async () => {
    if (submitting.current || !draft || stale || !parsed?.success) return
    const notice = capture()
    submitting.current = true
    setPending(true)
    try {
      const result = await schedule.applyOutputRequirements({ conversationTaskId: work.id, expectedRevision: draft.revision,
        expectedRequirementsRevision: draft.requirementsRevision, requirements: parsed.data })
      if (!notice.isCurrent()) return
      if (!result.success) {
        notice.show(result.error?.message ?? '保存产出要求失败，请重试。')
        void schedule.refresh()
        return
      }
      closeEditor()
      setSaved(true)
    } catch (error) {
      notice.fail(error, 'create')
    } finally {
      submitting.current = false
      if (notice.isCurrent()) setPending(false)
    }
  }
  return <section className="ent-scheduled-followup" aria-label="定时任务来源和产出要求">
    <ScheduledFollowupSource source={source} schedule={schedule} workspace={workspace}
      fallbackTitle={workspace.works.find(item => item.id === source.taskId)?.title}>
      {!!targets.length && <button ref={trigger} type="button" className="ent-btn sm ghost" aria-expanded={editing} onClick={() => { if (!draft) begin() }}>应用到以后每次执行</button>}
      {saved ? <span className="ent-hint" role="status">产出要求已保存</span> : null}
    </ScheduledFollowupSource>
    {draft ? <form ref={formRef} className="ent-scheduled-followup-form" onSubmit={event => { event.preventDefault(); void apply() }}>
      {draft.rules.map(rule => {
        const target = targets.find(candidate => keyOf(candidate) === keyOf(rule))
        const kinds = (Object.keys(ruleLabels) as RuleKind[]).filter(kind => target && supportsScheduledOutputRequirement(kind, target.format))
        return <div key={rule.key} className="ent-scheduled-requirement-row">
          <select aria-label="交付物" disabled={pending} value={keyOf(rule)} onChange={event => {
            const next = targets.find(candidate => keyOf(candidate) === event.target.value)
            if (next) replace(rule.key, { nodeId: next.nodeId, deliverableId: next.deliverableId, sheet: undefined,
              kind: supportsScheduledOutputRequirement(rule.kind, next.format) ? rule.kind : next.format.toLowerCase() === 'xlsx' ? 'xlsx-sheet' : 'text-contains' })
          }}>
            {!target && <option value={keyOf(rule)} disabled>原交付物已变更</option>}
            {targets.map(candidate => <option key={keyOf(candidate)} value={keyOf(candidate)}>{candidate.fileName}</option>)}
          </select>
          <select aria-label="核对类型" disabled={pending} value={rule.kind} onChange={event => replace(rule.key, { kind: event.target.value as RuleKind })}>
            {kinds.map(kind => <option key={kind} value={kind}>{ruleLabels[kind]}</option>)}
          </select>
          <input aria-label={ruleLabels[rule.kind]} placeholder={ruleLabels[rule.kind]} maxLength={160} disabled={pending}
            value={rule.value} onChange={event => replace(rule.key, { value: event.target.value })} />
          {rule.kind === 'xlsx-header' && <input aria-label="工作表名称" placeholder="工作表名称（默认第一张可见表）" maxLength={31} disabled={pending}
            value={rule.sheet ?? ''} onChange={event => replace(rule.key, { sheet: event.target.value })} />}
          <button type="button" className="ent-icon-btn" aria-label="删除这条要求" disabled={pending} onClick={() => setDraft(current =>
            current ? { ...current, rules: current.rules.filter(item => item.key !== rule.key) } : current)}><Trash2 size={15} aria-hidden /></button>
        </div>
      })}
      <div className="ent-scheduled-followup-actions">
        {stale && <button type="button" className="ent-btn sm" disabled={pending || !targets.length} onClick={begin}>重新载入最新要求</button>}
        <button type="button" className="ent-btn sm ghost" disabled={pending || !targets.length || draft.rules.length >= MAX_SCHEDULED_OUTPUT_REQUIREMENTS}
          onClick={() => setDraft({ ...draft, rules: [...draft.rules, newRule(targets[0]!)] })}><Plus size={15} aria-hidden />添加要求</button>
        <button type="button" className="ent-btn sm ghost" disabled={pending} onClick={closeEditor}>取消</button>
        <button type="submit" className="ent-btn sm primary" disabled={pending || stale || !parsed?.success || draft.rules.some(rule =>
          !targets.some(target => keyOf(target) === keyOf(rule)))}>{pending ? '正在保存…' : '确认应用'}</button>
      </div>
    </form> : null}
  </section>
}
