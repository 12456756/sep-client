import type { ScheduledContentEvidence, ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import type { ArrangementNodeExecutionSnapshot } from '../../src/shared/types'
import { scheduledContentChecks } from '../../src/shared/scheduled-assessment'
import { withTimeout } from '../common/with-timeout'
import { readRegisteredDeliveryFile } from '../data/arrangement-delivery-files'

const maxFileBytes = 256 * 1024
const verificationBudgetMs = 1000

export async function readScheduledContentEvidence(run: ScheduledOccurrence, nodes: ArrangementNodeExecutionSnapshot[],
  workspace: string, taskDirectory: string): Promise<ScheduledContentEvidence[] | undefined> {
  const checks = scheduledContentChecks(run, { nodes })
  if (!checks.length) return
  const abort = new AbortController()
  const evidence: ScheduledContentEvidence[] = []
  try {
    await withTimeout((async () => {
      for (const { nodeId, file } of checks) {
        if (abort.signal.aborted) break
        if (file.sourceArtifact || file.size > maxFileBytes) continue
        try {
          const { bytes } = await readRegisteredDeliveryFile(workspace, file, taskDirectory, abort.signal, maxFileBytes)
          if (bytes.length > maxFileBytes) continue
          const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
          if (Array.isArray(value) && value.every(entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry))) {
            evidence.push({ kind: 'json-record-count', nodeId, deliverableId: file.id, nodeRunId: file.nodeRunId, sha256: file.sha256, count: value.length })
          }
        } catch { /* An unavailable file cannot supply content evidence. */ }
      }
    })(), verificationBudgetMs, 'scheduled-content-verification')
  } catch { /* The scheduler does not wait beyond the optional verification budget. */ }
  finally { abort.abort() }
  return evidence.length ? [...evidence] : undefined
}
