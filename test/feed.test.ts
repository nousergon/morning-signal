import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { XMLParser } from 'fast-xml-parser';
import { feed, lost } from '../src/feed.ts';

type Settings = Parameters<typeof feed>[0];
type EpisodeEntry = Parameters<typeof feed>[1][number];

const input = JSON.parse(readFileSync(new URL('./answers/feed-input.json', import.meta.url), 'utf8')) as {
  settings: Settings;
  episodes: EpisodeEntry[];
  now: string;
};

function isWhitespaceText(node: unknown): boolean {
  if (typeof node === 'string') return node.trim() === '';
  if (typeof node !== 'object' || node === null) return false;
  const keys = Object.keys(node);
  if (keys.length !== 1 || keys[0] !== '#text') return false;
  const text = (node as Record<string, unknown>)['#text'];
  return typeof text === 'string' && text.trim() === '';
}

function withoutWhitespace(node: unknown): unknown {
  if (Array.isArray(node)) return node.filter((child) => !isWhitespaceText(child)).map(withoutWhitespace);
  if (typeof node !== 'object' || node === null) return node;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) cleaned[key] = withoutWhitespace(value);
  return cleaned;
}

function ordered(xml: string): unknown {
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    trimValues: false,
    htmlEntities: true,
  });
  return withoutWhitespace(parser.parse(xml));
}

function parsed(xml: string): Record<string, unknown> {
  return new XMLParser({ parseTagValue: false, htmlEntities: true }).parse(xml) as Record<string, unknown>;
}

test('the invented input makes the same feed as the Python version', () => {
  const made = feed(input.settings, input.episodes, input.now);
  const expected = readFileSync(new URL('./answers/feed-expected.xml', import.meta.url), 'utf8');
  assert.deepEqual(ordered(made), ordered(expected));
});

test('a title and a script keep &, < and curly quotes through the parser', () => {
  const settings: Settings = {
    podcast: { title: 'A & B', description: 'C < D', author: 'E', language: 'en-us' },
    base_url: 'https://podcast.example.com',
    speed: 1,
    feed_max_episodes: 1,
  };
  const episode: EpisodeEntry = {
    name: '2028-03-01',
    size: 10,
    episode: {
      date: '2028-03-01',
      generated_at: '2028-03-01T13:05:00+00:00',
      audio_file: '/old/2028-03-01.mp3',
      title: 'Boats & <lights> “today”',
      script: 'It’s “fine” & <sweet>.',
    },
  };
  const xml = feed(settings, [episode], '2028-03-01T14:00:00Z');
  const channel = (parsed(xml).rss as { channel: { item: { title: string; description: string } } }).channel;
  assert.equal(channel.item.title, 'Boats & <lights> “today”');
  assert.equal(channel.item.description, 'It’s “fine” & <sweet>.');
});

test('a category attribute keeps a tab and a newline through the parser', () => {
  const settings: Settings = {
    ...input.settings,
    podcast: { ...input.settings.podcast, category: 'News\tand\nTalk', subcategory: 'A\tB' },
  };
  const xml = feed(settings, input.episodes, input.now);
  assert.ok(xml.includes('text="News&#09;and&#10;Talk"'));
  assert.ok(xml.includes('text="A&#09;B"'));
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    trimValues: false,
    htmlEntities: true,
  });
  const nodes: unknown[] = parser.parse(xml) as unknown[];
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) walk(child);
    } else if (typeof value === 'object' && value !== null) {
      const record = value as Record<string, unknown>;
      const attrs = record[':@'];
      if (typeof attrs === 'object' && attrs !== null && '@_text' in attrs) {
        found.push(String((attrs as Record<string, unknown>)['@_text']));
      }
      for (const child of Object.values(record)) walk(child);
    }
  };
  walk(nodes);
  assert.ok(found.includes('News\tand\nTalk'));
  assert.ok(found.includes('A\tB'));
});

