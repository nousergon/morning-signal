import assert from 'node:assert/strict';
import { test } from 'node:test';
import { XMLParser } from 'fast-xml-parser';
import { finishTrial, publishTrial } from '../src/publish.ts';
import input from './answers/feed-input.json' with { type: 'json' };

const { settings } = input;
const episode = {
  date: '2028-03-05',
  edition: 'am',
  generated_at: '2028-03-05T14:00:00Z',
  title: null,
  script: 'Boats in the harbour.',
} as const;
const tomorrow = { ...episode, date: '2028-03-06', generated_at: '2028-03-06T14:00:00Z', title: 'New boats' };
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
  test(`a run after ${completed} writes ends with the episode in the feed once`, async () => {
    const store = memory();
    await publishTrial(store, settings, episode, sound);
    const original = new Map(store.objects);
    store.writes.length = 0;
    const first = publishTrial(
      {
        ...store,
        async write(...args) {
          if (store.writes.length === completed) throw new Error('stopped');
          await store.write(...args);
        },
      },
      settings,
      tomorrow,
      sound,
    );
    if (completed < 3) {
      await assert.rejects(first, /stopped/);
      assert.equal(store.objects.get(rss), original.get(rss));
      for (const item of store.channel().item) {
        const key = new URL(item.enclosure['@_url']).pathname.slice(1);
        assert.ok(await store.size(key));
      }
    } else await first;

    // Only a day without an entry is made again; else its own recording and script stay.
    const again = { ...tomorrow, script: 'Revised.' };
    const entered = completed > 1;
    assert.equal(await finishTrial(store, settings, tomorrow), entered);
    if (entered) {
      await assert.rejects(publishTrial(store, settings, again, Uint8Array.of(4)), /Made already/);
    } else await publishTrial(store, settings, again, Uint8Array.of(4));
    const keys = ['episodes/trial-2028-03-06-am.mp3', 'trial/2028-03-06-am.json', rss];
    assert.deepEqual(store.writes, entered ? keys : [keys[0], ...keys]);
    for (const key of [audio, record]) assert.deepEqual(store.objects.get(key), original.get(key));
    const items = store.channel().item;
    assert.deepEqual(
      items.map((item: { guid: string }) => item.guid),
      [`${settings.base_url}/${keys[0]}`, `${settings.base_url}/${audio}`],
    );
    assert.equal(items[0].description, entered ? tomorrow.script : 'Revised.');
    assert.equal(items[0].enclosure['@_length'], entered ? '3' : '1');
  });
}

test('overlapping retries leave a single item for the same episode', async () => {
  const store = memory();
  await Promise.all([publishTrial(store, settings, episode, sound), publishTrial(store, settings, episode, sound)]);
  assert.equal(store.channel().item.length, 1);
  assert.equal(store.objects.size, 3);
});

test('overlapping days include both stored episodes with their own audio lengths', async () => {
  const store = memory();
  await Promise.all([
    publishTrial(store, settings, episode, sound),
    publishTrial(store, settings, tomorrow, Uint8Array.of(1)),
  ]);
  const [latest, previous] = store.channel().item;
  assert.equal(latest.title, tomorrow.title);
  assert.equal(latest.enclosure['@_length'], '1');
  assert.equal(previous.guid, `${settings.base_url}/${audio}`);
  assert.equal(previous.enclosure['@_length'], '3');
});

test('a delayed feed write cannot remove a day published while the write was in flight', async () => {
  const store = memory();
  let delayed = true;
  await publishTrial(
    {
      ...store,
      async write(...args) {
        if (args[0] === rss && delayed) {
          delayed = false;
          await publishTrial(store, settings, tomorrow, Uint8Array.of(4));
        }
        await store.write(...args);
      },
    },
    settings,
    episode,
    sound,
  );
  const items = store.channel().item;
  assert.equal(items.length, 2);
  assert.equal(items[0].title, tomorrow.title);
  assert.equal(items[1].guid, `${settings.base_url}/${audio}`);
});

test('a shorter recording stops publication before its entry makes it count', async () => {
  const store = memory();
  await assert.rejects(
    publishTrial(
      {
        ...store,
        async write(...args) {
          await store.write(...args);
          if (args[0] === audio) store.objects.set(audio, sound.slice(1));
        },
      },
      settings,
      episode,
      sound,
    ),
    /audio verification failed/,
  );
  assert.deepEqual(store.writes, [audio]);
});

for (const script of [null, 'Earlier version.']) {
  test(`a ${script ? 'stale' : 'damaged'} archive write stops publication before the feed changes`, async () => {
    const store = memory();
    await assert.rejects(
      publishTrial(
        {
          ...store,
          async write(...args) {
            await store.write(...args);
            if (args[0] === record) {
              const saved = JSON.parse(String(args[1]));
              store.objects.set(record, JSON.stringify({ ...saved, script }));
            }
          },
        },
        settings,
        episode,
        sound,
      ),
      { message: `${script ? 'Unexpected' : 'Invalid'} episode in ${record}` },
    );
    assert.deepEqual(store.writes, [audio, record]);
  });
}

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

test('an invalid XML character in a script stops publication before anything is written', async () => {
  const store = memory();
  await publishTrial(store, settings, episode, sound);
  await assert.rejects(
    publishTrial(store, settings, { ...tomorrow, script: 'Broken\u0000text' }, Uint8Array.of(4)),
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
  const limited = { ...settings, feed_max_episodes: 1 };
  await assert.rejects(publishTrial(store, limited, episode, sound), /omits episode/);
  await publishTrial(store, settings, episode, sound);
  await assert.rejects(finishTrial(store, limited, episode), /omits episode/);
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

test('a published episode without its entry or recording stops the run instead of being made again', async () => {
  for (const [key, message] of [
    [record, /lose a published episode/],
    [audio, /Missing or empty audio/],
  ] as const) {
    const store = memory();
    await publishTrial(store, settings, episode, sound);
    store.objects.delete(key);
    await assert.rejects(finishTrial(store, settings, episode), message);
    assert.deepEqual(store.writes, [audio, record, rss]);
  }
});
