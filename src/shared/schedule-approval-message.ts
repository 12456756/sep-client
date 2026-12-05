import { formatScheduleLocalTime } from './scheduled-creation'
import { DELETE_SCHEDULED_TASK_TOOL, scheduleActionApprovalSchema, scheduleManagementApprovalSchema, SCHEDULE_MANAGEMENT_TOOLS, SCHEDULE_READ_TOOLS, UPDATE_SCHEDULED_TASK_TOOL,
  type ScheduleActionApproval } from './scheduled-management'
import type { RecurrenceRule } from './scheduled-tasks'

export function scheduleApprovalTime(timestamp: number, timezone: string): string {
  return `${formatScheduleLocalTime(timestamp, timezone)}（${timezone === 'Asia/Shanghai' ? '北京时间' : timezone}）`
}

export function scheduleCronLabel(expression: string): string {
  const [minute, hour, day, month, weekday] = expression.trim().split(/\s+/)
  if (month === '*') {
    if (day === '*' && weekday === '*' && minute === '*' && hour === '*') return '每分钟'
    if (minute !== undefined && /^(?:[0-5]?\d)$/.test(minute)) {
      if (day === '*' && weekday === '*' && hour === '*') return `每小时第 ${Number(minute)} 分钟`
      if (hour !== undefined && /^(?:[01]?\d|2[0-3])$/.test(hour)) {
        const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`
        if (day === '*' && weekday === '*') return `每天 ${time}`
        if (day === '*' && (weekday === '1-5' || weekday === '1,2,3,4,5')) return `周一至周五 ${time}`
        if (day === '*' && weekday && /^[0-7](?:,[0-7])*$/.test(weekday)) {
          const days = [...new Set(weekday.split(',').map(value => Number(value) % 7))]
          return `${days.map(value => `周${'日一二三四五六'[value]}`).join('、')} ${time}`
        }
        if (weekday === '*' && day && /^(?:0?[1-9]|[12]\d|3[01])$/.test(day)) return `每月 ${Number(day)} 日 ${time}`
      }
    }
  }
  return `自定义（Cron：${expression}）`
}

export function scheduleRecurrenceLabel(rule?: RecurrenceRule): string {
  if (!rule || rule.frequency === 'once') return '仅执行一次'
  if (rule.frequency === 'cron') return scheduleCronLabel(rule.expression)
  const unit = { daily: '天', weekly: '周', monthly: '月' }[rule.frequency]
  return rule.interval === 1 ? `每${unit}执行` : `每 ${rule.interval} ${unit}执行`
}

export function scheduleManagementApprovalMessage(toolName: string, input: unknown): ScheduleActionApproval | undefined {
  if (!SCHEDULE_MANAGEMENT_TOOLS.some(name => name === toolName) || SCHEDULE_READ_TOOLS.has(toolName)) return undefined
  const action = scheduleActionApprovalSchema.safeParse(input)
  if (action.success) return action.data
  if (toolName !== UPDATE_SCHEDULED_TASK_TOOL && toolName !== DELETE_SCHEDULED_TASK_TOOL) return undefined
  const parsed = scheduleManagementApprovalSchema.safeParse(input)
  if (!parsed.success) return undefined
  const { title, nextRunAt, timezone, enabled, newTitle, newTime, newGoal, delivery } = parsed.data
  const currentTime = nextRunAt === null ? '' : `\n当前下次执行：${scheduleApprovalTime(nextRunAt, timezone)}。`
  if (toolName === DELETE_SCHEDULED_TASK_TOOL) return { label: '删除',
    message: `删除定时任务「${title}」？${currentTime}\n\n删除后不再触发，保留历史执行记录和产出文件。` }
  if (!newTitle && !newTime && !newGoal) return undefined
  let message = `修改定时任务「${title}」？${currentTime}`
  if (newTitle) message += `\n新名称：${newTitle}`
  if (newTime) {
    message += `\n${enabled ? '更新后下次执行' : '新的计划时间'}：${scheduleApprovalTime(newTime.firstRunAt, timezone)}。`
    message += `\n重复规则：${scheduleRecurrenceLabel(newTime.recurrence)}。`
  }
  if (!enabled) message += '\n此任务当前未启用，修改不会启用它。'
  if (delivery) message += `\n投递：${delivery}`
  if (newGoal) message += `\n\n确认后将根据以下完整工作目标重新生成执行计划；生成失败则保留原任务。\n\n新工作目标：\n${newGoal}`
  return { label: '保存修改', message }
}
