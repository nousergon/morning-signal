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
