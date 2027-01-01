import assert from 'node:assert/strict';
import { test } from 'node:test';
import { episodeDay } from '../src/day.ts';
import { news } from '../src/script.ts';
import { search } from '../src/search.ts';

const weekday = episodeDay(new Date('2028-03-01T12:00:00Z'));
const options = { router: 'https://relay.invalid/', key: 'invented-token' };
const boats = { name: 'boats', query: 'boat races' };
const story = {
  title: 'Race',
  url: 'https://www.paper.invalid/race',
  content: 'Boats win.',
  published_date: '2028-02-29',
};

test('sends the previous civil date and keeps the article on one bounded news line', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const content = `First\r\n## Second\u2028${'x'.repeat(600)}`;
  const fetch = t.mock.fn<typeof globalThis.fetch>(async () => Response.json({ results: [{ ...story, content }] }));
  const result = await search([boats], weekday, { ...options, fetch });
  const [url, init] = fetch.mock.calls[0]?.arguments ?? [];
  assert.equal(url, 'https://relay.invalid/v1/search');
  assert.equal(init?.method, 'POST');
  assert.equal(init?.redirect, 'manual');
  assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer sk-${options.key}`);
  assert.equal(new Headers(init?.headers).get('Content-Type'), 'application/json');
  assert.deepEqual(JSON.parse(String(init?.body)), {
    query: boats.query,
    topic: 'news',
    max_results: 5,
    start_date: '2028-02-29',
    filter_by_published_date: true,
  });
  assert.deepEqual(timeout.mock.calls[0]?.arguments, [20_000]);
  assert.equal(init?.signal, timeout.mock.calls[0]?.result);
  assert.equal(
    news({ date: weekday.day, sections: result.sections }, weekday),
    `## Boats\n- Race (paper.invalid, 2028-02-29) — First ## Second ${'x'.repeat(484)}`,
  );
});

test('limits eight searches to three in flight and keeps six successes after two failures', async () => {
  const searches = Array.from({ length: 8 }, (_, i) => ({ name: `group${i}`, query: String(i) }));
  let active = 0;
  let peak = 0;
  let calls = 0;
  const result = await search(searches, weekday, {
    ...options,
    fetch: async (_, init) => {
      calls++;
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      const { query } = JSON.parse(String(init?.body));
      if (query === '1') throw new TypeError(options.key);
      if (query === '5') return new Response(options.key, { status: 403 });
      return Response.json({ results: [{ ...story, url: story.url + query }] });
    },
  });
  assert.equal(peak, 3);
  assert.equal(calls, 9);
  assert.deepEqual(Object.keys(result.sections), ['group0', 'group2', 'group3', 'group4', 'group6', 'group7']);
  assert.deepEqual(result.failed, ['group1', 'group5']);
  assert.deepEqual(result.empty, []);
  assert.ok(!JSON.stringify(result).includes(options.key));
});

test('retries transient failures once with a fresh deadline and the three-day weekend window', async (t) => {
  const weekend = episodeDay(new Date('2028-03-04T12:00:00Z'));
  for (const status of [429, 503, 200]) {
    const fetch = t.mock.fn<typeof globalThis.fetch>(async () =>
      Response.json({ results: [{ ...story, published_date: 'Wed, 01 Mar 2028 00:00:00 GMT' }] }),
    );
    fetch.mock.mockImplementationOnce(async () => {
      if (status !== 200) return new Response(null, { status });
      return new Response(
        new ReadableStream({ start: (controller) => controller.error(new TypeError('disconnected')) }),
      );
    });
    const result = await search([boats], weekend, { ...options, fetch });
    assert.equal(result.sections.boats?.length, 1);
    assert.equal(fetch.mock.callCount(), 2);
    const [first, second] = fetch.mock.calls.map((call) => call.arguments[1]);
    assert.notEqual(first?.signal, second?.signal);
    assert.equal(first?.body, second?.body);
    assert.equal(JSON.parse(String(second?.body)).start_date, '2028-03-01');
  }
});

test('assigns shared addresses in search order and preserves distinct stories under a repeated name', async () => {
  const other = { name: 'other', query: 'water' };
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const result = await search([boats, other, boats], weekday, {
    ...options,
    fetch: async () => {
      const index = calls++;
      if (index === 0) await gate.promise;
      if (index === 2) gate.resolve();
      return Response.json({ results: [index === 2 ? { ...story, url: `${story.url}2`, title: 'Final' } : story] });
    },
  });
  assert.deepEqual(result.empty, ['other']);
  assert.deepEqual(Object.keys(result.sections), ['boats']);
  assert.deepEqual(
    result.sections.boats?.map((item) => item.title),
    ['Race', 'Final'],
  );
});

test('rejects partial responses and stale or unreadable publication dates', async () => {
  for (const response of [
    Response.json({ results: [story] }, { status: 206 }),
    Response.json({ results: [{ ...story, published_date: '2028-02-28T23:59:59Z' }] }),
    Response.json({ results: [{ ...story, published_date: 'unknown' }] }),
  ]) {
    const result = await search([boats], weekday, { ...options, fetch: async () => response });
    assert.deepEqual(result, { sections: {}, failed: ['boats'], empty: [] });
  }
});

test('distinguishes no matches from malformed or key-bearing answers without exposing the key', async (t) => {
  for (const results of [[], undefined, [story, { ...story, url: 'bad' }], [{ ...story, content: options.key }]]) {
    const fetch = t.mock.fn(async () => Response.json({ results }));
    const result = await search([boats], weekday, { ...options, fetch });
    const empty = results?.length === 0;
    assert.deepEqual(result, { sections: {}, failed: empty ? [] : ['boats'], empty: empty ? ['boats'] : [] });
    assert.equal(fetch.mock.callCount(), 1);
  }
  await assert.rejects(
    search([{ ...boats, name: options.key }], weekday, { ...options, fetch: async () => Response.json({}) }),
    {
      message: 'search: invalid settings',
    },
  );
});
