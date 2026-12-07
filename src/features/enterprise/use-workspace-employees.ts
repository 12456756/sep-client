import { useCallback, useEffect, useMemo, useState } from 'react';
import type { EmployeeStatus, LoginData, Subscription } from '../../shared/types';
import type { PlatformEmployeeCatalogEntry } from '../../shared/platform-supplement-contracts';
import { useOperationFeedback } from '../../components/feedback/use-operation-feedback';
import { operationFailure, type FeedbackOperation } from '../../shared/arrangement-feedback';
import { listUnsubscribedEmployees } from './home-view-model';

export interface EmployeeLoadState {
  loading: boolean;
  error: string | null;
  retry: () => void;
}

export interface UnsubscribedEmployeeStat extends EmployeeLoadState {
  entries: readonly PlatformEmployeeCatalogEntry[] | null;
}

interface ResourceState<T> {
  session: LoginData;
  items: T[];
  loading: boolean;
  error: string | null;
}

interface EmployeeResource<T> extends EmployeeLoadState {
  items: T[];
}

const loadSubscriptions = () => window.electronAPI.getSubscriptions();
const loadStatuses = () => window.electronAPI.getEmployeeStatus();
const loadPlatformCatalog = async () => {
  const result = await window.electronAPI.getPlatformEmployeeCatalog();
  return result.success && !result.data ? { success: false } : result;
};

function useEmployeeResource<T>(session: LoginData | null, load: () => Promise<{ success: boolean; data?: T[]; error?: { message?: string; code?: string } }>, operation: FeedbackOperation, notifyFailure = true): EmployeeResource<T> {
  const { capture } = useOperationFeedback();
  const fallback = operationFailure(operation);
  const [state, setState] = useState<ResourceState<T> | null>(null);
  const [revision, setRevision] = useState(0);
  const retry = useCallback(() => setRevision(value => value + 1), []);

  useEffect(() => {
    if (!session) {
      setState(null);
      return;
    }
    let active = true;
    const notice = capture();
    setState(current => ({ session, items: current?.session === session ? current.items : [], loading: true, error: null }));
    void load().then(result => {
      if (!active || !notice.isCurrent()) return;
      if (notifyFailure && !result.success && result.error?.code !== 'AUTH_REQUIRED') notice.show(result.error?.message || fallback);
      setState(current => ({
        session,
        items: result.success ? result.data ?? [] : current?.items ?? [],
        loading: false,
        error: result.success ? null : result.error?.message || fallback,
      }));
    }).catch(() => {
      if (active && notice.isCurrent()) {
        if (notifyFailure) notice.show(fallback);
        setState(current => ({ session, items: current?.items ?? [], loading: false, error: fallback }));
      }
    });
    return () => { active = false; };
  }, [session, revision, load, fallback, capture, notifyFailure]);

  const current = state?.session === session ? state : null;
  return { items: current?.items ?? [], loading: current?.loading ?? Boolean(session), error: current?.error ?? null, retry };
}

export function useWorkspaceEmployees(session: LoginData | null): { subscriptions: EmployeeResource<Subscription>; statuses: EmployeeResource<EmployeeStatus>; unsubscribed: UnsubscribedEmployeeStat } {
  const subscriptions = useEmployeeResource<Subscription>(session, loadSubscriptions, 'employees');
  const statuses = useEmployeeResource<EmployeeStatus>(session, loadStatuses, 'employeeStatus');
  const platform = useEmployeeResource<PlatformEmployeeCatalogEntry>(session, loadPlatformCatalog, 'platformEmployees', false);
  const loading = subscriptions.loading || platform.loading;
  const error = subscriptions.error ?? platform.error;
  const entries = useMemo(() => session && !loading && !error
    ? listUnsubscribedEmployees(platform.items, subscriptions.items) : null,
  [session, loading, error, platform.items, subscriptions.items]);
  const retry = () => {
    if (subscriptions.error) subscriptions.retry();
    if (platform.error) platform.retry();
  };
  return { subscriptions, statuses, unsubscribed: { loading, error, entries, retry } };
}
