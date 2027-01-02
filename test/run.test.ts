import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { ConnectorError } from '../src/ask.ts';
import { BucketError } from '../src/bucket.ts';
import { type Parts, run, type Trial } from '../src/run.ts';
import { VoiceError } from '../src/voice.ts';

const config = {
  s3_bucket: 'show',
  s3_region: 'west',
  base_url: 'https://example.invalid',
  podcast: { title: 'Boats', description: 'Shipping news' },
  tts: { google_voice: 'Reader', google_language: 'en', speed: 1 },
  feed_max_episodes: 10,
  news_context: { s3_bucket: 'wire', s3_key: 'digest' },
  prompts: { weekday: 'Markets', weekend: 'Stories' },
  llm: JSON.stringify({ provider: 'krepis-agent', model: 'from-settings' }),
};
const digest = { date: '2028-03-07', sections: { harbour: [{ title: 'Boats are up.' }] } };
const body = 'Boats are up today. '.repeat(125).trim();

async function draft(files: Record<string, unknown> = {}, changes: Partial<Parts> = {}, trial?: Trial) {
  const stored: Record<string, unknown> = { 'wire/digest': JSON.stringify(digest), ...files };
  const asked: string[][] = [];
  const printed: string[] = [];
  const log: string[] = [];
  const done = await run(
    {
      clock: () => new Date('2028-03-07T12:00:00Z'),
      readFile: () => stringify(config),
      buckets: () => (name) => ({
        read: async (key) => {
          const value = stored[`${name}/${key}`];
          if (value instanceof Error) throw value;
          return value as string | undefined;
        },
      }),
      ask: (model) => async (system, user) => {
        asked.push([model, system, user]);
        return body;
      },
      print: (script) => {
        printed.push(script);
      },
      log: (line) => log.push(line),
      ...changes,
    },
    { settings: 'file', trial },
  );
  return { done, asked, printed, log, lines: log.map((line) => JSON.parse(line)) };
}

test("does not lose the day's opener, prompt or news, or the log line of a step", async () => {
  const { done, asked, printed, lines } = await draft();
  assert.equal(done, true);
  assert.deepEqual(printed, [`Welcome to Morning Signal. ${body}`]);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]?.slice(0, 2), ['from-settings', 'Markets']);
  assert.match(asked[0]?.[2] ?? '', /## Harbour\n- Boats are up\./);
  assert.deepEqual(lines, [
    { step: 'settings', outcome: 'ok', seconds: 0 },
    { step: 'day', outcome: 'ok', seconds: 0, day: '2028-03-07' },
    { step: 'news', outcome: 'ok', seconds: 0, words: 6 },
    { step: 'model', outcome: 'ok', seconds: 0, model: 'from-settings' },
    { step: 'script', outcome: 'ok', seconds: 0, model: 'from-settings', words: 504 },
  ]);
});

test("does not ignore the person's choice of model", async () => {
  const { asked, lines } = await draft({ 'show/schedule/model.json': '{"model":"chosen_2.x","note":1}' });
  assert.equal(asked[0]?.[0], 'chosen_2.x');
  assert.equal(lines[3].model, 'chosen_2.x');
});

test('does not stop at, hide or echo a bad model choice', async () => {
  for (const [choice, why] of [
    ['private', 'read: not JSON'],
    ['{"model":"private/value"}', 'model.json: no valid model name'],
    ['null', 'model.json: no valid model name'],
    [new Error('private'), 'read failed'],
    [new BucketError('read x: AccessDenied (HTTP 403)'), 'read x: AccessDenied (HTTP 403)'],
  ] as const) {
    const { done, asked, log, lines } = await draft({ 'show/schedule/model.json': choice });
    assert.equal(done, true);
    assert.equal(asked[0]?.[0], 'from-settings');
    assert.deepEqual(lines[3], { step: 'model', outcome: 'warning', seconds: 0, why, model: 'from-settings' });
    assert.doesNotMatch(log.join(), /private/);
  }
});

test("does not ask a model about yesterday's, missing or unreadable news", async () => {
  for (const [value, why] of [
    [JSON.stringify({ ...digest, date: '2028-03-06' }), 'news: digest is for another day'],
    [undefined, 'news: no digest in the bucket'],
    ['private', 'read: not JSON'],
  ]) {
    const { done, asked, printed, lines } = await draft({ 'wire/digest': value });
    assert.equal(done, false);
    assert.deepEqual([asked, printed], [[], []]);
    assert.deepEqual(lines.at(-1), { step: 'news', outcome: 'error', seconds: 0, why });
  }
});

