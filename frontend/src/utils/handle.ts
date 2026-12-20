const HANDLE_MIN_LENGTH = 3;
const HANDLE_MAX_LENGTH = 32;

/**
 * Derive an editable handle suggestion from an email's local part.
 *
 * Mirrors the backend rules: lowercase, invalid runs become "-", the value is
 * padded with "user" when shorter than three characters and capped at 32.
 * Collisions are resolved by the backend with a "-2", "-3" suffix.
 */
export function deriveHandleFromEmail(email: string): string {
  const local = email.split('@', 1)[0].trim().toLowerCase();
  let base = local.replace(/[^a-z0-9_.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '');
  if (!base) {
    base = 'user';
  }
  if (base.length < HANDLE_MIN_LENGTH) {
    base = `${base}user`;
  }
  return base.slice(0, HANDLE_MAX_LENGTH);
}
