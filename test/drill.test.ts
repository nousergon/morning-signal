import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { drill } from '../src/drill.ts';
import { settings } from '../src/settings.ts';

const show = {
  s3_bucket: 'show',
  s3_region: 'west',
  base_url: 'https://example.invalid',
  podcast: { title: 'Boats', description: 'Shipping news' },
  tts: { google_voice: 'Reader', google_language: 'en', speed: 1 },
  feed_max_episodes: 10,
  news_context: { s3_bucket: 'wire', s3_key: 'digest' },
  prompts: { weekday: 'Markets', weekend: 'Stories' },
  llm: JSON.stringify({ provider: 'krepis-agent', model: 'default' }),
};
const config = {
  prompt: 'Design {number} for {topic}',
  topics: Array.from({ length: 60 }, (_, i) => `subject-${i + 1}`),
  bucket: 'console',
  prefix: 'daily/',
};
const answer = { title: 'Design', markdown: '# Exercise', references: [] };

function setup(count = 0, options: typeof config & { model?: string } = config) {
  const files = new Map<string, string>();
  for (let i = 1; i <= count; i++) {
    files.set(`daily/${String(i).padStart(3, '0')}.json`, JSON.stringify({ day: '2027-01-01' }));
  }
  const log: string[] = [];
  const asked: string[][] = [];
  const replies: string[] = [];
  const writes: string[] = [];
  const store = {
    list: async (prefix: string) => {
      assert.equal(prefix, 'daily/');
      return Array.from(files, ([key, body]) => ({ key, size: body.length }));
    },
    read: async (key: string) => files.get(key),
    write: async (key: string, body: string | Uint8Array, type: string, version?: string | null) => {
      assert.equal(type, 'application/json');
      assert.equal(version, null);
      if (files.has(key)) throw new Error('PreconditionFailed');
      writes.push(key);
      files.set(key, String(body));
    },
  };
  const parts: Parameters<typeof drill>[0] = {
    clock: () => new Date('2027-01-03T06:00:00Z'),
    log: (line) => log.push(line),
    readFile: () => stringify({ ...show, drill: options }),
    buckets: () => (name) => {
      if (name === 'show')
        return { ...store, read: async (key) => (key === 'schedule/model.json' ? '{"model":"picked"}' : undefined) };
      assert.equal(name, 'console');
      return store;
    },
    ask: (model) => async (system, prompt) => {
      asked.push([model, system, prompt]);
      return replies.shift() ?? JSON.stringify(answer);
    },
  };
  return { files, store, parts, log, asked, replies, writes, run: () => drill(parts, 'config') };
}

test('continues at 053 despite unrelated keys, then skips the same Pacific day', async () => {
  const { files, log, asked, writes, run } = setup(52);
  files.set('daily/other/999.json', 'unrelated');
  assert.equal(await run(), 0);
  assert.deepEqual(JSON.parse(files.get('daily/053.json') ?? ''), {
    ...answer,
    number: 53,
    topic: 'subject-53',
    day: '2027-01-02',
    model: 'picked',
    imported: false,
  });
  assert.match(asked[0]?.[2] ?? '', /Design 53 for subject-53/);
  assert.deepEqual(
    log.map((line) => JSON.parse(line).step),
    ['settings', 'day', 'list', 'model', 'question', 'references', 'write', 'read'],
  );
  files.delete('daily/050.json');
  files.set('daily/054.json', '{"day":"2027-01-03"}');
  assert.equal(await run(), 0);
  assert.match(log.at(-1) ?? '', /drill skipped: already written/);
  assert.equal(asked.length, 1);
  assert.deepEqual(writes, ['daily/053.json']);
});

test('an empty reference list cannot report a successful check, even beyond the market calendar', async () => {
  const { parts, run, log, files } = setup();
  parts.clock = () => new Date('2030-07-02T06:59:00Z');
  assert.equal(await run(), 0);
  assert.equal(JSON.parse(files.get('daily/001.json') ?? '').day, '2030-07-01');
  const check = log.map((line) => JSON.parse(line)).find((line) => line.step === 'references');
  assert.equal(check.outcome, 'degraded');
  assert.equal(check.found, 0);
});

