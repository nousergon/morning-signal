import assert from 'node:assert/strict';
import { test } from 'node:test';
import { XMLParser } from 'fast-xml-parser';
import { type Place, publish as publishAt } from '../src/publish.ts';
import input from './answers/feed-input.json' with { type: 'json' };

const settings = { ...input.settings, s3_bucket: 'harbour' };
const episode = {
  date: '2028-03-05',
  edition: 'am',
  generated_at: '2028-03-05T14:00:00Z',
  title: null,
  script: 'Boats in the harbour.',
} as const;
const tomorrow = { ...episode, date: '2028-03-06', generated_at: '2028-03-06T14:00:00Z', title: 'New boats' };
const sound = Uint8Array.of(1, 2, 3);
const audio = 'episodes/trial-2028-03-05-am-039058c6f2c0cb49.mp3';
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
    async write(key: string, body: string | Uint8Array, type: string, version?: string | null) {
      if (version !== undefined && (await this.current(key)).version !== version) throw new Error(`refused ${key}`);
      writes.push(key);
      objects.set(key, body);
      types.set(key, type);
    },
    async read(key: string) {
      return (await this.current(key)).text;
    },
    async current(key: string) {
      const body = objects.get(key);
      if (body === undefined) return { version: null };
      const text = Buffer.from(body).toString();
      return { text, version: `of ${text}` };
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
    channel(rss = 'episodes/trial-feed.xml') {
      const parser = new XMLParser({ ignoreAttributes: false, isArray: (tag) => tag === 'item' });
      return parser.parse(String(objects.get(rss)), true).rss.channel;
    },
  };
}

type Episode = { date: string; edition: 'am'; generated_at: string; title: string | null; script: string };

function publish(
  store: ReturnType<typeof memory>,
  to: typeof settings,
  { date, edition, ...text }: Episode,
  mp3: Uint8Array,
  place: Place = 'trial',
) {
  return publishAt(place, store, to, { date, edition }, async () => ({ ...text, mp3 }));
}

test('publishes only the trial audio, plain archive names and playable feed, in order', async () => {
  const store = memory();
  store.objects.set('episodes/2028-03-05-am.mp3', sound);
  await publish(store, settings, episode, sound);
  assert.deepEqual(store.writes, [audio, record, rss]);
  assert.deepEqual([...store.types.values()], ['audio/mpeg', 'application/json', 'application/rss+xml']);
  assert.deepEqual(store.objects.get(audio), sound);
  assert.deepEqual(JSON.parse(String(store.objects.get(record))), {
    ...episode,
    script_file: '2028-03-05-am.md',
    audio_file: audio.replace('episodes/', ''),
    audio_bytes: 3,
  });
  const channel = store.channel();
  assert.equal(channel.title, `${settings.podcast.title} (trial)`);
  const [item] = channel.item;
  assert.equal(item.description, episode.script);
  assert.equal(item.guid, `${settings.base_url}/${audio}`);
  assert.deepEqual(item.enclosure, { '@_url': item.guid, '@_length': '3', '@_type': 'audio/mpeg' });
});

for (const completed of [0, 1, 2, 3]) {
  test(`a run that stopped after ${completed} writes is taken up without replacing anything published`, async () => {
    const store = memory();
    await publish(store, settings, episode, sound);
    const original = new Map(store.objects);
    store.writes.length = 0;
    const write = async (...args: Parameters<typeof store.write>) => {
      if (store.writes.length === completed) throw new Error('stopped');
      await store.write(...args);
    };
    const first = publish({ ...store, write }, settings, tomorrow, sound);
    if (completed < 3) {
      await assert.rejects(first, /stopped/);
      assert.equal(store.objects.get(rss), original.get(rss));
    } else await first;

    const entered = completed > 1;
    const second = await publish(store, settings, { ...tomorrow, script: 'Revised.' }, Uint8Array.of(4));
    assert.equal(second, !entered);
    const old = audio.replace('05-am', '06-am');
    const made = entered ? old : 'episodes/trial-2028-03-06-am-e52d9c508c502347.mp3';
    const rest = ['trial/2028-03-06-am.json', rss];
    assert.deepEqual(store.writes, entered || completed ? [...new Set([old, made]), ...rest] : [made, ...rest]);
    for (const key of [audio, record]) assert.deepEqual(store.objects.get(key), original.get(key));
    const items = store.channel().item;
    assert.deepEqual(
      items.map((item: { guid: string }) => item.guid),
      [`${settings.base_url}/${made}`, `${settings.base_url}/${audio}`],
    );
    assert.equal(items[0].description, entered ? tomorrow.script : 'Revised.');
    assert.equal(items[0].enclosure['@_length'], entered ? '3' : '1');
  });
}

