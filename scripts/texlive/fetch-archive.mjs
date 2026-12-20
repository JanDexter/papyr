import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Normal builds use the lock's SHA-256. Lock generation uses TeX Live's
// SHA-512 until the new SHA-256 values have been computed.
export function archiveDigest(bytes, expected) {
  if (typeof expected !== 'string' || !/^(?:[a-f0-9]{64}|[a-f0-9]{128})$/.test(expected)) {
    throw new Error('Missing or invalid archive checksum');
  }
  return createHash(expected.length === 128 ? 'sha512' : 'sha256').update(bytes).digest('hex');
}

// Prefer another mirror immediately. Only retry transient failures, after
// every mirror has had a chance to serve the pinned archive.
export async function fetchArchive(urls, expected, name, request = fetch, wait = delay) {
  const errors = [];
  let pending = urls;
  for (let round = 0; round < 3 && pending.length; round++) {
    if (round) await wait(1000 * 2 ** (round - 1));
    const retry = [];
    for (const url of pending) {
      let retryable = true;
      try {
        const res = await request(url, { signal: AbortSignal.timeout(120_000) });
        if (!res.ok) {
          retryable = [408, 429, 500, 502, 503, 504].includes(res.status);
          await res.body?.cancel().catch(() => {});
          throw new Error(`HTTP ${res.status}`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        retryable = false;
        const got = archiveDigest(buf, expected);
        if (got !== expected) throw new Error(`checksum mismatch: expected ${expected}, got ${got}`);
        return buf;
      } catch (error) {
        errors.push(`${new URL(url).host} (attempt ${round + 1}): ${error.cause?.code ?? error.message}`);
        if (retryable) retry.push(url);
      }
    }
    pending = retry;
  }
  throw new Error(`Failed to download ${name}: ${errors.join('; ')}`);
}
