import { accountAccessCheckIdentity, type AccountAccessCheck } from '@/modules/cloud-account/access-check';
import { CloudAccountRepo } from '@/modules/cloud-account/persistence/cloudHandler';
import type { FailureEvidence } from '@/modules/proxy-gateway/server/upstream-failure';

const PASSIVE_WORKING_THROTTLE_MS = 5 * 60_000;
const INFERENCE_PATH_RE = /:(?:streamGenerateContent|generateContent|predict|streamRawPredict)(?:\?|$)/i;

const lastPassiveWorkingWriteMs = new Map<string, number>();

export function resetPassiveAccessCheckThrottleForTesting(): void {
  lastPassiveWorkingWriteMs.clear();
}

function buildPassiveRecord(
  accountId: string,
  previous: AccountAccessCheck | null,
  statusReason: string | undefined,
  probe: Pick<AccountAccessCheck, 'outcome' | 'reason' | 'message' | 'evidence'>,
  nowMs: number,
): AccountAccessCheck {
  const baselineBan = /^(?:gcp_)?tos_violation$/i.test(statusReason ?? '');
  const priorBan = previous?.outcome === 'banned' || (previous?.outcome !== 'working' && baselineBan);
  const previousReason = previous?.reason ?? (baselineBan ? 'tos_violation' : undefined);
  const sameEvidence = !previous || (
    previous.message === probe.message
    && (['stage', 'model', 'http_status', 'rule_id', 'validation_url'] as const).every(
      (key) => previous.evidence[key] === probe.evidence[key],
    )
  );
  return {
    account_id: accountId,
    ...probe,
    checked_at: new Date(nowMs).toISOString(),
    comparison: probe.outcome === 'working' && priorBan
      ? 'restored'
      : previousReason === undefined
        ? 'first'
        : previousReason === probe.reason && sameEvidence && (!previous || previous.outcome === probe.outcome)
          ? 'same'
          : 'changed',
    ...(previousReason ? { previous_reason: previousReason } : {}),
    ...(previous ? { previous_checked_at: previous.checked_at } : {}),
  };
}

export function recordPassiveAccessCheckSuccess(
  accountId: string,
  model: string | undefined,
  urlPath: string,
  nowMs = Date.now(),
): void {
  if (!INFERENCE_PATH_RE.test(urlPath)) return;
  const lastWritten = lastPassiveWorkingWriteMs.get(accountId);
  if (lastWritten !== undefined && nowMs - lastWritten < PASSIVE_WORKING_THROTTLE_MS) return;

  void CloudAccountRepo.getAccount(accountId).then((account) => {
    if (!account) return;
    const previous = CloudAccountRepo.getAccessCheck(accountId);
    const result = buildPassiveRecord(
      accountId,
      previous,
      account.status_reason,
      {
        outcome: 'working',
        reason: 'live_traffic_succeeded',
        message: 'Подтверждено реальным запросом через прокси (без синтетической проверки).',
        evidence: {
          stage: 'live_traffic',
          ...(model ? { model } : {}),
          http_status: 200,
        },
      },
      nowMs,
    );
    if (CloudAccountRepo.saveAccessCheck(result, accountAccessCheckIdentity(account))) {
      lastPassiveWorkingWriteMs.set(accountId, nowMs);
    }
  }).catch(() => { /* Best-effort telemetry. */ });
}

export function recordPassiveAccessCheckFailure(
  accountId: string,
  model: string | undefined,
  evidence: FailureEvidence,
  nowMs = Date.now(),
): void {
  const isTos = evidence.ruleId === 'google.tos.violation' && evidence.confidence === 'explicit';
  const isValidation = evidence.ruleId === 'google.account.validation-required';
  const isIneligible = evidence.ruleId === 'google.account.ineligible';
  if (!isTos && !isValidation && !isIneligible) return;

  lastPassiveWorkingWriteMs.delete(accountId);

  const probe: Pick<AccountAccessCheck, 'outcome' | 'reason' | 'message' | 'evidence'> = {
    outcome: isTos ? 'banned' : 'inconclusive',
    reason: isTos ? 'tos_violation' : isValidation ? 'validation_required' : 'account_ineligible',
    message: isTos
      ? 'Google сообщил о блокировке аккаунта (TOS_VIOLATION) в реальном запросе.'
      : isValidation
        ? 'Google потребовал подтвердить аккаунт (VALIDATION_REQUIRED) в реальном запросе. Пройдите проверку по ссылке или войдите в аккаунт в браузере/IDE.'
        : `Аккаунт ограничен по типу или тарифу Google (${evidence.safeMessage}).`,
    evidence: {
      stage: 'live_traffic',
      ...(model ? { model } : {}),
      ...(evidence.httpStatus !== undefined ? { http_status: evidence.httpStatus } : {}),
      rule_id: evidence.ruleId,
      ...(evidence.validationUrl ? { validation_url: evidence.validationUrl } : {}),
    },
  };

  void CloudAccountRepo.getAccount(accountId).then((account) => {
    if (!account) return;
    const previous = CloudAccountRepo.getAccessCheck(accountId);
    const result = buildPassiveRecord(accountId, previous, account.status_reason, probe, nowMs);
    CloudAccountRepo.saveAccessCheck(result, accountAccessCheckIdentity(account));
  }).catch(() => { /* Best-effort telemetry. */ });
}