test('a write that lands after its run has ended cannot replace or hide anything published since', async () => {
  for (const late of [1, 2, 3]) {
    const store = memory();
    await publish(store, settings, episode, sound);
    let land = async () => {};
    let calls = 0;
    const write = async (...args: Parameters<typeof store.write>) => {
      if (++calls < late) return store.write(...args);
      land = () => store.write(...args);
      throw new Error('stopped');
    };
    await assert.rejects(publish({ ...store, write }, settings, tomorrow, sound), /stopped/);
    await publish(store, settings, tomorrow, Uint8Array.of(4));
    await publish(store, settings, { ...tomorrow, date: '2028-03-07' }, sound);
    const before = new Map(store.objects);
    if (late === 1) await land();
    else await assert.rejects(land(), /refused/);
    for (const [key, body] of before) assert.equal(store.objects.get(key), body);
  }
});

test('an impossible day is refused before any paid work, and a day brings nothing else into the episode', async () => {
  const store = memory();
  const bad = { ...episode, date: '2028-02-31' };
  await assert.rejects(
    publishAt('trial', store, settings, bad, async () => assert.fail()),
    /Invalid day/,
  );
  await publishAt('trial', store, settings, tomorrow, async () => ({ ...episode, mp3: sound }));
  assert.equal(store.channel().item[0].title, 'Morning Signal — 2028-03-06 AM');
});

test('a second run beside the first one is refused before it can pay for anything or write', async () => {
  const store = memory();
  await publishAt('trial', store, settings, episode, async () => {
    const other = { ...settings, base_url: `${settings.base_url}/` };
    await assert.rejects(
      publishAt('trial', store, other, tomorrow, async () => assert.fail()),
      /another run is at work/,
    );
    return { ...episode, mp3: sound };
  });
  assert.deepEqual(store.writes, [audio, record, rss]);
});

test('a feed that is behind its archive is written again, and one that is not stays as it is', async () => {
  const store = memory();
  await publish(store, settings, episode, sound);
  const good = String(store.objects.get(rss));
  for (const behind of [good.replace(/<item>.*<\/item>/s, ''), good.replace('<language>', '<language>old-'), good]) {
    store.objects.set(rss, behind);
    store.writes.length = 0;
    assert.equal(await publish(store, settings, episode, sound), false);
    assert.deepEqual(store.writes, behind === good ? [] : [rss]);
    assert.equal(store.objects.get(rss), good);
  }
});

for (const [key, damage, writes] of [
  [audio, sound.slice(1), [audio]],
  [record, '{}', [audio, record]],
  [rss, '', [audio, record, rss]],
] as const) {
  test(`a damaged write of ${key} stops publication there`, async () => {
    const store = memory();
    const write = async (...args: Parameters<typeof store.write>) => {
      await store.write(...args);
      if (args[0] === key) store.objects.set(key, damage);
    };
    await assert.rejects(publish({ ...store, write }, settings, episode, sound), /Verification failed/);
    assert.deepEqual(store.writes, writes);
  });
}

