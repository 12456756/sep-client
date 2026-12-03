export interface FeedbackNotice {
  message: string
  tone: 'error' | 'warning' | 'success'
  key?: string
  once?: boolean
}

type ConfirmationAction = (value: string, checked: boolean) => Promise<{ success: boolean; message?: string }>

interface FeedbackReview {
  factsTitle: string
  facts: readonly { label: string; value: string }[]
  detailsTitle: string
  sections: readonly { title: string; text: string }[]
}

export interface FeedbackConfirmation {
  title?: string
  message: string
  actionLabel: string
  busyLabel: string
  key?: string
  input?: { label: string; value: string; maxLength: number; placeholder?: string }
  validate?: (value: string) => string | null
  onConfirm?: ConfirmationAction
  alternate?: { label: string; busyLabel: string; onConfirm: ConfirmationAction }
  checkboxLabel?: string
  checkboxRequired?: boolean
  cancelLabel?: string
  cancelPlacement?: 'corner' | 'footer'
  review?: FeedbackReview
}

export interface FeedbackItem {
  id: number
  key: string
  message: string
  title?: string
  tone: FeedbackNotice['tone'] | 'confirm'
  busy: boolean
  actionLabel?: string
  busyLabel?: string
  cancelLabel?: string
  cancelPlacement?: FeedbackConfirmation['cancelPlacement']
  input?: FeedbackConfirmation['input']
  alternateLabel?: string
  alternateBusyLabel?: string
  activeAction?: 'primary' | 'alternate'
  checkbox?: { label: string; checked: boolean }
  checkboxRequired?: boolean
  validationMessage?: string
  review?: FeedbackReview
}

export function isFeedbackConfirmationBlocked(item: FeedbackItem): boolean {
  return item.busy || (item.checkboxRequired === true && item.checkbox?.checked !== true)
}

interface Entry {
  item: FeedbackItem
  confirmation?: FeedbackConfirmation
  resolve?: (accepted: boolean) => void
  promise?: Promise<boolean>
}

export class FeedbackController {
  private queue: Entry[] = []
  private listeners = new Set<() => void>()
  private nextId = 0
  private revision = 0
  private shown = new Set<string>()

  getSnapshot = (): FeedbackItem | null => this.queue[0]?.item ?? null
  getRevision = (): number => this.revision
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private emit(): void { this.listeners.forEach(listener => listener()) }

  show = (notice: FeedbackNotice): void => {
    const key = notice.key ?? `${notice.tone}:${notice.message}`
    if (notice.once && this.shown.has(key)) return
    if (this.queue.some(entry => entry.item.key === key)) return
    if (notice.once) this.shown.add(key)
    this.queue.push({ item: { ...notice, key, id: ++this.nextId, busy: false } })
    this.emit()
  }

  confirm = (confirmation: FeedbackConfirmation): Promise<boolean> => {
    const key = confirmation.key ?? `confirm:${confirmation.message}`
    const existing = this.queue.find(entry => entry.item.key === key)
    if (existing?.promise) return existing.promise
    let resolve!: (accepted: boolean) => void
    const promise = new Promise<boolean>(settle => { resolve = settle })
    this.queue.push({
      item: { id: ++this.nextId, key, message: confirmation.message, title: confirmation.title,
        tone: 'confirm', busy: false, actionLabel: confirmation.actionLabel, busyLabel: confirmation.busyLabel,
        cancelLabel: confirmation.cancelLabel, cancelPlacement: confirmation.cancelPlacement, review: confirmation.review,
        input: confirmation.input ? { ...confirmation.input } : undefined,
        alternateLabel: confirmation.alternate?.label, alternateBusyLabel: confirmation.alternate?.busyLabel,
        checkboxRequired: confirmation.checkboxRequired,
        checkbox: confirmation.checkboxLabel ? { label: confirmation.checkboxLabel, checked: false } : undefined },
      confirmation, promise, resolve,
    })
    this.emit()
    return promise
  }

  ask = (input: Pick<FeedbackConfirmation, 'title' | 'message' | 'actionLabel' | 'key' | 'alternate' | 'review' | 'cancelLabel'> & { signal?: AbortSignal }): Promise<boolean> => {
    const { signal, ...confirmation } = input
    const promise = this.confirm({ ...confirmation, busyLabel: input.actionLabel })
    const entry = this.queue.find(item => item.promise === promise)
    const cancel = () => {
      if (!entry || !this.queue.includes(entry)) return
      this.queue = this.queue.filter(item => item !== entry)
      entry.resolve?.(false)
      this.emit()
    }
    if (signal?.aborted) cancel()
    else signal?.addEventListener('abort', cancel, { once: true })
    return promise.finally(() => signal?.removeEventListener('abort', cancel))
  }

  dismiss = (id: number): void => {
    const entry = this.queue[0]
    if (!entry || entry.item.id !== id || entry.item.busy) return
    this.queue.shift()
    entry.resolve?.(false)
    this.emit()
  }

  setInput = (id: number, value: string): void => {
    const entry = this.queue[0]
    if (!entry || entry.item.id !== id || entry.item.busy || !entry.item.input) return
    entry.item = { ...entry.item, validationMessage: undefined, input: { ...entry.item.input, value: value.slice(0, entry.item.input.maxLength) } }
    this.emit()
  }

  setChecked = (id: number, checked: boolean): void => {
    const entry = this.queue[0]
    if (!entry || entry.item.id !== id || entry.item.busy || !entry.item.checkbox) return
    entry.item = { ...entry.item, checkbox: { ...entry.item.checkbox, checked } }
    this.emit()
  }

  accept = async (id: number, action: 'primary' | 'alternate' = 'primary'): Promise<void> => {
    const entry = this.queue[0]
    if (!entry || entry.item.id !== id || !entry.confirmation || isFeedbackConfirmationBlocked(entry.item)) return
    if (action === 'alternate' && !entry.confirmation.alternate) return
    const run = action === 'alternate' ? entry.confirmation.alternate?.onConfirm : entry.confirmation.onConfirm
    const value = entry.item.input?.value ?? ''
    const validationMessage = entry.confirmation.validate?.(value)
    if (validationMessage) {
      entry.item = { ...entry.item, validationMessage }
      this.emit()
      return
    }
    if (!run) {
      this.queue.shift()
      entry.resolve?.(true)
      this.emit()
      return
    }
    entry.item = { ...entry.item, busy: true, activeAction: action }
    this.emit()
    let result: { success: boolean; message?: string }
    try { result = await run(value, entry.item.checkbox?.checked ?? false) }
    catch { result = { success: false, message: '操作未能完成，客户端没有取得具体原因，请重试；持续失败请联系平台管理员。' } }
    // A cleared session owns neither this response nor its confirmation promise.
    if (this.queue[0] !== entry) return
    entry.resolve?.(result.success)
    entry.resolve = undefined
    entry.confirmation = undefined
    if (result.success && !result.message) this.queue.shift()
    else entry.item = { id, key: entry.item.key, message: result.message || '操作未能完成，客户端没有取得具体原因，请重试；持续失败请联系平台管理员。', tone: result.success ? 'success' : 'error', busy: false }
    this.emit()
  }

  clear = (): void => {
    this.revision++
    const previous = this.queue
    this.queue = []
    this.shown.clear()
    previous.forEach(entry => entry.resolve?.(false))
    this.emit()
  }
}
