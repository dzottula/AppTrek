import { ApiError } from './client';
import type { TranslationKey } from '../i18n/ru';

const REASON_KEYS: Record<string, TranslationKey> = {
  stale_version: 'error.stale_version',
  stale_revision: 'error.stale_revision',
  invalid_transition: 'error.invalid_transition',
  invalid_state: 'error.invalid_state',
  needs_human_approval: 'error.needs_human_approval',
  not_feasible: 'error.not_feasible',
  stopped_installation: 'error.stopped_installation',
  stopped_project: 'error.stopped_project',
  stopped_participant: 'error.stopped_participant',
  not_a_member: 'error.not_a_member',
  insufficient_role: 'error.insufficient_role',
  model_config_in_use: 'error.model_config_in_use',
  idempotency_conflict: 'error.idempotency_conflict',
  already_decided: 'error.already_decided',
  not_found: 'error.not_found',
  policy_denied: 'error.policy_denied',
  slug_conflict: 'error.slug_conflict',
  invalid_assignee: 'error.invalid_assignee',
  invalid_command: 'error.invalid_command',
  invalid_credentials: 'error.invalid_credentials',
  owner_exists: 'error.owner_exists',
  rate_limited: 'error.rate_limited',
  invalid_colleague_config: 'error.invalid_colleague_config',
  colleague_external: 'error.colleague_external',
  external_colleague_required: 'error.external_colleague_required',
  network_error: 'error.network',
  http_401: 'error.session_expired',
  http_403: 'error.forbidden',
};

export interface DescribedError {
  code: string;
  message: string;
}

export function describeApiError(
  error: unknown,
  t: (key: TranslationKey) => string,
): DescribedError {
  if (error instanceof ApiError) {
    const key = REASON_KEYS[error.reason_code];
    if (key) {
      return { code: error.reason_code, message: t(key) };
    }
    // Unknown reason codes are shown as-is; never swallowed.
    const message = error.detail
      ? `${error.reason_code}: ${error.detail}`
      : error.reason_code;
    return { code: error.reason_code, message };
  }

  if (error instanceof Error) {
    return { code: 'unknown_error', message: error.message };
  }

  return { code: 'unknown_error', message: String(error) };
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}