test('a missing episode is named, unless the limit drops it', () => {
  const live = feed(input.settings, input.episodes, input.now);
  const without = input.episodes.filter((entry) => entry.name !== '2028-03-04-am');
  const made = feed(input.settings, without, input.now);
  assert.deepEqual(lost(live, made, 4), ['https://podcast.example.com/episodes/2028-03-04-am.mp3']);

  const fewer = feed({ ...input.settings, feed_max_episodes: 3 }, input.episodes, input.now);
  assert.deepEqual(lost(live, fewer, 3), []);
});

test('normal rotation by the cap is no loss, but a gap inside the cap is', () => {
  const newest = input.episodes.find((entry) => entry.name === '2028-03-05-am');
  assert.ok(newest);
  const nextDay: EpisodeEntry = {
    ...newest,
    name: '2028-03-06-am',
    episode: {
      ...newest.episode,
      date: '2028-03-06',
      generated_at: '2028-03-06T13:05:00+00:00',
      audio_file: '/old/place/2028-03-06-am.mp3',
      title: null,
      script: '',
    },
  };
  const one = { ...input.settings, feed_max_episodes: 1 };
  const liveOne = feed(one, input.episodes, input.now);
  const madeOne = feed(one, [...input.episodes, nextDay], input.now);
  assert.deepEqual(lost(liveOne, madeOne, 1), []);

  const live = feed(input.settings, input.episodes, input.now);
  const gap: EpisodeEntry[] = [
    nextDay,
    {
      ...nextDay,
      name: '2028-03-01',
      episode: { ...nextDay.episode, date: '2028-03-01', audio_file: '/old/place/2028-03-01.mp3' },
    },
  ];
  const two = { ...input.settings, feed_max_episodes: 2 };
  assert.deepEqual(lost(live, feed(two, gap, input.now), 2), [
    'https://podcast.example.com/episodes/2028-03-05-am.mp3',
    'https://podcast.example.com/episodes/2028-03-04-am.mp3',
    'https://podcast.example.com/episodes/2028-03-02-pm.mp3',
    'https://podcast.example.com/episodes/2028-03-02-am.mp3',
  ]);
});

test('an oldest-kept name cutoff exempts the episode it dropped', () => {
  const live = feed(input.settings, input.episodes, input.now);
  const fewer = feed({ ...input.settings, feed_max_episodes: 3 }, input.episodes, input.now);
  assert.deepEqual(lost(live, fewer, '2028-03-02-pm'), []);
});

test('a changed audio filename is a loss, not an episode the cap drops', () => {
  const settings: Settings = { ...input.settings, feed_max_episodes: 1 };
  const newest = input.episodes.find((entry) => entry.name === '2028-03-05-am');
  assert.ok(newest);
  const live = feed(settings, [newest], input.now);
  const changed: EpisodeEntry = { ...newest, episode: { ...newest.episode, audio_file: '/x.mp3' } };
  const made = feed(settings, [changed], input.now);
  assert.deepEqual(lost(live, made, 1), ['https://podcast.example.com/episodes/2028-03-05-am.mp3']);
});

test('a smaller enclosure, show notes or duration is a loss even when the guid survives', () => {
  const live = feed(input.settings, input.episodes, input.now);
  const shorter = input.episodes.map((entry) => {
    if (entry.name === '2028-03-04-am') {
      return {
        ...entry,
        size: entry.size - 1,
        episode: { ...entry.episode, script: 'Short.' },
      };
    }
    return entry;
  });
  const losses = lost(live, feed(input.settings, shorter, input.now), 4);
  assert.ok(losses.some((loss) => loss.startsWith('https://podcast.example.com/episodes/2028-03-04-am.mp3: ')));
  assert.ok(losses.some((loss) => loss.includes('length')));
  assert.ok(losses.some((loss) => loss.includes('description')));
  assert.ok(losses.some((loss) => loss.includes('duration')));
});

