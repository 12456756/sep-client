import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { WorkItem } from './types'
import type { WorkRecordFilterState } from './work-record-filters'
import { parsePageSizeChoice, type PageSizeChoice } from './page-size-choice'

const PAGE_SIZE_KEY = 'sep.work-list.page-size'

function readPageSizeChoice(): PageSizeChoice {
  try {
    const saved = window.localStorage.getItem(PAGE_SIZE_KEY)
    return parsePageSizeChoice(saved) ?? 'auto'
  } catch { return 'auto' }
}

export interface WorkListPagination {
  listRef: RefObject<HTMLDivElement>
  page: number
  pageSize: number
  pageSizeChoice: PageSizeChoice
  onPageSizeChange: (value: string) => void
  pageCount: number
  total: number
  onPageChange: (page: number) => void
}

interface PaginationContext {
  pageSize: number
  filterKey: string
  selection: string | null
  listOpen: boolean
  discussionAt: number
}

export function resolveWorkListPage(previous: PaginationContext & { page: number }, current: PaginationContext, selectedIndex: number, pageCount: number): number {
  let page = previous.page
  if (previous.filterKey !== current.filterKey) page = 1
  else if (current.selection !== null && (previous.selection !== current.selection || (!previous.listOpen && current.listOpen)
    || current.discussionAt > previous.discussionAt)) page = Math.floor(selectedIndex / current.pageSize) + 1
  else if (previous.pageSize !== current.pageSize) {
    const start = (previous.page - 1) * previous.pageSize
    const anchor = selectedIndex >= start && selectedIndex < start + previous.pageSize ? selectedIndex : start
    page = Math.floor(anchor / current.pageSize) + 1
  }
  return Math.max(1, Math.min(page, pageCount))
}

export function useWorkListPagination(records: WorkItem[], filters: WorkRecordFilterState, selectedWorkId: string | null, listOpen: boolean): WorkListPagination & { records: WorkItem[] } {
  const listRef = useRef<HTMLDivElement>(null)
  const [autoPageSize, setAutoPageSize] = useState(5)
  const [pageSizeChoice, setPageSizeChoice] = useState(readPageSizeChoice)
  const pageSize = pageSizeChoice === 'auto' ? autoPageSize : Number(pageSizeChoice)
  const filterKey = JSON.stringify([filters.bucket, filters.workType, filters.search])
  const selectedIndex = records.findIndex(work => work.id === selectedWorkId)
  const selection = selectedIndex < 0 ? null : selectedWorkId
  const discussionAt = records[selectedIndex]?.lastArrangementDiscussionAt ?? 0
  const context = { pageSize, filterKey, selection, listOpen, discussionAt }
  const [state, setState] = useState({ ...context, page: Math.floor(Math.max(0, selectedIndex) / pageSize) + 1 })
  const pageCount = Math.max(1, Math.ceil(records.length / pageSize))
  const page = resolveWorkListPage(state, context, selectedIndex, pageCount)
  if (page !== state.page || state.pageSize !== pageSize || state.filterKey !== filterKey || state.selection !== selection || state.listOpen !== listOpen || state.discussionAt !== discussionAt) {
    setState({ ...context, page })
  }
  const visibleRecords = records.slice((page - 1) * pageSize, page * pageSize)
  const firstKey = visibleRecords[0]?.recordKey ?? visibleRecords[0]?.id

  useLayoutEffect(() => {
    const list = listRef.current
    const row = list?.querySelector<HTMLElement>('.ent-work-row-wrap')
    if (!list || !row) return
    const measure = () => {
      // Both rectangles include the same display scale; the footer is outside the list.
      const height = list.getBoundingClientRect().height
      const rowHeight = row.getBoundingClientRect().height
      if (height > 0 && rowHeight > 0) setAutoPageSize(Math.max(1, Math.floor(height / rowHeight)))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    observer.observe(row)
    return () => observer.disconnect()
  }, [listOpen, firstKey])

  useLayoutEffect(() => { if (listRef.current) listRef.current.scrollTop = 0 }, [page, pageSize, filterKey])

  return {
    listRef, page, pageSize, pageCount, total: records.length, records: visibleRecords,
    pageSizeChoice,
    onPageSizeChange: value => {
      const choice = parsePageSizeChoice(value)
      if (!choice) return
      setPageSizeChoice(choice)
      try { window.localStorage.setItem(PAGE_SIZE_KEY, choice) } catch { /* Keep the selection in memory when storage is unavailable. */ }
    },
    onPageChange: next => setState(current => ({ ...current, page: Math.max(1, Math.min(next, pageCount)) })),
  }
}
