import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CloudRunJobTrigger,
  MIN_TRIGGER_INTERVAL_MS,
} from '../src/dispatch-trigger.js';

test('job trigger uses the metadata token, skips bursts and retries after a failure', async () => {
  let clock = 1_000_000,
    status = 200;
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith('http://metadata.google.internal/'))
      return Response.json({ access_token: 'token-1', expires_in: 3600 });
    return new Response('{}', { status });
  }) as typeof fetch;
  const trigger = new CloudRunJobTrigger(
    'projects/p/locations/r/jobs/j',
    fetcher,
    () => clock,
  );
  const runUrl = 'https://run.googleapis.com/v2/projects/p/locations/r/jobs/j:run';
  const tokens = () =>
    calls.filter((call) => call.url.startsWith('http://metadata')).length;

  await trigger.run();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]!.init?.headers, { 'Metadata-Flavor': 'Google' });
  assert.equal(calls[1]!.url, runUrl);
  assert.equal(calls[1]!.init?.method, 'POST');
  assert.equal(
    (calls[1]!.init?.headers as Record<string, string>).authorization,
    'Bearer token-1',
  );

  clock += MIN_TRIGGER_INTERVAL_MS - 1;
  await trigger.run();
  assert.equal(calls.length, 2, 'a burst inside the interval starts one Job');

  clock += 1;
  status = 403;
  await assert.rejects(trigger.run(), /HTTP 403/);
  status = 200;
  await trigger.run();
  assert.equal(calls.length, 4, 'a failed start does not suppress the next one');
  assert.equal(tokens(), 1, 'the token is reused until it nears expiry');

  clock += 3600 * 1000;
  await trigger.run();
  assert.equal(tokens(), 2);
});
