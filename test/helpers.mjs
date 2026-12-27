/**
 * Test helper: registers cases with node:test AND exposes them for the
 * in-process verification runner (test/run.mjs). This lets the suite run under
 * `node --test test/*.test.mjs` in a normal environment while also being
 * verifiable inside a sandbox that cannot spawn child test processes.
 */

import { test } from 'node:test';

export function collect() {
  const cases = [];
  return {
    cases,
    t(name, fn) {
      cases.push({ name, fn });
      test(name, fn);
    },
  };
}
