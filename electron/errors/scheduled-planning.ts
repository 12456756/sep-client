import { TimeoutError } from '../common/with-timeout'

export class ScheduledPlanningTimeout extends TimeoutError {
  correctionPending = false

  constructor(timeoutMs: number) {
    super('scheduled-work-planning', timeoutMs)
  }
}
