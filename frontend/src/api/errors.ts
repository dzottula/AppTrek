import { ApiError } from './client';
import type { TranslationKey } from '../i18n/ru';

const REASON_KEYS: Record<string, TranslationKey> = {
  stale_version: 'error.stale_version',
  stale_project_team: 'staff.conflict',
  stale_management_settings: 'staff.conflict',
  stale_revision: 'error.stale_revision',
  stale_management_proposal: 'error.stale_revision',
  spec_approval_required: 'mgt02.specApprovalRequired',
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
  idea_accepted_readonly: 'ideas.acceptedLockedError',
  idea_decision_note_required: 'ideas.noteRequiredError',
  idea_link_requires_acceptance: 'ideas.linkRequiresAcceptance',
  invalid_idea_status: 'ideas.invalidStatus',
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
  handle_taken: 'error.handle_taken',
  handle_reserved: 'error.handle_reserved',
  transfer_secretary_first: 'error.transfer_secretary_first',
  transfer_advisor_first: 'error.transfer_advisor_first',
  management_role_conflict: 'error.management_role_conflict',
  transfer_lead_first: 'error.transfer_lead_first',
  colleague_archived: 'error.colleague_archived',
  lead_missing: 'strategy.reason.lead_missing',
  advisor_missing: 'strategy.reason.advisor_missing',
  participant_unavailable: 'strategy.reason.participant_unavailable',
  human_participant: 'strategy.reason.human_participant',
  delivery_unavailable: 'strategy.reason.delivery_unavailable',
  delivery_unknown: 'strategy.reason.delivery_unknown',
  turn_active: 'strategy.reason.turn_active',
  turn_stopped: 'strategy.reason.turn_stopped',
  turn_cannot_resume: 'strategy.reason.turn_cannot_resume',
  stale_assignment: 'strategy.reason.stale_assignment',
  stale_strategy_turn: 'strategy.reason.stale_strategy_turn',
  stale_owner_request: 'strategy.reason.stale_owner_request',
  stale_turn_generation: 'strategy.reason.stale_turn_generation',
  inactive_project: 'strategy.reason.inactive_project',
  management_owner_required: 'strategy.reason.management_owner_required',
  budget_exceeded: 'strategy.reason.budget_exceeded',
  model_unavailable: 'strategy.reason.model_unavailable',
  // KNOW-04.2 (§8): новые причины блокировки хода Даши.
  max_steps: 'secretary.reason.max_steps',
  config_disabled: 'secretary.reason.config_disabled',
  membership_revoked: 'secretary.reason.membership_revoked',
  context_overflow: 'strategy.reason.context_overflow',
  worker_interrupted: 'strategy.reason.worker_interrupted',
  config_changed: 'strategy.reason.config_changed',
  empty_response: 'strategy.reason.empty_response',
  // KNOW-04: канал Даши и предложения по знаниям (этапы 1–2).
  owner_required: 'error.owner_required',
  secretary_unavailable: 'error.secretary_unavailable',
  turn_in_progress: 'error.turn_in_progress',
  session_required: 'error.session_required',
  stale_proposal: 'error.stale_proposal',
  document_changed: 'error.document_changed',
  document_conflict: 'error.document_conflict',
  invalid_proposal_state: 'error.invalid_proposal_state',
  git_import_read_only: 'error.git_import_read_only',
  proposal_not_applicable: 'error.proposal_not_applicable',
  delegation_revoked: 'error.delegation_revoked',
  key_exists: 'error.key_exists',
  stale_document_version: 'error.stale_document_version',
  invalid_source_ref: 'error.invalid_source_ref',
  secretary_required: 'error.secretary_required',
  secretary_missing: 'secretary.reason.secretary_missing',
  colleague_disabled: 'secretary.reason.colleague_disabled',
  // KNOW-04.2 (§5): публикация закрытых источников требует подтверждения.
  closed_sources_confirmation_required: 'error.closed_sources_confirmation_required',
  network_error: 'error.network',
  http_401: 'error.session_expired',
  http_403: 'error.forbidden',
};

export interface DescribedError {
  code: string;
  message: string;
}

/**
 * Код причины ошибки: поле reason_code, а при общем коде вида http_409 —
 * первая причина из reasons[].reason_code (так сервер отдаёт, например,
 * конфликт handle).
 */
export function apiReasonCode(error: unknown): string | null {
  if (!(error instanceof ApiError)) {
    return null;
  }
  const own = error.reason_code;
  if (own && !own.startsWith('http_')) {
    return own;
  }
  for (const reason of error.reasons) {
    if (reason && typeof reason === 'object') {
      const code = (reason as { reason_code?: unknown }).reason_code;
      if (typeof code === 'string' && code) {
        return code;
      }
    }
  }
  return own;
}

export function describeReason(
  code: string | null | undefined,
  t: (key: TranslationKey) => string,
): string {
  if (!code) return '';
  const key = REASON_KEYS[code];
  return key ? t(key) : code;
}

/**
 * Свободный handle из ошибки сервера: reasons[].suggestion, иначе первая
 * похожая на handle подсказка из detail (не тот handle, что отправляли).
 */
export function handleSuggestionOf(
  error: unknown,
  attempted: string,
): string | null {
  if (!(error instanceof ApiError)) {
    return null;
  }
  for (const reason of error.reasons) {
    if (reason && typeof reason === 'object') {
      const suggestion = (reason as { suggestion?: unknown }).suggestion;
      if (typeof suggestion === 'string' && suggestion) {
        return suggestion;
      }
    }
  }
  const tokens = error.detail.match(/[a-z0-9][a-z0-9_.-]{2,31}/gi) ?? [];
  return (
    tokens.find(
      (token) =>
        token.toLowerCase() !== attempted.toLowerCase() && /[0-9_.-]/.test(token),
    ) ?? null
  );
}

export function describeApiError(
  error: unknown,
  t: (key: TranslationKey) => string,
): DescribedError {
  if (error instanceof ApiError) {
    const code = apiReasonCode(error) ?? error.reason_code;
    const key = REASON_KEYS[code];
    if (key) {
      return { code, message: t(key) };
    }
    // Unknown reason codes are shown as-is; never swallowed.
    const message = error.detail
      ? `${code}: ${error.detail}`
      : code;
    return { code, message };
  }

  if (error instanceof Error) {
    return { code: 'unknown_error', message: error.message };
  }

  return { code: 'unknown_error', message: String(error) };
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}
