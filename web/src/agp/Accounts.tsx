import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { consoleApi } from './api';
import type { Account, PreferredAccountState } from './types';
import { formatConsoleValue, formatSamaraDateTime } from './time';
import { compareAccountsByWeeklyReset, shortQuotaGroupLabel, summarizeAccountQuota } from './quotaSummary';
import { AccessCheckProgress, AccessCheckStatus } from './AccountAccessCheck';
import { LinkedText } from './LinkWithCopy';
import { AccountPinBanner } from './AccountPinBanner';
import { useAccessChecks } from './useAccessChecks';
import { QUOTA_POLL_MS, useQuotaRefresh } from './useQuotaRefresh';
import {
  Button,
  Card,
  DataTable,
  ErrorMessage,
  PageHeader,
  display,
  useMutation,
  useResource,
} from './shared';

const URGENT_WEEKLY_MS = 24 * 3_600_000;

export function Accounts() {
  const resource = useResource<Account[]>('/accounts', QUOTA_POLL_MS);
  const preferred = useResource<PreferredAccountState>('/accounts/preferred', QUOTA_POLL_MS);
  const stats = useResource<{
    accounts?: Array<{ account_id: string; success_attempts: number; failed_attempts: number }>;
  }>('/statistics');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const refreshAccountsOnly = resource.refresh;
  const refreshPreferredOnly = preferred.refresh;
  const refreshAccountsAndPin = useCallback(async () => {
    setNowMs(Date.now());
    await Promise.all([refreshAccountsOnly(), refreshPreferredOnly()]);
  }, [refreshAccountsOnly, refreshPreferredOnly]);
  const mutation = useMutation(refreshAccountsAndPin);
  const quotaRefresh = useQuotaRefresh(refreshAccountsAndPin);
  const checks = useAccessChecks(refreshAccountsAndPin);
  const [selected, setSelected] = useState<Account>();
  const [add, setAdd] = useState(false);
  const [confirm, setConfirm] = useState<{ account: Account; action: 'remove' | 'enable' }>();
  const [payload, setPayload] = useState('');
  const [oauth, setOauth] = useState<{ url: string; state: string; instructions: string }>();
  const [code, setCode] = useState('');
  const [oauthCopied, setOauthCopied] = useState(false);
  const [oauthStatus, setOauthStatus] = useState('');
  const [pinStatus, setPinStatus] = useState('');
  const [sortMode, setSortMode] = useState<'weekly-soonest' | 'default'>('weekly-soonest');
  const refreshAccounts = refreshAccountsAndPin;
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), QUOTA_POLL_MS);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!oauth || !add) return;
    let cancelled = false;
    let timer: number | undefined;
    const deadline = Date.now() + 600_000;
    async function poll() {
      if (!oauth || cancelled) return;
      try {
        const result = await consoleApi<{ status: string; error: string | null }>(
          `/oauth/status?state=${encodeURIComponent(oauth.state)}`
        );
        if (cancelled) return;
        if (result.status === 'completed') {
          setOauth(undefined);
          setCode('');
          setPayload('');
          setAdd(false);
          setOauthStatus('Аккаунт добавлен через Google OAuth');
          await refreshAccounts();
          return;
        }
        if (result.status === 'error') {
          setOauthStatus(result.error ?? 'Авторизация не завершена');
          return;
        }
        setOauthStatus(
          result.status === 'processing' ? 'Сохранение аккаунта…' : 'Ожидание авторизации в Google…'
        );
        if (Date.now() < deadline) timer = window.setTimeout(() => void poll(), 2000);
        else setOauthStatus('Время авторизации истекло. Начните заново.');
      } catch (e) {
        if (!cancelled)
          setOauthStatus(e instanceof Error ? e.message : 'Не удалось проверить OAuth');
      }
    }
    timer = window.setTimeout(() => void poll(), 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [oauth, add, refreshAccounts]);
  const [search, setSearch] = useState('');
  function closeAdd() {
    setAdd(false);
    setPayload('');
    setCode('');
    setOauth(undefined);
    setOauthCopied(false);
  }
  async function pinAccount(accountId: string) {
    setPinStatus('');
    const result = await mutation.run(() =>
      consoleApi<{
        preferred_account_id: string | null;
        repinned_sessions: number;
        repinned_native_sessions: number;
      }>('/accounts/preferred', 'PUT', { account_id: accountId, repin_sessions: true })
    );
    if (result) {
      const target = (resource.data ?? []).find((item) => item.id === accountId);
      const label = target?.email || target?.name || accountId;
      const movedTotal = result.repinned_sessions + result.repinned_native_sessions;
      setPinStatus(
        movedTotal > 0
          ? `Аккаунт ${label} закреплён; переведено сессий: ${result.repinned_sessions}${result.repinned_native_sessions ? ` (нативных: ${result.repinned_native_sessions})` : ''}.`
          : `Аккаунт ${label} закреплён — новые и текущие сессии пойдут на него.`
      );
    }
  }
  async function clearPin() {
    setPinStatus('');
    const result = await mutation.run(() => consoleApi('/accounts/preferred', 'DELETE'));
    if (result !== undefined) {
      setPinStatus('Закрепление снято — возвращено автоматическое распределение.');
    }
  }
  async function repinSingleSession(sessionKey: string, accountId: string) {
    setPinStatus('');
    const result = await mutation.run(() =>
      consoleApi('/accounts/sessions/repin', 'POST', { session_key: sessionKey, account_id: accountId })
    );
    if (result !== undefined) {
      const target = (resource.data ?? []).find((item) => item.id === accountId);
      setPinStatus(`Сессия переведена на ${target?.email || target?.name || accountId}.`);
    }
  }
  const accounts = resource.data ?? [];
  const filteredAccounts = accounts.filter((a) =>
    `${a.id} ${a.name} ${a.email}`.toLowerCase().includes(search.toLowerCase())
  );
  const visibleAccounts =
    sortMode === 'weekly-soonest'
      ? [...filteredAccounts].sort((left, right) => compareAccountsByWeeklyReset(left, right, nowMs))
      : filteredAccounts;
  const selectedCurrent = selected ? accounts.find((item) => item.id === selected.id) ?? selected : undefined;
  return (
    <>
      <PageHeader
        title="Аккаунты"
        resource={{
          ...resource,
          refresh: async () => {
            setNowMs(Date.now());
            await Promise.all([resource.refresh(), preferred.refresh(), stats.refresh()]);
          },
        }}
      >
        <Button
          loading={checks.busy}
          disabled={mutation.busy || resource.loading || !accounts.length}
          variant="secondary"
          onClick={() => void checks.run(accounts)}
        >
          Проверить доступ всех
        </Button>
        <Button
          loading={quotaRefresh.busy}
          variant="secondary"
          onClick={() => void quotaRefresh.run()}
        >
          Обновить квоты
        </Button>
        <Button onClick={() => setAdd(true)}>Добавить аккаунт</Button>
      </PageHeader>
      <ErrorMessage error={mutation.error || preferred.error} />
      <ErrorMessage error={quotaRefresh.error} />
      <p role="status">{quotaRefresh.status}</p>
      <p role="status">{pinStatus || mutation.success || oauthStatus}</p>
      <AccessCheckProgress checks={checks} />
      <AccountPinBanner
        accounts={accounts}
        preferred={preferred.data}
        nowMs={nowMs}
        busy={mutation.busy}
        onPinAccount={(accountId) => void pinAccount(accountId)}
        onClearPin={() => void clearPin()}
        onRepinSession={(sessionKey, accountId) => void repinSingleSession(sessionKey, accountId)}
      />
      <div className="agp-filters">
        <Input
          label="Поиск по ID, имени или почте"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <label className="agp-field">
          Сортировка
          <select
            className="input"
            value={sortMode}
            onChange={(e) => setSortMode(e.target.value as 'weekly-soonest' | 'default')}
          >
            <option value="weekly-soonest">Сначала ближайший сброс недели</option>
            <option value="default">По умолчанию (последнее использование)</option>
          </select>
        </label>
      </div>
      <Card>
        <DataTable
          headers={['Аккаунт', 'Статус', 'Проверка доступа', 'Квота и сброс недели', 'Успешные / неудачные попытки', 'Действия']}
          rows={visibleAccounts.map((a) => {
              const s = stats.data?.accounts?.find((s) => s.account_id === a.id);
              const localCheck = checks.results[a.id];
              const accessCheck = a.access_check && (!localCheck || a.access_check.checked_at >= localCheck.checked_at)
                ? a.access_check : localCheck;
              const isPinned = a.is_preferred ?? preferred.data?.preferred_account_id === a.id;
              const isNativeClient =
                Boolean(a.is_native_client) || preferred.data?.native_client?.account_id === a.id;
              return [
                <>
                  <strong>{a.name || a.email}</strong>
                  {(isPinned || isNativeClient || (a.active_sessions ?? 0) > 0 || (a.native_pinned_sessions ?? 0) > 0) && (
                    <div className="agp-actions agp-account-tags">
                      {isPinned && <span className="agp-badge agp-pinned">Закреплён</span>}
                      {isNativeClient && (
                        <span
                          className="agp-badge agp-ide-badge"
                          title="Активный вход в Antigravity IDE (автодетект). В режиме earliest-reset получает штраф дедлайна +36 ч и резерв 20% до последних 12 ч."
                        >
                          Вход в IDE
                        </span>
                      )}
                      {(a.active_sessions ?? 0) > 0 && (
                        <span className="agp-badge agp-session-badge">
                          Сессий: {a.active_sessions}
                        </span>
                      )}
                      {(a.native_pinned_sessions ?? 0) > 0 && (
                        <span className="agp-badge agp-session-badge">
                          Нативных: {a.native_pinned_sessions}
                        </span>
                      )}
                    </div>
                  )}
                  <small>
                    {a.email}
                    <br />
                    {a.id}
                  </small>
                </>,
                <>
                  <span className={`agp-badge ${a.disabled ? 'agp-warning' : ''}`}>
                    {a.disabled ? 'Выключен' : a.status}
                  </span>
                  <small>{a.status_reason}</small>
                </>,
                <AccessCheckStatus result={accessCheck} />,
                (() => {
                  const summary = summarizeAccountQuota(a.quota, nowMs);
                  if (!summary) return 'Неизвестно';
                  const soonest = summary.soonestWeeklyReset;
                  const urgentWeekly = Boolean(
                    soonest &&
                      soonest.percentage > 0 &&
                      soonest.remainingMs > 0 &&
                      soonest.remainingMs <= URGENT_WEEKLY_MS
                  );
                  return (
                    <>
                      <span>{summary.tierLabel}</span>
                      {soonest && (
                        <small
                          className={urgentWeekly ? 'agp-weekly-soon' : undefined}
                          title={`Ближайший сброс недели (${soonest.groupLabel}): ${formatSamaraDateTime(soonest.resetTime)}`}
                        >
                          До сброса недели ({shortQuotaGroupLabel(soonest.groupId)}): <strong>{soonest.remainingText}</strong> ({soonest.percentage}%)
                        </small>
                      )}
                      {summary.groups.map((group) => (
                        <small key={group.id}>
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => setSelected(a)}
                            title={
                              group.weekly?.resetTime
                                ? `Недельный сброс: ${formatSamaraDateTime(group.weekly.resetTime)}`
                                : undefined
                            }
                            aria-label={`Снимок квоты ${group.label} аккаунта ${a.name || a.email}: ${group.compactText}`}
                          >
                            {group.compactText}
                          </Button>
                        </small>
                      ))}
                    </>
                  );
                })(),
                <>
                  {stats.data ? (
                    <>
                      <Link
                        to={`/requests?accountId=${encodeURIComponent(a.id)}&attemptOutcome=success`}
                        aria-label={`Успешные попытки аккаунта ${a.name || a.email}: ${s?.success_attempts ?? 0}`}
                      >
                        {display(s?.success_attempts ?? 0)}
                      </Link>
                      {' / '}
                      <Link
                        to={`/requests?accountId=${encodeURIComponent(a.id)}&attemptOutcome=failure`}
                        aria-label={`Неудачные попытки аккаунта ${a.name || a.email}: ${s?.failed_attempts ?? 0}`}
                      >
                        {display(s?.failed_attempts ?? 0)}
                      </Link>
                    </>
                  ) : (
                    'Неизвестно'
                  )}
                </>,
                <div className="agp-actions">
                  {isPinned ? (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={mutation.busy}
                      onClick={() => void clearPin()}
                    >
                      Снять закрепление
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={mutation.busy || a.disabled}
                      onClick={() => void pinAccount(a.id)}
                    >
                      Закрепить
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={checks.current === a.id}
                    disabled={checks.busy || mutation.busy}
                    onClick={() => void checks.run([a])}
                  >
                    Проверить доступ
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => setSelected(a)}>
                    Подробнее
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={mutation.busy}
                    onClick={() => {
                      setPinStatus('');
                      if (a.disabled) setConfirm({ account: a, action: 'enable' });
                      else
                        void mutation.run(() =>
                          consoleApi(`/accounts/${encodeURIComponent(a.id)}`, 'PATCH', {
                            disabled: true,
                          })
                        );
                    }}
                  >
                    {a.disabled ? 'Включить' : 'Выключить'}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => setConfirm({ account: a, action: 'remove' })}
                  >
                    Удалить
                  </Button>
                </div>,
              ];
            })}
        />
      </Card>
      <Modal open={!!selectedCurrent} title="Аккаунт" onClose={() => setSelected(undefined)}>
        {selectedCurrent && (
          <>
            <dl>
              {Object.entries(selectedCurrent)
                .filter(([key]) => key !== 'quota')
                .map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd><LinkedText text={formatConsoleValue(k, v)} /></dd>
                  </div>
                ))}
            </dl>
            {selectedCurrent.quota && (() => {
              const summary = summarizeAccountQuota(selectedCurrent.quota, nowMs);
              return (
                <>
                  <p>
                    Источник: сохранённый сервером снимок квоты Google. Последнее успешное обновление:{' '}
                    {formatSamaraDateTime(selectedCurrent.quota.last_successful_refresh_at)}.
                  </p>
                  {summary && summary.groups.length > 0 && (
                    <DataTable
                      headers={['Группа лимита', '5 часов', 'Неделя', 'Модели']}
                      rows={summary.groups.map((g) => [
                        g.label,
                        g.fiveHour
                          ? `${g.fiveHour.percentage}%${g.fiveHour.remainingText ? ` · ост. ${g.fiveHour.remainingText}` : ''} (до ${formatSamaraDateTime(g.fiveHour.resetTime)})`
                          : '—',
                        g.weekly
                          ? `${g.weekly.percentage}%${g.weekly.remainingText ? ` · ост. ${g.weekly.remainingText}` : ''} (до ${formatSamaraDateTime(g.weekly.resetTime)})`
                          : '—',
                        g.modelsHint,
                      ])}
                    />
                  )}
                  <DataTable
                    headers={['Модель', 'ID', 'Осталось, %', 'Сброс квоты']}
                    rows={(summary?.models ?? []).map((m) => [
                      m.displayName,
                      m.modelId,
                      m.percentage,
                      formatSamaraDateTime(m.resetTime),
                    ])}
                  />
                </>
              );
            })()}
            <div className="agp-actions">
              {selectedCurrent.is_preferred || preferred.data?.preferred_account_id === selectedCurrent.id ? (
                <Button size="sm" variant="primary" disabled={mutation.busy} onClick={() => void clearPin()}>
                  Снять закрепление
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={mutation.busy || selectedCurrent.disabled}
                  onClick={() => void pinAccount(selectedCurrent.id)}
                >
                  Закрепить и перевести сессии
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                loading={checks.current === selectedCurrent.id}
                disabled={checks.busy || mutation.busy}
                onClick={() => void checks.run([selectedCurrent], { verifyGeneration: true })}
              >
                Тест генерации
              </Button>
              <Link
                className="btn btn-secondary"
                to={`/requests?accountId=${encodeURIComponent(selectedCurrent.id)}`}
              >
                История запросов аккаунта
              </Link>
              <Link
                className="btn btn-secondary"
                to={`/quota?accountId=${encodeURIComponent(selectedCurrent.id)}`}
              >
                Динамика квоты и API-эквивалент
              </Link>
            </div>
          </>
        )}
      </Modal>
      <Modal
        open={!!confirm}
        title={confirm?.action === 'remove' ? 'Удалить аккаунт?' : 'Включить аккаунт?'}
        onClose={() => setConfirm(undefined)}
        footer={
          <Button
            variant={confirm?.action === 'remove' ? 'danger' : 'primary'}
            loading={mutation.busy}
            onClick={() => {
              if (!confirm) return;
              const { account, action } = confirm;
              void mutation
                .run(() =>
                  consoleApi(
                    `/accounts/${encodeURIComponent(account.id)}`,
                    action === 'remove' ? 'DELETE' : 'PATCH',
                    action === 'remove' ? undefined : { disabled: false, confirmReview: true }
                  )
                )
                .then((result) => {
                  if (result !== undefined) setConfirm(undefined);
                });
            }}
          >
            Подтвердить
          </Button>
        }
      >
        <p>{confirm?.account.email || confirm?.account.id}</p>
        {confirm?.account.review_required && (
          <p className="error-box">
            Аккаунт требует проверки условий Google. Подтверждайте включение только после завершения
            проверки и устранения причины блокировки.
          </p>
        )}
        <ErrorMessage error={mutation.error} />
      </Modal>
      <Modal
        open={add}
        title="Добавить аккаунт"
        onClose={closeAdd}
        closeDisabled={mutation.busy}
        width={680}
      >
        <p>
          Google OAuth или импорт JSON CPA / экспорта Antigravity Proxy. Данные отправляются только
          этому серверу.
        </p>
        <Button
          variant="secondary"
          loading={mutation.busy}
          onClick={() =>
            void mutation
              .run(() =>
                consoleApi<{ url: string; state: string; instructions: string }>('/oauth/start')
              )
              .then((v) => {
                if (v) {
                  setCode('');
                  setOauthCopied(false);
                  setOauthStatus('Откройте ссылку в профиле браузера с нужным Google-аккаунтом.');
                  setOauth(v);
                }
              })
          }
        >
          {oauth ? 'Получить новую ссылку' : 'Получить ссылку для входа Google'}
        </Button>
        {oauth && (
          <div className="agp-stack">
            <Input
              label="Ссылка для входа Google"
              value={oauth.url}
              readOnly
              onFocus={(e) => e.currentTarget.select()}
            />
            <div className="agp-actions">
              <a
                href={oauth.url}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-secondary"
              >
                Открыть ссылку
              </a>
              <Button
                variant="secondary"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(oauth.url);
                    setOauthCopied(true);
                  } catch {
                    mutation.setError('Не удалось скопировать. Выделите ссылку в поле и скопируйте вручную.');
                  }
                }}
              >
                {oauthCopied ? 'Ссылка скопирована' : 'Копировать ссылку'}
              </Button>
            </div>
            <p>
              Скопируйте ссылку и откройте её в профиле браузера с нужным Google-аккаунтом.
              Выполните вход и разрешите доступ. Ссылка действует 10 минут; оставьте это окно открытым.
            </p>
            <p>
              После входа аккаунт добавится автоматически. Если этого не произошло, скопируйте
              полный адрес страницы, на которую вернул Google (даже если она не открылась),
              и вставьте ниже. Если показан код авторизации, можно вставить только код.
            </p>
            <p role="status">{oauthStatus}</p>
            <Input
              label="Код или полный адрес после входа Google"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoComplete="off"
            />
            <Button
              loading={mutation.busy}
              disabled={!code.trim()}
              onClick={() =>
                void mutation
                  .run(() => consoleApi('/oauth/exchange', 'POST', { state: oauth.state, code: code.trim() }))
                  .then((v) => {
                    if (v !== undefined) closeAdd();
                  })
              }
            >
              Завершить OAuth
            </Button>
          </div>
        )}
        <hr />
        <label className="agp-field">
          Файл JSON
          <input
            type="file"
            accept=".json,application/json"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) {
                if (file.size > 2_000_000) {
                  mutation.setError('Файл превышает 2 МБ');
                  return;
                }
                void file.text().then(setPayload);
              }
              e.target.value = '';
            }}
          />
        </label>
        <label className="agp-field">
          JSON
          <textarea
            className="input agp-code"
            rows={7}
            value={payload}
            onChange={(e) => setPayload(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <ErrorMessage error={mutation.error} />
        <Button
          loading={mutation.busy}
          disabled={!payload.trim()}
          onClick={() =>
            void mutation
              .run(() => consoleApi('/accounts/import', 'POST', JSON.parse(payload)))
              .then((v) => {
                if (v !== undefined) closeAdd();
              })
          }
        >
          Импортировать
        </Button>
      </Modal>
    </>
  );
}