test("does not log the secret in an outside part's error", async () => {
  const fail = () => {
    throw new Error('private');
  };
  for (const [changes, step, why] of [
    [{ readFile: fail }, 'settings', 'read MORNING_SIGNAL_CONFIG failed'],
    [{ buckets: fail }, 'news', 'connect failed'],
    [{ buckets: () => fail }, 'news', 'open bucket failed'],
    [{ buckets: () => () => ({ read: fail }) }, 'news', 'read failed'],
    [{ ask: () => async () => fail() }, 'script', 'writeScript: ask failed'],
    [{ print: fail }, 'script', 'print failed'],
  ] as [Partial<Parts>, string, string][]) {
    const { done, log, lines } = await draft({}, changes);
    assert.equal(done, false);
    assert.equal(lines.at(-1).step, step);
    assert.equal(lines.at(-1).why, why);
    assert.doesNotMatch(log.join(), /private/);
  }
});

test("does not log the connector's own text, or hide when it is back", async () => {
  for (const [resetsAt, why] of [
    ['2028-03-07T10:00:00+01:00', 'no answer from the connector, back at 2028-03-07T09:00:00.000Z'],
    ['private', 'no answer from the connector'],
    [undefined, 'no answer from the connector'],
  ]) {
    const ask = () => async () => {
      throw new ConnectorError('private', resetsAt);
    };
    const { done, log, lines } = await draft({}, { ask });
    assert.equal(done, false);
    assert.equal(lines.at(-1).why, why);
    assert.doesNotMatch(log.join(), /private/);
  }
});

test('does not log a secret that stands where a key of the settings should', async () => {
  for (const [changed, why] of [
    [{ private: 1 }, 'invalid setting: unknown key'],
    [{ tts: { ...config.tts, private: 1 } }, 'invalid setting: tts.unknown key'],
    [{ prompts: { weekday: 'private', weekend: ' ' } }, 'invalid setting: prompts.weekend'],
  ] as const) {
    const { done, lines } = await draft({}, { readFile: () => stringify({ ...config, ...changed }) });
    assert.equal(done, false);
    assert.deepEqual(lines, [{ step: 'settings', outcome: 'error', seconds: 0, why }]);
  }
});

test("does not log the secret in the error of opening the podcast's bucket", async () => {
  const buckets = () => (name: string) => {
    if (name === 'show') throw new Error('private');
    return { read: async () => JSON.stringify(digest) };
  };
  const { done, lines } = await draft({}, { buckets });
  assert.equal(done, true);
  assert.deepEqual(lines[3], {
    step: 'model',
    outcome: 'warning',
    seconds: 0,
    why: 'open bucket failed',
    model: 'from-settings',
  });
});

test('does not exit with 0, write to standard output or hide the reason when a draft or a trial fails', () => {
  const why = 'read MORNING_SIGNAL_CONFIG failed';
  const settings = { step: 'settings', outcome: 'error', why };
  for (const [option, expected] of [
    ['--draft', [settings]],
    ['--trial', [settings, { step: 'trial', outcome: 'error', why: `settings: ${why}` }]],
  ] as const) {
    const result = spawnSync(process.execPath, ['src/main.ts', option], { env: {}, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    const lines = result.stderr
      .trim()
      .split('\n')
      .map((text) => JSON.parse(text));
    for (const line of lines) assert.equal(typeof line.seconds, 'number');
    assert.deepEqual(
      lines.map(({ seconds, ...line }) => line),
      expected,
    );
  }
});

const feedKey = 'episodes/trial-feed.xml';
const sound = 'sound of boats';

function trialParts() {
  const objects = new Map<string, string>();
  const folders: string[] = [];
  const current = async (key: string) => {
    const text = objects.get(key);
    return text === undefined ? { version: null } : { text, version: text };
  };
  const trial: Trial = {
    voiceKey: 'name',
    bucket: () => ({
      current,
      read: async (key) => objects.get(key),
      write: async (key, body, _type, version) => {
        if (version !== undefined) assert.equal((await current(key)).version, version);
        objects.set(key, Buffer.from(body).toString());
      },
      size: async (key) => objects.get(key)?.length,
      list: async (prefix) =>
        [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key, size: 1 })),
    }),
    speak: async (_script, file) => {
      folders.push(dirname(file));
      await writeFile(file, sound);
      return 2;
    },
  };
  return { trial, objects, folders };
}

