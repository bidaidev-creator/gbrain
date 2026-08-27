import { describe, expect, test } from 'bun:test';
import {
  defaultLockDurationMsFor,
  defaultTimeoutMsFor,
} from '../src/core/minions/handler-timeouts.ts';

describe('facts absorb handler defaults', () => {
  for (const name of ['facts-absorb', 'facts-absorb-v2']) {
    test(`${name} gets a 10-minute timeout and 120-second lease`, () => {
      expect(defaultTimeoutMsFor(name)).toBe(10 * 60 * 1000);
      expect(defaultLockDurationMsFor(name)).toBe(120 * 1000);
    });
  }
});
