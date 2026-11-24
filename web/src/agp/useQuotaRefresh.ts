import { useEffect, useRef, useState } from 'react';
import { consoleApi } from './api';
import { useMutation } from './shared';

export const QUOTA_POLL_MS = 60_000;

interface QuotaRefreshResult {
  refreshed: number;
  skipped: number;
  failed: number;
  retry_after_seconds?: number;
}

export function useQuotaRefresh(refresh: () => Promise<void>) {
  const latestRefresh = useRef(refresh);
  useEffect(() => {
    latestRefresh.current = refresh;
  }, [refresh]);
  const mutation = useMutation(() => latestRefresh.current());
  const [result, setResult] = useState<QuotaRefreshResult>();

  async function run() {
    setResult(undefined);
    await mutation.run(async () => {
      const { quota } = await consoleApi<{ quota: QuotaRefreshResult }>('/accounts/refresh-quota', 'POST');
      setResult(quota);
    });
  }

  const counts = result
    ? `Обновлено: ${result.refreshed} · Пропущено: ${result.skipped} · Ошибок: ${result.failed}`
    : '';
  const status = mutation.busy
    ? 'Запрашиваем квоты у Google…'
    : result?.retry_after_seconds
      ? `Квоты запрашивались недавно. Повторите через ${result.retry_after_seconds} с.`
      : result && !result.refreshed && !result.failed
        ? `Новых данных нет. ${counts}`
        : counts;
  const affected = result?.refreshed ? 'для части аккаунтов' : 'ни для одного аккаунта';
  const error = mutation.error || (
    result?.failed && !mutation.busy ? `Не удалось обновить квоту ${affected}. ${counts}` : ''
  );

  return { busy: mutation.busy, run, error, status: error ? '' : status };
}
