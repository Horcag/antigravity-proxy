import { useState } from 'react';
import type { Account, PreferredAccountState } from './types';
import { shortQuotaGroupLabel, summarizeAccountQuota } from './quotaSummary';
import { formatSamaraDateTime } from './time';
import { Button, Card, DataTable } from './shared';

interface AccountPinBannerProps {
  accounts: Account[];
  preferred: PreferredAccountState | undefined;
  nowMs: number;
  busy: boolean;
  onPinAccount: (accountId: string) => void;
  onClearPin: () => void;
  onRepinSession: (sessionKey: string, accountId: string) => void;
}

function accountLabel(accounts: Account[], accountId: string): string {
  const match = accounts.find((item) => item.id === accountId);
  return match?.email || match?.name || accountId;
}

function shortSessionKey(sessionKey: string): string {
  return sessionKey.length > 36 ? `${sessionKey.slice(0, 18)}…${sessionKey.slice(-12)}` : sessionKey;
}

export function AccountPinBanner({
  accounts,
  preferred,
  nowMs,
  busy,
  onPinAccount,
  onClearPin,
  onRepinSession,
}: AccountPinBannerProps) {
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [showSessions, setShowSessions] = useState(false);

  const activeAccounts = accounts.filter((account) => !account.disabled);
  const pinnedId = preferred?.preferred_account_id ?? null;
  const pinnedAccount = pinnedId ? accounts.find((account) => account.id === pinnedId) : undefined;
  const pinnedSummary = pinnedAccount ? summarizeAccountQuota(pinnedAccount.quota, nowMs) : null;
  const activeSessions = preferred?.active_sessions ?? [];
  const sessionsOnPinned = pinnedId
    ? activeSessions.filter((session) => session.account_id === pinnedId).length
    : 0;
  const sessionsElsewhere = activeSessions.length - sessionsOnPinned;
  const pinnedNative = pinnedAccount?.native_pinned_sessions ?? 0;
  const nativeElsewhere = Math.max(0, (preferred?.total_native_pinned_sessions ?? 0) - pinnedNative);
  const nativeClient = preferred?.native_client ?? null;

  return (
    <Card title="Закрепление и перенос сессий">
      <div className="agp-pin-banner">
        <div className="agp-pin-summary">
          {nativeClient && (nativeClient.email || nativeClient.account_id) && (
            <div className="agp-actions">
              <span
                className="agp-badge agp-ide-badge"
                title="Определено автоматически по нативному трафику Antigravity IDE"
              >
                Вход в IDE
              </span>
              <strong>
                {nativeClient.account_id
                  ? accountLabel(accounts, nativeClient.account_id)
                  : nativeClient.email}
              </strong>
              <span className="agp-muted">
                {nativeClient.account_id
                  ? 'В режиме earliest-reset тратится после близких по сбросу (+36 ч) с резервом 20% для удалённых сессий.'
                  : 'Не найден в пуле прокси.'}
              </span>
            </div>
          )}
          {pinnedId ? (
            <>
              <div className="agp-actions">
                <span className="agp-badge agp-pinned">Закреплён</span>
                <strong>{accountLabel(accounts, pinnedId)}</strong>
                {pinnedSummary?.soonestWeeklyReset && (
                  <span
                    className="agp-muted"
                    title={`Ближайший сброс недели (${pinnedSummary.soonestWeeklyReset.groupLabel}): ${formatSamaraDateTime(pinnedSummary.soonestWeeklyReset.resetTime)}`}
                  >
                    До сброса недели ({shortQuotaGroupLabel(pinnedSummary.soonestWeeklyReset.groupId)}):{' '}
                    <strong>{pinnedSummary.soonestWeeklyReset.remainingText}</strong> (
                    {pinnedSummary.soonestWeeklyReset.percentage}%)
                  </span>
                )}
              </div>
              {(!pinnedAccount || pinnedAccount.disabled) && (
                <p className="error-box">
                  Закреплённый аккаунт выключен или удалён — запросы уходят на другие аккаунты.
                  Снимите закрепление или выберите активный аккаунт.
                </p>
              )}
              <p className="agp-muted">
                Новые и переведённые сессии направляются на этот аккаунт, чтобы сначала дотратить его
                квоту. Активных сессий в памяти: {activeSessions.length}
                {activeSessions.length > 0 ? ` (на закреплённом: ${sessionsOnPinned})` : ''}.
                {preferred?.native_session_pinning
                  ? ` Жёстких нативных привязок: ${preferred.total_native_pinned_sessions}.`
                  : ''}
              </p>
            </>
          ) : (
            <p className="agp-muted">
              Аккаунт не закреплён — запросы распределяются автоматически. Нажмите «Закрепить» у
              аккаунта с ближайшим сбросом недели, чтобы перевести на него сессии и сначала дотратить
              его квоту. Активных сессий в памяти: {activeSessions.length}.
            </p>
          )}
        </div>
        <div className="agp-actions">
          {pinnedId && pinnedAccount && !pinnedAccount.disabled && (sessionsElsewhere > 0 || nativeElsewhere > 0) && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => onPinAccount(pinnedId)}
            >
              Перевести все сессии сюда
            </Button>
          )}
          {pinnedId && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={onClearPin}>
              Снять закрепление
            </Button>
          )}
          {activeSessions.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setShowSessions((prev) => !prev)}
            >
              {showSessions ? 'Скрыть сессии' : `Сессии (${activeSessions.length})`}
            </Button>
          )}
        </div>
      </div>

      {showSessions && activeSessions.length > 0 && (
        <div className="agp-sessions-panel">
          <DataTable
            headers={['Сессия', 'Текущий аккаунт', 'Активность', 'Перепинить на аккаунт']}
            rows={activeSessions.map((session) => {
              const chosenTarget = targets[session.session_key] ?? session.account_id;
              return [
                <code title={session.session_key}>{shortSessionKey(session.session_key)}</code>,
                accountLabel(accounts, session.account_id),
                formatSamaraDateTime(session.last_activity_at),
                <div className="agp-actions">
                  <select
                    className="input agp-session-select"
                    aria-label={`Аккаунт для сессии ${session.session_key}`}
                    value={chosenTarget}
                    onChange={(e) =>
                      setTargets((prev) => ({ ...prev, [session.session_key]: e.target.value }))
                    }
                  >
                    {activeAccounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.email || acc.name || acc.id}
                      </option>
                    ))}
                  </select>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy || !chosenTarget || chosenTarget === session.account_id}
                    onClick={() => onRepinSession(session.session_key, chosenTarget)}
                  >
                    Перепинить
                  </Button>
                </div>,
              ];
            })}
          />
        </div>
      )}
    </Card>
  );
}
