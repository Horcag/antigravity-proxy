export interface AccessCheck {
  account_id: string;
  outcome: 'working' | 'banned' | 'inconclusive';
  checked_at: string;
  duration_ms?: number;
  reason: string;
  message: string;
  comparison: 'restored' | 'same' | 'changed' | 'first';
  previous_reason?: string;
  previous_checked_at?: string;
  evidence: { stage: string; model?: string; http_status?: number; rule_id?: string; validation_url?: string };
}
export interface Account {
  id: string;
  name: string;
  email: string;
  provider: string;
  status: string;
  status_reason?: string;
  disabled: boolean;
  review_required: boolean;
  is_preferred?: boolean;
  is_native_client?: boolean;
  active_sessions?: number;
  native_pinned_sessions?: number;
  access_check?: AccessCheck | null;
  quota?: {
    models: Record<string, { percentage: number; resetTime: string; display_name?: string }>;
    last_successful_refresh_at?: number;
    subscription_tier?: string;
    quota_groups?: Array<{
      display_name: string;
      description?: string;
      buckets: Array<{
        bucket_id: string;
        window: string;
        remaining_fraction: number;
        reset_time: string;
        display_name?: string;
        description?: string;
      }>;
    }>;
  };
  created_at?: string;
  last_used?: string;
}
export interface ActiveSessionBinding {
  session_key: string;
  account_id: string;
  state: 'active' | 'migrating';
  last_activity_at: number;
  expires_at: number;
}
export interface PreferredAccountState {
  preferred_account_id: string | null;
  account: {
    id: string;
    provider: string;
    name: string | null;
    avatar_url: string | null;
    status: string;
    is_active: boolean;
  } | null;
  native_session_pinning: boolean;
  active_sessions: ActiveSessionBinding[];
  total_active_sessions: number;
  total_native_pinned_sessions: number;
  native_client?: {
    account_id: string | null;
    email: string | null;
    detected_at: number;
    source: string;
  } | null;
}
export interface Project {
  id: string;
  name: string;
  enabled: boolean;
  model_mapping?: Record<string, string>;
  api_key?: string;
}
export interface Settings {
  native_session_pinning?: boolean;
  native_align_project_context?: boolean;
  http_api_enabled?: boolean;
  scheduling_mode: string;
  max_wait_seconds: number;
  max_concurrency_per_account: number;
  request_timeout: number;
  custom_mapping: Record<string, string>;
  anthropic_mapping: Record<string, string>;
}
export interface Aliases {
  custom_mapping: Record<string, string>;
  anthropic_mapping: Record<string, string>;
}
export interface RequestEntry {
  id: string;
  request_id: string;
  time: string;
  protocol: string;
  request_kind?: 'inference' | 'service' | 'probe' | 'unknown';
  authorization_source?: 'client' | 'pool' | 'unknown';
  route: string;
  model: string | null;
  requested_model: string | null;
  effective_model: string | null;
  project_id: string;
  project_name: string;
  account_id: string | null;
  session_key?: string | null;
  status: number;
  grpc_status: string | null;
  error_category: string | null;
  duration_ms: number;
  ttft_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  thought_tokens?: number | null;
  cache_tokens: number | null;
  cache_write_tokens?: number | null;
  usage_schema?: string | null;
  attempts: Array<{
    account_id: string;
    effective_model?: string | null;
    outcome: string;
    error_category?: string | null;
    ttft_ms?: number | null;
  }>;
}
export interface Metric {
  total_requests: number;
  success_requests: number;
  failed_requests: number;
  avg_duration_ms: number | null;
  avg_ttft_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_tokens: number | null;
}
export interface AccountMetric {
  account_id: string;
  success_attempts: number;
  failed_attempts: number;
  unknown_attempts: number;
  logical_requests: number;
  avg_ttft_ms: number | null;
  avg_duration_ms?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
}
export type StatisticsGranularity = 'minute' | 'five_minutes' | 'hour' | 'day';
export interface StatisticsBucket {
  start: string;
  end: string;
  total_requests: number;
  failed_requests: number;
  input_tokens?: number | null;
  output_tokens?: number | null;
}
export interface Statistics extends Metric {
  buckets: StatisticsBucket[];
  granularity: StatisticsGranularity;
  time_zone: string;
  range: { from: string | null; toExclusive: string | null };
  accounts: AccountMetric[];
  by_model: Array<Metric & { model: string | null }>;
  by_hour: Array<{ hour: string; total_requests: number; failed_requests: number }>;
  by_day: Array<{ date: string; total_requests: number; failed_requests: number }>;
  retention_days: number;
  max_entries: number;
}
