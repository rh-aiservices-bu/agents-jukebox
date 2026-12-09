import { describe, expect, it } from 'vitest';
import {
  normalizeTelegramLinkCode,
  TELEGRAM_LINK_CLAIM_TTL_SECONDS,
  TELEGRAM_LINK_CODE_ALPHABET,
  TELEGRAM_LINK_CODE_LENGTH,
  TELEGRAM_LINK_CODE_TTL_SECONDS,
  TELEGRAM_MAX_PENDING_CLAIMS,
  telegramBotLink,
  telegramChannelPath,
  telegramClaimConfirmPath,
  telegramClaimDenyPath,
  telegramLinkCodesPath,
  telegramUnlinkPath,
} from '../telegram.js';

describe('normalizeTelegramLinkCode', () => {
  it('uppercases and strips spaces and hyphens', () => {
    expect(normalizeTelegramLinkCode(' abcde-fgh1k ')).toBe('ABCDEFGH1K');
    expect(normalizeTelegramLinkCode('AB CDE FGH1K')).toBe('ABCDEFGH1K');
    expect(normalizeTelegramLinkCode('abcde-fgh1k')).toBe('ABCDEFGH1K');
  });

  it('round-trips a generated code exactly', () => {
    let state = 0x12345678;
    let code = '';
    for (let i = 0; i < TELEGRAM_LINK_CODE_LENGTH; i += 1) {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      code += TELEGRAM_LINK_CODE_ALPHABET[state % 32];
    }
    expect(normalizeTelegramLinkCode(code)).toBe(code);
  });

  it('rejects I, L, O, U, wrong lengths and non-alphabet characters', () => {
    // I, L, O and U are not in the Crockford alphabet.
    expect(normalizeTelegramLinkCode('ABCDEFGHIK')).toBeUndefined();
    expect(normalizeTelegramLinkCode('ABCDEFGHIL')).toBeUndefined();
    expect(normalizeTelegramLinkCode('ABCDEFGHIO')).toBeUndefined();
    expect(normalizeTelegramLinkCode('ABCDEFGHIU')).toBeUndefined();
    expect(normalizeTelegramLinkCode('ABCDEFGH1')).toBeUndefined();
    expect(normalizeTelegramLinkCode('ABCDEFGH1KM')).toBeUndefined();
    expect(normalizeTelegramLinkCode('ABCDEFGH1!')).toBeUndefined();
    expect(normalizeTelegramLinkCode('')).toBeUndefined();
  });
});

describe('constants', () => {
  it('a 10-character Crockford code carries 50 bits', () => {
    expect(TELEGRAM_LINK_CODE_ALPHABET).toHaveLength(32);
    expect(Math.log2(32 ** TELEGRAM_LINK_CODE_LENGTH)).toBe(50);
    expect(TELEGRAM_LINK_CODE_TTL_SECONDS).toBe(600);
    expect(TELEGRAM_LINK_CLAIM_TTL_SECONDS).toBe(900);
    expect(TELEGRAM_MAX_PENDING_CLAIMS).toBe(3);
  });
});

describe('telegramBotLink', () => {
  it('is the bot deep link with no start parameter and no code', () => {
    const link = telegramBotLink('agents_jukebox_bot');
    expect(link).toBe('https://t.me/agents_jukebox_bot');
    expect(link).not.toContain('start');
    expect(link).not.toContain('?');
  });
});

describe('path builders', () => {
  const agentId = '11111111-1111-4111-8111-111111111111';
  const claimId = '22222222-2222-4222-8222-222222222222';
  const linkId = '33333333-3333-4333-8333-333333333333';

  it('builds the exact agent channel paths', () => {
    expect(telegramChannelPath(agentId)).toBe(`/api/agents/${agentId}/channels/telegram`);
    expect(telegramLinkCodesPath(agentId)).toBe(
      `/api/agents/${agentId}/channels/telegram/link-codes`,
    );
    expect(telegramClaimConfirmPath(agentId, claimId)).toBe(
      `/api/agents/${agentId}/channels/telegram/claims/${claimId}/confirm`,
    );
    expect(telegramClaimDenyPath(agentId, claimId)).toBe(
      `/api/agents/${agentId}/channels/telegram/claims/${claimId}/deny`,
    );
    expect(telegramUnlinkPath(agentId, linkId)).toBe(
      `/api/agents/${agentId}/channels/telegram/links/${linkId}`,
    );
  });

  it('percent-encodes every id', () => {
    expect(telegramChannelPath('a/b c')).toBe('/api/agents/a%2Fb%20c/channels/telegram');
    expect(telegramClaimConfirmPath(agentId, 'x/y')).toBe(
      `/api/agents/${agentId}/channels/telegram/claims/x%2Fy/confirm`,
    );
    expect(telegramUnlinkPath('a?b', 'c#d')).toBe(
      '/api/agents/a%3Fb/channels/telegram/links/c%23d',
    );
  });
});