test('a live feed that cannot be read is an error, not an empty feed', () => {
  const made = feed(input.settings, input.episodes, input.now);
  assert.throws(() => lost('<rss><channel>', made, 4));
  assert.throws(() => lost('', made, 4));
  assert.throws(() => lost('<rss><channel></channel><item><guid>u</guid></item></rss>', made, 4));
  assert.throws(() => lost('<rss><channel></channel><channel></channel></rss>', made, 4));
  for (const item of [
    '<item><enclosure url="https://podcast.example.com/episodes/2028-03-05-am.mp3" length="1" type="audio/mpeg" /></item>',
    '<item></item>',
    '<item><guid> </guid></item>',
    '<item><guid>a</guid><guid>b</guid></item>',
    '<item><guid>a<child /></guid></item>',
  ]) {
    assert.throws(() => lost(`<rss><channel>${item}</channel></rss>`, made, 4));
  }
});

test('a live feed with invalid UTF-8 is an error, not text with replacement characters', () => {
  const made = feed(input.settings, input.episodes, input.now);
  const prefix = new TextEncoder().encode('<rss><channel><item><title>');
  const suffix = new TextEncoder().encode(
    '</title><guid>https://podcast.example.com/episodes/2028-03-05-am.mp3</guid></item></channel></rss>',
  );
  const live = new Uint8Array([...prefix, 0xff, ...suffix]);
  assert.throws(() => lost(live, made, 4), /live feed is not readable/);
});

test('a missing size or duplicate episode name is an error, not a silent zero or repeated guid', () => {
  const episode = input.episodes[0];
  assert.ok(episode);
  assert.throws(() => feed(input.settings, [{ ...episode, size: undefined as unknown as number }], input.now));
  const newest = input.episodes[input.episodes.length - 1];
  assert.ok(newest);
  const two = { ...input.settings, feed_max_episodes: 2 };
  assert.throws(() => feed(two, [...input.episodes, newest], input.now), /duplicate episode name/);
});

test('duration counts words by Python whitespace, not JavaScript whitespace', () => {
  const settings: Settings = {
    podcast: { title: 'A', description: 'B' },
    base_url: 'https://podcast.example.com',
    speed: 1,
    feed_max_episodes: 1,
  };
  const base: EpisodeEntry = {
    name: '2028-03-01',
    size: 1,
    episode: {
      date: '2028-03-01',
      generated_at: '2028-03-01T13:05:00+00:00',
      audio_file: '/old/2028-03-01.mp3',
    },
  };
  const nextLine = feed(
    settings,
    [{ ...base, episode: { ...base.episode, script: 'one\u0085two\u0085three\u0085four' } }],
    input.now,
  );
  assert.ok(nextLine.includes('<itunes:duration>00:00:01</itunes:duration>'));
  const byteOrder = feed(settings, [{ ...base, episode: { ...base.episode, script: 'one\uFEFFtwo' } }], input.now);
  assert.ok(!byteOrder.includes('<itunes:duration>'));
});

test('an invalid date error does not repeat the rejected metadata value', () => {
  const original = input.episodes[0];
  assert.ok(original);
  const badDate = 'not-a-date-secret';
  const episode: EpisodeEntry = { ...original, episode: { ...original.episode, date: badDate, generated_at: '' } };
  assert.throws(
    () => feed(input.settings, [episode], input.now),
    (error: unknown) =>
      error instanceof Error && error.message === 'invalid episode date' && !error.message.includes(badDate),
  );
});

test('a legacy S3 prefix stays in episode identities and artwork but leaves channel links alone', () => {
  const entry = input.episodes[0];
  assert.ok(entry);
  const settings = { ...input.settings, base_url: `${input.settings.base_url}/`, s3_prefix: '/podcast/' };
  const xml = feed(settings, [entry], input.now);
  const { channel } = new XMLParser({ ignoreAttributes: false }).parse(xml).rss;
  const base = `${settings.base_url}podcast/`;
  assert.equal(channel.link, settings.base_url);
  assert.equal(channel.image.link, settings.base_url);
  assert.equal(channel.image.url, base + settings.podcast.artwork);
  assert.equal(channel['itunes:image']['@_href'], channel.image.url);
  assert.equal(channel.item.guid, `${base}episodes/${entry.name}.mp3`);
  assert.equal(channel.item.enclosure['@_url'], channel.item.guid);
});

