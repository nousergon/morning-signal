import assert from 'node:assert/strict';
import { test } from 'node:test';
import { XMLParser } from 'fast-xml-parser';
import { publishTrial } from '../src/publish.ts';
import input from './answers/feed-input.json' with { type: 'json' };

const { settings } = input;
const episode = {
  date: '2028-03-05',
  edition: 'am',
  generated_at: '2028-03-05T14:00:00Z',
  title: null,
  script: 'Boats in the harbour.',
} as const;
const sound = Uint8Array.of(1, 2, 3);
const audio = 'episodes/trial-2028-03-05-am.mp3';
const record = 'trial/2028-03-05-am.json';
const rss = 'episodes/trial-feed.xml';

function memory() {
  const objects = new Map<string, string | Uint8Array>();
  const types = new Map<string, string>();
  const writes: string[] = [];
  return {
    objects,
    writes,
    types,
    async write(key: string, body: string | Uint8Array, type: string) {
      writes.push(key);
      objects.set(key, body);
      types.set(key, type);
    },
    async read(key: string) {
      const body = objects.get(key);
      return body === undefined ? undefined : Buffer.from(body).toString();
    },
    async size(key: string) {
      const body = objects.get(key);
      return body === undefined ? undefined : Buffer.byteLength(body);
    },
    async list(prefix: string) {
      return [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, body]) => ({ key, size: Buffer.byteLength(body) }));
    },
    channel() {
      const parser = new XMLParser({ ignoreAttributes: false, isArray: (tag) => tag === 'item' });
      return parser.parse(String(objects.get(rss)), true).rss.channel;
    },
  };
}

test('publishes only the trial audio, plain archive names and playable feed, in order', async () => {
  const store = memory();
  store.objects.set('episodes/2028-03-05-am.mp3', sound);
  await publishTrial(store, settings, episode, sound);
  assert.deepEqual(store.writes, [audio, record, rss]);
  assert.deepEqual([...store.types.values()], ['audio/mpeg', 'application/json', 'application/rss+xml']);
  assert.deepEqual(store.objects.get(audio), sound);
  assert.deepEqual(JSON.parse(String(store.objects.get(record))), {
    ...episode,
    script_file: '2028-03-05-am.md',
    audio_file: 'trial-2028-03-05-am.mp3',
  });
  const channel = store.channel();
  assert.equal(channel.title, `${settings.podcast.title} (trial)`);
  const [item] = channel.item;
  assert.equal(item.description, episode.script);
  assert.equal(item.guid, `${settings.base_url}/${audio}`);
  assert.deepEqual(item.enclosure, { '@_url': item.guid, '@_length': '3', '@_type': 'audio/mpeg' });
});

for (const completed of [1, 2, 3]) {
  test(`retry after ${completed} writes replaces the same episode without duplicating it`, async () => {
    const store = memory();
    const first = publishTrial(
      {
        ...store,
        async write(...args) {
          if (store.writes.length === completed) throw new Error('stopped');
          await store.write(...args);
        },
      },
      settings,
      episode,
      sound,
    );
    if (completed < 3) await assert.rejects(first, /stopped/);
    else await first;

    await publishTrial(store, settings, { ...episode, script: 'Revised.' }, Uint8Array.of(4));
    assert.deepEqual(store.writes.slice(completed), [audio, record, rss]);
    const items = store.channel().item;
    assert.equal(items.length, 1);
    assert.equal(items[0].description, 'Revised.');
    assert.equal(items[0].enclosure['@_length'], '1');
  });
}

test('overlapping retries leave a single item for the same episode', async () => {
  const store = memory();
  await Promise.all([publishTrial(store, settings, episode, sound), publishTrial(store, settings, episode, sound)]);
  assert.equal(store.channel().item.length, 1);
  assert.equal(store.objects.size, 3);
});

const tomorrow = { ...episode, date: '2028-03-06', generated_at: '2028-03-06T14:00:00Z', title: 'New boats' };

test('the next day retains the earlier episode with its own audio length', async () => {
  const store = memory();
  await publishTrial(store, settings, episode, sound);
  await publishTrial(store, settings, tomorrow, Uint8Array.of(1));
  const [latest, previous] = store.channel().item;
  assert.equal(latest.title, tomorrow.title);
  assert.equal(previous.guid, `${settings.base_url}/${audio}`);
  assert.equal(previous.enclosure['@_length'], '3');
});

test('damaged archive data names the key without exposing contents or replacing the feed', async () => {
  const store = memory();
  await publishTrial(store, settings, episode, sound);
  const original = store.objects.get(rss);
  for (const bad of [
    'private',
    '{}',
    JSON.stringify({ ...episode, audio_file: 'other.mp3', script_file: 'other.md' }),
  ]) {
    store.objects.set(record, bad);
    await assert.rejects(publishTrial(store, settings, tomorrow, sound), { message: `Invalid episode in ${record}` });
    assert.equal(store.objects.get(rss), original);
  }
});

test('a same-day retry reports a damaged record before overwriting it', async () => {
  const store = memory();
  store.objects.set(record, '');
  await assert.rejects(publishTrial(store, settings, episode, sound), { message: `Invalid episode in ${record}` });
  assert.deepEqual(store.writes, []);
});

test('a missing older recording prevents publishing a broken enclosure', async () => {
  const store = memory();
  await publishTrial(store, settings, episode, sound);
  store.objects.delete(audio);
  await assert.rejects(publishTrial(store, settings, tomorrow, sound), /Missing or empty audio/);
});

test('missing archive metadata cannot silently remove a published episode', async () => {
  const store = memory();
  await publishTrial(store, settings, episode, sound);
  store.objects.delete(record);
  await assert.rejects(publishTrial(store, settings, tomorrow, sound), /lose a published episode/);
  assert.deepEqual(store.writes, [audio, record, rss]);
});

test('an invalid XML character in a revision leaves the published recording and script intact', async () => {
  const store = memory();
  await publishTrial(store, settings, episode, sound);
  await assert.rejects(
    publishTrial(store, settings, { ...episode, script: 'Broken\u0000text' }, Uint8Array.of(4)),
    /Cannot read RSS feed/,
  );
  assert.deepEqual(store.writes, [audio, record, rss]);
});

test('rejects empty audio before replacing any object', async () => {
  const store = memory();
  await assert.rejects(publishTrial(store, settings, episode, new Uint8Array()), /empty audio/);
  assert.deepEqual(store.writes, []);
});

test('a one-item feed can rotate when the previous episode is still archived', async () => {
  const store = memory();
  const limited = { ...settings, feed_max_episodes: 1 };
  await publishTrial(store, limited, episode, sound);
  await publishTrial(store, limited, tomorrow, sound);
  const items = store.channel().item;
  assert.equal(items.length, 1);
  assert.equal(items[0].title, tomorrow.title);
});

test('an episode outside the feed limit cannot pass verification', async () => {
  const store = memory();
  await publishTrial(store, settings, tomorrow, sound);
  await assert.rejects(publishTrial(store, { ...settings, feed_max_episodes: 1 }, episode, sound), /omits episode/);
});

for (const key of [rss, audio]) {
  test(`detects loss of ${key} after writing the feed`, async () => {
    const store = memory();
    await assert.rejects(
      publishTrial(
        {
          ...store,
          async write(...args) {
            await store.write(...args);
            if (args[0] === rss) store.objects.delete(key);
          },
        },
        settings,
        episode,
        sound,
      ),
      /verification failed/,
    );
  });
}
