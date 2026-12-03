import { setTimeout as delay } from 'node:timers/promises';

// All full-stack browsers share the fixture's five logins per minute.
const loginSpacingMs = 13_000;
let lastLoginAt = -Infinity;

export async function waitForFixtureLoginSlot() {
  const remaining = lastLoginAt + loginSpacingMs - performance.now();
  if (remaining > 0) await delay(remaining);
  lastLoginAt = performance.now();
}
