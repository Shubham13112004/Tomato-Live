/**
 * Identifier + clock helpers.
 *
 * Ids are prefixed, URL-safe and time-sortable-ish (`ord_...`) which makes
 * logs, queue payloads and support transcripts readable during the walkthrough.
 */
import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

function randomToken(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

export type IdPrefix = 'act' | 'cus' | 'res' | 'rid' | 'ord' | 'off' | 'job' | 'pay' | 'evt' | 'sup' | 'dlc' | 'trk' | 'btc';

/** Monotonic-ish, collision-safe id: `<prefix>_<base36 time><8 random chars>`. */
export function newId(prefix: IdPrefix): string {
  const time = Date.now().toString(36);
  return `${prefix}_${time}${randomToken(8)}`;
}

export function newRequestId(): string {
  return `req_${randomToken(16)}`;
}

/** Opaque token for sharing read-only tracking links. */
export function newTrackingToken(): string {
  return `trk_${randomToken(24)}`;
}