test('a trial does not miss its feed, print the script or leave its temporary folder', async () => {
  const { trial, objects, folders } = trialParts();
  const { done, printed, lines } = await draft({}, {}, trial);
  assert.equal(done, true);
  assert.deepEqual(printed, []);
  assert.match(objects.get(feedKey) ?? '', /episodes\/trial-2028-03-07-am-[0-9a-f]{16}\.mp3" length="14"/);
  assert.equal(JSON.parse(objects.get('trial/2028-03-07-am.json') ?? '').script, `Welcome to Morning Signal. ${body}`);
  assert.deepEqual([folders.length, existsSync(folders[0] ?? '')], [1, false]);
  assert.deepEqual(lines.slice(-2), [
    { step: 'voice', outcome: 'ok', seconds: 0, parts: 2, bytes: 14 },
    { step: 'trial', outcome: 'ok', seconds: 0, words: 504, bytes: 14 },
  ]);
});

test('a second trial of a day does not pay for model and voice again, but repairs the feed', async () => {
  const { trial, objects, folders } = trialParts();
  await draft({}, {}, trial);
  const before = new Map(objects);
  const old = (before.get(feedKey) ?? '').replace(/<item>.*<\/item>/s, '');
  const stale = (before.get(feedKey) ?? '').replace('length="14"', 'length="13"');
  for (const text of [before.get(feedKey), undefined, old, stale]) {
    if (text === undefined) objects.delete(feedKey);
    else objects.set(feedKey, text);
    const { done, asked, lines } = await draft({}, {}, { ...trial, voiceKey: undefined });
    assert.deepEqual([done, asked.length, folders.length], [true, 0, 1]);
    assert.deepEqual(lines.at(-1), { step: 'trial', outcome: 'ok', seconds: 0, why: 'made already' });
    assert.deepEqual(objects, before);
  }
});

test('a trial without a voice key does not ask the model, and is not taken for a made one', async () => {
  const { trial, objects } = trialParts();
  for (const voiceKey of [undefined, '', ' ']) {
    const { done, asked, lines } = await draft({}, {}, { ...trial, voiceKey });
    assert.deepEqual([done, asked.length], [false, 0]);
    const why = 'invalid setting: MORNING_SIGNAL_GOOGLE_KEY';
    assert.deepEqual(lines.at(-1), { step: 'trial', outcome: 'error', seconds: 0, why });
  }
  assert.equal((await draft({}, {}, trial)).done, true);
  assert.equal(objects.has(feedKey), true);
});

test('a failed voice does not change the feed, leave its folder or log a secret', async () => {
  for (const [error, why] of [
    [new VoiceError('speak: HTTP 403'), 'speak: HTTP 403'],
    [new Error('private'), 'voice failed'],
  ] as const) {
    const { trial, objects, folders } = trialParts();
    const speak: Trial['speak'] = async (_script, file) => {
      folders.push(dirname(file));
      throw error;
    };
    const { done, log, lines } = await draft({}, {}, { ...trial, speak });
    assert.equal(done, false);
    assert.equal(objects.size, 0);
    assert.deepEqual([folders.length, existsSync(folders[0] ?? '')], [1, false]);
    assert.deepEqual(lines.slice(-2), [
      { step: 'voice', outcome: 'error', seconds: 0, why },
      { step: 'trial', outcome: 'error', seconds: 0, why: `voice: ${why}`, words: 504 },
    ]);
    assert.doesNotMatch(log.join(), /private/);
  }
});

test('a trial that fails at its first step does not end without a line for the whole of it', async () => {
  const readFile = () => assert.fail('private');
  const { done, log, lines } = await draft({}, { readFile }, trialParts().trial);
  assert.equal(done, false);
  const why = 'read MORNING_SIGNAL_CONFIG failed';
  assert.deepEqual(lines, [
    { step: 'settings', outcome: 'error', seconds: 0, why },
    { step: 'trial', outcome: 'error', seconds: 0, why: `settings: ${why}` },
  ]);
  assert.doesNotMatch(log.join(), /private/);
});

const feedKey = 'episodes/trial-feed.xml';
const sound = 'sound of boats';

function trialParts() {
  const objects = new Map<string, string>();
  const folders: string[] = [];
  const current = async (key: string) => {
    const text = objects.get(key);
    return text === undefined ? { version: null } : { text, version: text };
  };
  const trial: Trial = {
    voiceKey: 'name',
    bucket: () => ({
      current,
      read: async (key) => objects.get(key),
      write: async (key, body, _type, version) => {
        if (version !== undefined) assert.equal((await current(key)).version, version);
        objects.set(key, Buffer.from(body).toString());
      },
      size: async (key) => objects.get(key)?.length,
      list: async (prefix) =>
        [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key, size: 1 })),
    }),
    speak: async (_script, file) => {
      folders.push(dirname(file));
      await writeFile(file, sound);
      return 2;
    },
  };
  return { trial, objects, folders };
}

