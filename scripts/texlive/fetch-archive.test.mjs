// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { fetchArchive } from './fetch-archive.mjs';

const mirrors = ['https://a.test/pkg', 'https://b.test/pkg'];
const digest = createHash('sha256').update('good').digest('hex');

it('requires a verified checksum even while regenerating the lock', async () => {
  const sha512 = createHash('sha512').update('good').digest('hex');
  const request = async () => new Response('good');
  await expect(fetchArchive(mirrors, sha512, 'pkg', request)).resolves.toEqual(Buffer.from('good'));
  await expect(fetchArchive(mirrors, null, 'pkg', request)).rejects.toThrow('invalid archive checksum');
});

it('tries a second mirror before backing off and retries only transient failures', async () => {
  const request = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed'))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response('good'));
  const wait = vi.fn();
  expect(await fetchArchive(mirrors, digest, 'pkg', request, wait)).toEqual(Buffer.from('good'));
  expect(request.mock.calls.map(([url]) => url)).toEqual([...mirrors, mirrors[0]]);
  expect(wait.mock.calls).toEqual([[1000]]);
});

it('bounds retries and reports both mirrors without accepting corrupt bytes', async () => {
  const request = vi.fn().mockResolvedValueOnce(new Response('bad'))
    .mockImplementation(() => new Response(null, { status: 503 }));
  const wait = vi.fn();
  await expect(fetchArchive(mirrors, digest, 'pkg', request, wait))
    .rejects.toThrow(/a\.test .*checksum mismatch.*b\.test \(attempt 3\): HTTP 503/);
  expect(request).toHaveBeenCalledTimes(4);
  expect(wait.mock.calls).toEqual([[1000], [2000]]);
});

it('recovers from a truncated response without waiting when another mirror works', async () => {
  const request = vi.fn().mockResolvedValueOnce({ ok: true, arrayBuffer: async () => { throw Error('reset'); } })
    .mockResolvedValueOnce(new Response('good'));
  const wait = vi.fn();
  await expect(fetchArchive(mirrors, digest, 'pkg', request, wait)).resolves.toEqual(Buffer.from('good'));
  expect(wait).not.toHaveBeenCalled();
});
