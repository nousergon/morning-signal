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
  });
  return withoutWhitespace(parser.parse(xml));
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
  const parsed = new XMLParser({ parseTagValue: false }).parse(xml) as {
    rss: { channel: { item: { title: string; description: string } } };
  };
  assert.equal(parsed.rss.channel.item.title, 'Boats & <lights> “today”');
  assert.equal(parsed.rss.channel.item.description, 'It’s “fine” & <sweet>.');
});

test('a missing episode is named, unless the limit drops it', () => {
  const live = feed(input.settings, input.episodes, input.now);
  const without = input.episodes.filter((entry) => entry.name !== '2028-03-04-am');
  const made = feed(input.settings, without, input.now);
  assert.deepEqual(lost(live, made, 4), ['https://podcast.example.com/episodes/2028-03-04-am.mp3']);

  const fewer = feed({ ...input.settings, feed_max_episodes: 3 }, input.episodes, input.now);
  assert.deepEqual(lost(live, fewer, 3), []);
});

test('a live feed that cannot be read is an error, not an empty feed', () => {
  const made = feed(input.settings, input.episodes, input.now);
  assert.throws(() => lost('<rss><channel>', made, 4));
  assert.throws(() => lost('', made, 4));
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

test('a live feed with more than one channel is an error, not a feed with no episodes', () => {
  const made = feed(input.settings, input.episodes, input.now);
  const item = '<item><guid>https://podcast.example.com/episodes/2028-03-05-am.mp3</guid></item>';
  const live = `<rss><channel>${item}</channel><channel>${item}</channel></rss>`;
  assert.throws(() => lost(live, made, 4), /live feed is not readable/);
});

test('a live item whose guid cannot be determined is an error, not skipped', () => {
  const made = feed(input.settings, input.episodes, input.now);
  const items = [
    '<item><enclosure url="https://podcast.example.com/episodes/2028-03-05-am.mp3" length="1" type="audio/mpeg" /></item>',
    '<item></item>',
    '<item><guid> </guid></item>',
    '<item><guid>a</guid><guid>b</guid></item>',
  ];
  for (const item of items) {
    assert.throws(() => lost(`<rss><channel>${item}</channel></rss>`, made, 4), /live feed item has no guid/);
  }
});

test('a changed audio filename is a loss, not an episode the limit drops', () => {
  const settings: Settings = { ...input.settings, feed_max_episodes: 1 };
  const newest = input.episodes.find((entry) => entry.name === '2028-03-05-am');
  assert.ok(newest);
  const live = feed(settings, [newest], input.now);
  const changed: EpisodeEntry = { ...newest, episode: { ...newest.episode, audio_file: '/x.mp3' } };
  const made = feed(settings, [changed], input.now);
  assert.deepEqual(lost(live, made, 1), ['https://podcast.example.com/episodes/2028-03-05-am.mp3']);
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