test('only a valid script-only episode can be skipped before applying the cap', () => {
  const first = input.episodes[0];
  assert.ok(first);
  const settings = { ...input.settings, feed_max_episodes: 1 };
  const next = { ...first, name: '2028-03-02', episode: { date: '2028-03-02' } };
  assert.equal(feed(settings, [first, next], input.now), feed(settings, [first], input.now));
  for (const episode of [null, undefined, []]) {
    const broken = { ...next, episode } as unknown as EpisodeEntry;
    assert.throws(() => feed(settings, [first, broken], input.now), /invalid episode metadata/);
  }
});

test('different source directories cannot give two episodes the same guid', () => {
  const first = input.episodes[0];
  assert.ok(first);
  const copy = {
    name: '2028-03-02',
    size: first.size,
    episode: { date: '2028-03-02', audio_file: `/new/${first.name}.mp3` },
  };
  assert.throws(() => feed(input.settings, [first, copy], input.now), /duplicate episode audio/);
});

test('custom titles and identical generation times do not block normal rotation', () => {
  const settings = { ...input.settings, feed_max_episodes: 3 };
  const days = [10, 11, 12, 13].map((day) => {
    const date = `2026-05-${day}`;
    const name = `${date}-am`;
    return { name, size: 1, episode: { date, title: 'Special', generated_at: input.now, audio_file: `${name}.mp3` } };
  });
  const live = feed(settings, days.slice(0, 3), input.now);
  const made = feed(settings, days, input.now);
  assert.deepEqual(lost(live, made, 3), []);
  assert.deepEqual(lost(live, made, '2026-05-11-am'), []);
});

test('renaming custom audio and changing its title cannot age out the same metadata name', () => {
  const entry = input.episodes.find(({ name }) => name === '2028-03-04-am');
  assert.ok(entry);
  const settings = { ...input.settings, feed_max_episodes: 1 };
  const changed = { ...entry, episode: { ...entry.episode, title: 'New', audio_file: '/x.mp3' } };
  const made = feed(settings, [changed], input.now);
  const live = feed(settings, [entry], input.now);
  for (const limit of [1, entry.name]) {
    assert.deepEqual(lost(live, made, limit), [`${settings.base_url}/episodes/${entry.name}.mp3`]);
  }
  const newer = feed(settings, input.episodes, input.now);
  assert.deepEqual(lost(Buffer.from(made), newer, 1), []);
});

test('a malformed or inconsistent cutoff cannot excuse a missing catalogue', () => {
  const live = feed(input.settings, input.episodes, input.now);
  const empty = feed(input.settings, [], input.now);
  for (const limit of ['unknown', '2028-02-31-am', '2028-03-06', -1, 1.5, Number.NaN]) {
    assert.throws(() => lost(live, empty, limit), /invalid feed/);
  }
});

test('a waiting remake can be shorter on retry but cannot lose fields or audio', () => {
  const entry = input.episodes.find(({ name }) => name === '2028-03-04-am');
  assert.ok(entry);
  const live = feed(input.settings, [entry], input.now);
  const remake = {
    ...entry,
    size: 1,
    episode: { ...entry.episode, title: 'T', script: 'One two three four.', published_at: null },
  };
  const made = feed(input.settings, [...input.episodes.filter((e) => e.name !== entry.name), remake], input.now);
  const fresh = new Set([`${entry.name}.mp3`]);
  assert.ok(lost(live, made, 4).length > 0);
  assert.deepEqual(lost(live, made, 4, fresh), []);
  const broken = feed(
    input.settings,
    [{ ...remake, size: 0, episode: { ...remake.episode, script: 'Short.' } }],
    input.now,
  );
  const losses = lost(live, broken, 4, fresh);
  assert.ok(losses.some((loss) => loss.includes('duration')));
  assert.ok(losses.some((loss) => loss.includes('length')));
  assert.deepEqual(lost(live, feed(input.settings, [], input.now), 4, fresh), [
    `${input.settings.base_url}/episodes/${entry.name}.mp3`,
  ]);
});
