import { describe, expect, test } from 'bun:test';
import { normalizeOriginProfile, resolveLocalOriginProfile } from '../src/core/origin-profile.ts';

describe('origin profile identity', () => {
  test('normalizes stable identifiers and rejects unsafe or ambiguous values', () => {
    expect(normalizeOriginProfile('  Profile-A_1.Example ')).toBe('profile-a_1.example');
    expect(normalizeOriginProfile('')).toBeUndefined();
    expect(normalizeOriginProfile('../profile-a')).toBeUndefined();
    expect(normalizeOriginProfile('profile/a')).toBeUndefined();
    expect(normalizeOriginProfile('x'.repeat(65))).toBeUndefined();
    expect(normalizeOriginProfile(42)).toBeUndefined();
  });

  test('resolves explicit GBrain identity before Hermes process identity', () => {
    expect(resolveLocalOriginProfile({
      GBRAIN_ORIGIN_PROFILE: 'Explicit',
      HERMES_PROFILE: 'Hermes-Profile',
      HERMES_HOME: '/tmp/.hermes/profiles/home-profile',
    } as NodeJS.ProcessEnv)).toBe('explicit');
  });

  test('resolves Hermes profile and default-home layouts without fabricating identity', () => {
    expect(resolveLocalOriginProfile({ HERMES_PROFILE: 'Profile-B' } as NodeJS.ProcessEnv)).toBe('profile-b');
    expect(resolveLocalOriginProfile({ HERMES_HOME: '/tmp/.hermes' } as NodeJS.ProcessEnv)).toBe('default');
    expect(resolveLocalOriginProfile({ HERMES_HOME: '/tmp/.hermes/profiles/Profile-B' } as NodeJS.ProcessEnv)).toBe('profile-b');
    expect(resolveLocalOriginProfile({ HERMES_HOME: '/tmp/not-hermes' } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(resolveLocalOriginProfile({} as NodeJS.ProcessEnv)).toBeUndefined();
  });
});
