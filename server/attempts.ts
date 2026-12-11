// Counting attempts (sign-in, codes, password checks) per key, such as an address or a
// login, within a window: 15 minutes unless said. In memory: each instance counts its own.
const attempts = new Map<string, { count: number; reset: number }>();
const WINDOW = 15 * 60_000;

/**
 * Counts an attempt *before* the login is tried, so a burst of parallel requests
 * can't all slip under the limit while the first is still waiting on the server.
 * Returns false when the key is over its limit.
 */
export function take(key: string, max: number, windowMs = WINDOW): boolean {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.reset < now) {
    attempts.set(key, { count: 1, reset: now + windowMs });
    return true;
  }
  if (entry.count >= max) return false;
  entry.count++;
  return true;
}

/** A successful login doesn't count against the account or the address. */
export function giveBack(key: string) {
  const entry = attempts.get(key);
  if (entry && entry.count > 0) entry.count--;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) if (v.reset < now) attempts.delete(k);
}, 60_000).unref();
