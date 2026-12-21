import { describe, expect, it } from 'vitest';

import { mayUseConsole } from '../auth/session.js';

const ADMIN = '/agents-jukebox-admins';
const USERS = '/agents-jukebox-users';

describe('mayUseConsole (#627)', () => {
  it('is always true when the setting is off', () => {
    expect(mayUseConsole([], { adminGroup: ADMIN })).toBe(true);
    expect(mayUseConsole([], { adminGroup: ADMIN, allowedGroups: undefined })).toBe(true);
  });

  const on = { adminGroup: ADMIN, allowedGroups: [USERS] };
  it.each([
    ['a member', [USERS], true],
    ['an administrator who is not listed', [ADMIN], true],
    ['no groups at all', [], false],
    ['a nested subgroup of the listed group', [`${USERS}/team-a`], false],
    ['a prefixed look-alike', [`/x${USERS}`], false],
    ['a short name', ['agents-jukebox-users'], false],
    ['an unrelated group', ['/other'], false],
  ])('with the setting on: %s -> %s', (_label, groups, expected) => {
    expect(mayUseConsole(groups, on)).toBe(expected);
  });

  it('works without an admin group', () => {
    const cfg = { adminGroup: undefined, allowedGroups: [USERS] };
    expect(mayUseConsole([USERS], cfg)).toBe(true);
    expect(mayUseConsole([ADMIN], cfg)).toBe(false);
  });
});
