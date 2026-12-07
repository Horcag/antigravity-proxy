import { useEffect, useRef, useState } from 'react';
import { consoleApi } from './api';
import type { AccessCheck, Account } from './types';

const FRESH_LIVE_ACCESS_MS = 30 * 60_000;

function hasFreshLiveTrafficConfirmation(account: Account, nowMs: number): boolean {
  if (account.disabled || account.review_required) return false;
  const check = account.access_check;
  if (!check || check.outcome !== 'working' || check.evidence.stage !== 'live_traffic') return false;
  const checkedMs = Date.parse(check.checked_at);
  return Number.isFinite(checkedMs) && nowMs - checkedMs <= FRESH_LIVE_ACCESS_MS;
}

export function useAccessChecks(refresh: () => Promise<void>) {
  const running = useRef(false);
  const stop = useRef(false);
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState('');
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [results, setResults] = useState<Record<string, AccessCheck>>({});
  useEffect(() => () => { stop.current = true; }, []);
  async function run(accounts: Account[], options?: { verifyGeneration?: boolean }) {
    if (running.current || accounts.length === 0) return;
    const verifyGeneration = Boolean(options?.verifyGeneration);
    running.current = true;
    stop.current = false;
    setBusy(true);
    setError('');
    let completed = 0;
    let skipped = 0;
    let probed = 0;
    let failures = 0;
    const nowMs = Date.now();
    try {
      for (let i = 0; i < accounts.length; i++) {
        const account = accounts[i];
        if (stop.current) break;
        if (!verifyGeneration && hasFreshLiveTrafficConfirmation(account, nowMs)) {
          skipped++;
          completed++;
          continue;
        }
        if (probed > 0) {
          const delayMs = 2500 + Math.floor(Math.random() * 2000);
          setProgress(`Пауза перед проверкой ${completed + 1} из ${accounts.length}: ${account.email}…`);
          await new Promise((resolve) => window.setTimeout(resolve, delayMs));
          if (stop.current) break;
        }
        probed++;
        setCurrent(account.id);
        setProgress(`Проверка ${completed + 1} из ${accounts.length}: ${account.email}`);
        try {
          const result = await consoleApi<AccessCheck>(
            `/accounts/${encodeURIComponent(account.id)}/check-access`,
            'POST',
            verifyGeneration ? { verifyGeneration: true } : undefined,
            65000
          );
          setResults((previous) => ({ ...previous, [account.id]: result }));
        } catch (e) {
          failures++;
          setError(`${account.email}: ${e instanceof Error ? e.message : 'Проверка не завершена'}. Предыдущий результат не является новой проверкой.`);
        }
        completed++;
      }
      const skippedText = skipped > 0 ? ` Пропущено (живой трафик <30 мин): ${skipped}.` : '';
      setProgress(`${stop.current ? 'Остановлено' : 'Проверка завершена'}: ${completed} из ${accounts.length}.${skippedText} Ошибок выполнения: ${failures}.`);
      await refresh();
    } finally {
      running.current = false;
      setBusy(false);
      setCurrent('');
    }
  }
  return { busy, current, progress, error, results, run, cancel: () => { stop.current = true; } };
}