test('a published episode without its entry or recording stops the run instead of being made again', async () => {
  for (const [gone, message] of [
    [[record], /lose a published episode/],
    [[audio], /Missing or damaged audio/],
    [[audio, rss], /Missing or damaged audio/],
  ] as const) {
    for (const next of [episode, tomorrow]) {
      const store = memory();
      await publish(store, settings, episode, sound);
      for (const key of gone) store.objects.delete(key);
      await assert.rejects(
        publishAt('trial', store, settings, next, async () => assert.fail()),
        message,
      );
      assert.deepEqual(store.writes, [audio, record, rss]);
    }
  }
});

test('a recording that was shortened later stops the run instead of changing the feed', async () => {
  const store = memory();
  await publish(store, settings, episode, sound);
  store.objects.set(audio, sound.slice(1));
  await assert.rejects(publish(store, settings, episode, sound), /damaged audio/);
  assert.deepEqual(store.writes, [audio, record, rss]);
});

test('damaged archive data names the key without exposing contents or replacing the feed', async () => {
  const store = memory();
  await publish(store, settings, episode, sound);
  const original = store.objects.get(rss);
  for (const bad of [
    'private',
    '{}',
    String(store.objects.get(record)).replace('trial-2028-03-05', 'trial-2028-03-04'),
    String(store.objects.get(record)).replace('.mp3', '-private.mp3'),
    String(store.objects.get(record)).replace('trial-2028-03-05-am-', ''),
    String(store.objects.get(record)).replace('trial-2028-03-05', 'private-trial-2028-03-05'),
  ]) {
    store.objects.set(record, bad);
    await assert.rejects(publish(store, settings, tomorrow, sound), { message: `Invalid episode in ${record}` });
    assert.equal(store.objects.get(rss), original);
  }
});

test('a file that does not belong into the archive stops the run without its name in the error', async () => {
  for (const key of [
    'private',
    'private.json',
    '2028-02-31-am.json',
    '2028-03-05-xm.json',
    '2028-03-05-am.json.json',
  ]) {
    const store = memory();
    store.objects.set(`trial/${key}`, '{}');
    await assert.rejects(publish(store, settings, episode, sound), { message: 'Unknown file in trial/' });
    assert.deepEqual(store.writes, []);
  }
});

test('a same-day retry reports a damaged record before overwriting it', async () => {
  const store = memory();
  store.objects.set(record, '');
  await assert.rejects(publish(store, settings, episode, sound), { message: `Invalid episode in ${record}` });
  assert.deepEqual(store.writes, []);
});

test('an invalid XML character in a script stops publication before anything is written', async () => {
  const store = memory();
  await publish(store, settings, episode, sound);
  await assert.rejects(
    publish(store, settings, { ...tomorrow, script: 'Broken\u0000text' }, Uint8Array.of(4)),
    /Cannot read RSS feed/,
  );
  assert.deepEqual(store.writes, [audio, record, rss]);
});

test('rejects empty audio before replacing any object', async () => {
  const store = memory();
  await assert.rejects(publish(store, settings, episode, new Uint8Array()), /empty audio/);
  assert.deepEqual(store.writes, []);
});

test('a one-item feed can rotate when the previous episode is still archived', async () => {
  const store = memory();
  const limited = { ...settings, feed_max_episodes: 1 };
  await publish(store, limited, episode, sound);
  await publish(store, limited, tomorrow, sound);
  const items = store.channel().item;
  assert.equal(items.length, 1);
  assert.equal(items[0].title, tomorrow.title);
});

test('an episode outside the feed limit cannot pass verification', async () => {
  const store = memory();
  await publish(store, settings, tomorrow, sound);
  const limited = { ...settings, feed_max_episodes: 1 };
  await assert.rejects(publish(store, limited, episode, sound), /omits the episode/);
  await publish(store, settings, episode, sound);
  await assert.rejects(publish(store, limited, episode, sound), /omits the episode/);
});