test('overlapping runs cannot replace the winner or fill an earlier gap', async () => {
  const { run, files, writes } = setup(3);
  files.delete('daily/002.json');
  await Promise.all([run(), run()]);
  assert.deepEqual(writes, ['daily/004.json']);
  assert.equal(await run(), 0);
  assert.equal(writes.length, 1);
});

test('uses the fourth topic again with a different scenario and the drill model', async () => {
  const { files, asked, run } = setup(63, { ...config, model: 'specific' });
  assert.equal(await run(), 0);
  assert.equal(asked[0]?.[0], 'specific');
  assert.match(asked[0]?.[2] ?? '', /Design 64 for subject-4.*second pass.*different scenario/s);
  assert.equal(JSON.parse(files.get('daily/064.json') ?? '').topic, 'subject-4');
});

test('follows redirects, checks each URL once and can keep no references', async (t) => {
  const missing = { title: 'Missing', url: 'https://example.invalid/missing', note: 'Gone' };
  const good = { title: 'Moved', url: 'https://example.invalid/redirect', note: 'Here' };
  const get = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === missing.url) return new Response(null, { status: 404 });
    return options.redirect === 'follow' ? new Response(null, { status: 200 }) : Response.redirect(good.url);
  });
  for (const keep of [[good], []]) {
    const { replies, files, run, asked } = setup();
    replies.push(JSON.stringify({ ...answer, references: [missing, ...keep, missing] }));
    assert.equal(await run(), 0);
    assert.deepEqual(JSON.parse(files.get('daily/001.json') ?? '').references, keep);
    assert.equal(asked.length, 1);
  }
  assert.deepEqual(
    get.mock.calls.map(({ arguments: [url] }) => url),
    [missing.url, good.url, missing.url],
  );
  for (const {
    arguments: [, options],
  } of get.mock.calls) {
    assert.equal(options?.method, 'GET');
    assert.ok(options?.signal instanceof AbortSignal);
  }
});

test('retries malformed answers once without writing or logging rejected text', async () => {
  const { run, replies, asked, files, log } = setup();
  replies.push('private', 'private');
  assert.equal(await run(), 1);
  assert.equal(asked.length, 2);
  assert.equal(files.size, 0);
  assert.doesNotMatch(log.join(''), /private/);
  replies.push(JSON.stringify({ ...answer, references: [{}] }));
  assert.equal(await run(), 0);
  assert.equal(asked.length, 4);
});

test('a failed write leaves the number free, and a missing read-back fails the run', async () => {
  const { run, files, store, log } = setup();
  const write = store.write;
  store.write = async () => {
    throw new Error('private');
  };
  assert.equal(await run(), 1);
  assert.equal(files.size, 0);
  assert.doesNotMatch(log.join(''), /private/);
  store.write = write;
  const read = store.read;
  store.read = async () => undefined;
  assert.equal(await run(), 1);
  assert.equal(files.size, 1);
  store.read = read;
  assert.equal(await run(), 0);
  assert.equal(files.size, 1);
});

test('a partial or misnumbered drill cannot count as today’s completed drill', async () => {
  const { run, files, asked, writes } = setup();
  const day = '2027-01-02';
  for (const entry of [{ day }, { ...answer, day, number: 2, topic: 'subject-2', model: 'picked', imported: false }]) {
    files.set('daily/001.json', JSON.stringify(entry));
    assert.equal(await run(), 1);
  }
  assert.deepEqual([asked, writes], [[], []]);
});

test('a damaged day stops the run before asking or writing', async () => {
  const { run, files, asked, writes } = setup();
  files.set('daily/001.json', '{"day":"2027-02-29"}');
  assert.equal(await run(), 1);
  assert.deepEqual([asked, writes], [[], []]);
});

test('the show needs no drill, but --drill reports the missing setting and exits 2', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'drill-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const path = join(folder, 'settings.yaml');
  writeFileSync(path, stringify(show));
  const result = spawnSync(process.execPath, ['src/main.ts', '--drill'], {
    env: { MORNING_SIGNAL_CONFIG: path },
    encoding: 'utf8',
  });
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stderr).why, 'drill setting missing');
  assert.throws(() => settings(stringify({ ...show, drill: { ...config, topics: [] } })), /drill.topics/);
});
