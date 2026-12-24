import type { TranslationKey } from '../../i18n/ru';

/**
 * Human-readable reasons of a saved model check (§7, №10). The check runs one
 * short generation, so its outcome is told apart from a transport failure:
 * exhausted answer limit, empty answer, incompatible format, denied access,
 * exhausted quota, rate limit and network errors each have their own text.
 */
export const CHECK_REASON_KEYS: Record<string, TranslationKey> = {
  output_limit: 'models.reason.output_limit',
  chatgpt_incomplete: 'models.reason.incomplete',
  limit_exhausted: 'models.reason.limit_exhausted',
  empty_response: 'models.reason.empty_response',
  incompatible_format: 'models.reason.incompatible_format',
  access_denied: 'models.reason.access_denied',
  http_401: 'models.reason.access_denied',
  http_403: 'models.reason.access_denied',
  quota_exceeded: 'models.reason.quota_exceeded',
  rate_limited: 'models.reason.rate_limited',
  http_429: 'models.reason.rate_limited',
  http_404: 'models.reason.http_404',
  timeout: 'models.reason.timeout',
  connect_timeout: 'models.reason.connect_timeout',
  proxy_error: 'models.reason.proxy_error',
  tls_error: 'models.reason.tls_error',
  dns_error: 'models.reason.dns_error',
  connection_failed: 'models.reason.connection_failed',
  transport_error: 'models.reason.connection_failed',
  chatgpt_not_connected: 'models.reason.chatgpt_not_connected',
};

export function checkReasonKey(code: string | null | undefined): TranslationKey {
  if (!code) {
    return 'models.testNotPassed';
  }
  if (CHECK_REASON_KEYS[code]) {
    return CHECK_REASON_KEYS[code];
  }
  if (/^http_5\d\d$/.test(code)) {
    return 'models.reason.provider_unavailable';
  }
  if (code.startsWith('http_')) {
    return 'models.reason.provider_error';
  }
  return 'models.testNotPassed';
}

export function checkReasonText(
  code: string | null | undefined,
  t: (key: TranslationKey) => string,
): string {
  return t(checkReasonKey(code));
}
