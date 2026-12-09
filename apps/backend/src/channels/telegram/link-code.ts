// The Telegram link code's crypto (#390, M28 28.5; spike S24). Shape of
// `auth/tickets.ts:33,45-58`: random mint, sha256 at rest. The plaintext
// leaves the server once (the mint response); the database sees the hash
// only (invariant 3).

import { createHash, randomBytes } from 'node:crypto';

import { TELEGRAM_LINK_CODE_ALPHABET, TELEGRAM_LINK_CODE_LENGTH } from '@agents-jukebox/shared';

/** 10 chars from 32 symbols = 50 bits. One random byte per char: 256 is
 *  divisible by 32, so `byte & 31` is uniform (no rejection loop). */
export function mintTelegramLinkCode(): string {
  const bytes = randomBytes(TELEGRAM_LINK_CODE_LENGTH);
  let code = '';
  for (const byte of bytes) {
    code += TELEGRAM_LINK_CODE_ALPHABET[byte & 31];
  }
  return code;
}

/** sha256(code), lowercase hex — the only form the database sees. */
export function hashTelegramLinkCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}