test('the show and the trial of one day do not touch or count each other', async () => {
  const store = memory();
  const made = audio.replace('trial-', '');
  await publish(store, settings, episode, sound);
  const trial = new Map(store.objects);
  store.writes.length = 0;
  assert.equal(await publish(store, settings, episode, sound, 'show'), true);
  assert.deepEqual(store.writes, [made, 'archive/2028-03-05-am.json', 'feed.xml']);
  for (const [key, body] of trial) assert.equal(store.objects.get(key), body);
  const { title, item } = store.channel('feed.xml');
  assert.deepEqual(
    [title, item.map(({ guid }: { guid: string }) => guid)],
    [settings.podcast.title, [`${settings.base_url}/${made}`]],
  );
  assert.equal(await publish(store, settings, episode, Uint8Array.of(4), 'show'), false);
  assert.equal(store.writes.length, 3);
});

// The Python version's entries: of now, and the oldest.
function show() {
  const store = memory();
  const recent = { date: '2028-03-04', edition: 'pm', generated_at: '2028-03-04T14:00:00.123456+00:00', title: null };
  for (const entry of [
    { ...recent, script: 'Old boats. '.repeat(20), script_file: '/home/show/2028-03-04-pm.md', published_at: null },
    { date: '2028-03-03', edition: 'am', generated_at: '', title: null, script: '' },
    { date: '2028-03-02' },
  ]) {
    const name = 'edition' in entry ? `${entry.date}-${entry.edition}` : entry.date;
    store.objects.set(`archive/${name}.json`, JSON.stringify({ ...entry, audio_file: `/home/show/${name}.mp3` }));
    store.objects.set(`episodes/${name}.mp3`, sound);
  }
  return store;
}

test("the show's episode follows all those of the Python version, which stay as they are", async () => {
  const store = show();
  const before = new Map(store.objects);
  const made = audio.replace('trial-', '');
  assert.equal(await publish(store, settings, episode, sound, 'show'), true);
  assert.deepEqual(store.writes, [made, 'archive/2028-03-05-am.json', 'feed.xml']);
  const { title, item } = store.channel('feed.xml');
  assert.equal(title, settings.podcast.title);
  assert.deepEqual(
    item.map(({ guid }: { guid: string }) => guid.replace(`${settings.base_url}/`, '')),
    [made, 'episodes/2028-03-04-pm.mp3', 'episodes/2028-03-03-am.mp3', 'episodes/2028-03-02.mp3'],
  );
  for (const [key, body] of before) assert.equal(store.objects.get(key), body);
  assert.equal(await publish(store, settings, episode, Uint8Array.of(4), 'show'), false);
  assert.equal(store.writes.length, 3);
});

test('a Python episode that was lost, emptied or cut off since it went live stops the run before it pays', async () => {
  for (const damage of [
    (store: ReturnType<typeof memory>) => store.objects.delete('archive/2028-03-04-pm.json'),
    (store: ReturnType<typeof memory>) => store.objects.set('episodes/2028-03-04-pm.mp3', sound.slice(1)),
    (store: ReturnType<typeof memory>) => {
      const entry = { date: '2028-03-04', edition: 'pm', title: null, script: '', audio_file: '2028-03-04-pm.mp3' };
      store.objects.set('archive/2028-03-04-pm.json', JSON.stringify(entry));
    },
  ]) {
    const store = show();
    await publish(store, settings, episode, sound, 'show');
    damage(store);
    const next = { date: tomorrow.date, edition: 'am' } as const;
    await assert.rejects(
      publishAt('show', store, settings, next, async () => assert.fail()),
      /lose a published episode/,
    );
    assert.equal(store.writes.length, 3);
  }
});

test("the trial's archive takes no entry in the Python version's form", async () => {
  const entry = { ...episode, script_file: '2028-03-05-am.md', audio_file: audio.replace('episodes/', '') };
  for (const [name, more, message] of [
    ['2028-03-05-am', {}, `Invalid episode in ${record}`],
    ['2028-03-05', { edition: undefined, audio_bytes: 3 }, 'Unknown file in trial/'],
  ] as const) {
    const store = memory();
    store.objects.set(audio, sound);
    store.objects.set(`trial/${name}.json`, JSON.stringify({ ...entry, ...more }));
    await assert.rejects(publish(store, settings, tomorrow, sound), { message });
  }
});