test('a trial does not miss its feed, print the script or leave its temporary folder', async () => {
  const { trial, objects, folders } = trialParts();
  const { done, printed, lines } = await draft({}, {}, trial);
  assert.equal(done, true);
  assert.deepEqual(printed, []);
  assert.match(objects.get(feedKey) ?? '', /episodes\/trial-2028-03-07-am-[0-9a-f]{16}\.mp3" length="14"/);
  assert.equal(JSON.parse(objects.get('trial/2028-03-07-am.json') ?? '').script, `Welcome to Morning Signal. ${body}`);
  assert.deepEqual([folders.length, existsSync(folders[0] ?? '')], [1, false]);
  assert.deepEqual(lines.slice(-2), [
    { step: 'voice', outcome: 'ok', seconds: 0, parts: 2, bytes: 14 },
    { step: 'trial', outcome: 'ok', seconds: 0, words: 504, bytes: 14 },
  ]);
});

test('a second trial of a day does not pay for model and voice again, but repairs the feed', async () => {
  const { trial, objects, folders } = trialParts();
  await draft({}, {}, trial);
  const before = new Map(objects);
  const old = (before.get(feedKey) ?? '').replace(/<item>.*<\/item>/s, '');
  const stale = (before.get(feedKey) ?? '').replace('length="14"', 'length="13"');
  for (const text of [before.get(feedKey), undefined, old, stale]) {
    if (text === undefined) objects.delete(feedKey);
    else objects.set(feedKey, text);
    const { done, asked, lines } = await draft({}, {}, { ...trial, voiceKey: undefined });
    assert.deepEqual([done, asked.length, folders.length], [true, 0, 1]);
    assert.deepEqual(lines.at(-1), { step: 'trial', outcome: 'ok', seconds: 0, why: 'made already' });
    assert.deepEqual(objects, before);
  }
});

test('a trial without a voice key does not ask the model, and is not taken for a made one', async () => {
  const { trial, objects } = trialParts();
  for (const voiceKey of [undefined, '', ' ']) {
    const { done, asked, lines } = await draft({}, {}, { ...trial, voiceKey });
    assert.deepEqual([done, asked.length], [false, 0]);
    const why = 'invalid setting: MORNING_SIGNAL_GOOGLE_KEY';
    assert.deepEqual(lines.at(-1), { step: 'trial', outcome: 'error', seconds: 0, why });
  }
  assert.equal((await draft({}, {}, trial)).done, true);
  assert.equal(objects.has(feedKey), true);
});

test('a failed voice does not change the feed, leave its folder or log a secret', async () => {
  for (const [error, why] of [
    [new VoiceError('speak: HTTP 403'), 'speak: HTTP 403'],
    [new Error('private'), 'voice failed'],
  ] as const) {
    const { trial, objects, folders } = trialParts();
    const speak: Trial['speak'] = async (_script, file) => {
      folders.push(dirname(file));
      throw error;
    };
    const { done, log, lines } = await draft({}, {}, { ...trial, speak });
    assert.equal(done, false);
    assert.equal(objects.size, 0);
    assert.deepEqual([folders.length, existsSync(folders[0] ?? '')], [1, false]);
    assert.deepEqual(lines.slice(-2), [
      { step: 'voice', outcome: 'error', seconds: 0, why },
      { step: 'trial', outcome: 'error', seconds: 0, why: `voice: ${why}`, words: 504 },
    ]);
    assert.doesNotMatch(log.join(), /private/);
  }
});

test('a trial that fails at its first step does not end without a line for the whole of it', async () => {
  const readFile = () => assert.fail('private');
  const { done, log, lines } = await draft({}, { readFile }, trialParts().trial);
  assert.equal(done, false);
  const why = 'read MORNING_SIGNAL_CONFIG failed';
  assert.deepEqual(lines, [
    { step: 'settings', outcome: 'error', seconds: 0, why },
    { step: 'trial', outcome: 'error', seconds: 0, why: `settings: ${why}` },
  ]);
  assert.doesNotMatch(log.join(), /private/);
});
