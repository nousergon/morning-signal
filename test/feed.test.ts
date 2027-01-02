import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { XMLParser } from 'fast-xml-parser';
import { feed, lost } from '../src/feed.ts';
import input from './answers/feed-input.json' with { type: 'json' };

const { settings, episodes, now } = input;

test('keeps the Python feed including GUIDs, field order and enclosure attributes', () => {
  const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, parseTagValue: false });
  const expected = readFileSync(new URL('./answers/feed-expected.xml', import.meta.url), 'utf8');
  const made = feed(settings, episodes, now);
  assert.deepEqual(parser.parse(made, true), parser.parse(expected, true));
  assert.deepEqual(lost(expected, made, settings.feed_max_episodes), []);
});

test('a newer episode without audio takes no place in the feed', () => {
  const silent = { name: '2028-03-06', size: 0, episode: { date: '2028-03-06' } };
  assert.equal(feed(settings, [...episodes, silent], now), feed(settings, episodes, now));
});

test('uses Python defaults for optional podcast settings and the configured TTS speed', () => {
  const { base_url, feed_max_episodes, speed, podcast } = settings;
  const minimal = { title: podcast.title, description: podcast.description };
  const made = feed({ base_url, feed_max_episodes, podcast: minimal, tts: { speed } }, episodes, now);
  const defaults = { ...podcast, author: '', subcategory: '' };
  assert.equal(made, feed({ ...settings, podcast: defaults }, episodes, now));
});

function item(script: string) {
  const episode = { date: '2028-03-01', title: '“A & B” < C', audio_file: '/old/a&b.mp3', script };
  const made = feed(settings, [{ name: episode.date, size: 123, episode }], new Date(now));
  return new XMLParser({ ignoreAttributes: false }).parse(made, true).rss.channel.item;
}

test('preserves XML punctuation and curly quotes in the title, script and audio URL', () => {
  const script = '“It’s” & <sweet>.';
  const parsed = item(script);
  assert.equal(parsed.title, '“A & B” < C');
  assert.equal(parsed.description, script);
  assert.equal(parsed.guid, `${settings.base_url}/episodes/a&b.mp3`);
  assert.equal(parsed.enclosure['@_url'], parsed.guid);
  assert.equal(parsed['itunes:duration'], undefined);
});

test('counts words separated by Unicode next lines when estimating duration', () => {
  assert.equal(item('one\u0085two\u0085three\u0085four')['itunes:duration'], '00:00:01');
});

test('counts supplementary characters once before cutting back to the last space', () => {
  const prefix = `${'🚢'.repeat(497)} a`;
  assert.equal(item(`${prefix} end`).description, `${prefix}...`);
});

function rss(...ids: string[]): string {
  return `<rss><channel>${ids.map((id) => `<item><guid>${id}</guid></item>`).join('')}</channel></rss>`;
}

test('equivalent XML character references do not change a GUID', () => {
  assert.deepEqual(lost(rss('a&#38;b'), rss('a&amp;b'), 2), []);
  assert.deepEqual(lost(rss('a&#x26;b'), rss('a&amp;b'), 2), []);
  assert.deepEqual(lost(rss('<![CDATA[a&#0;b]]>'), rss('a&amp;#0;b'), 2), []);
});

test('a change to the exact GUID text cannot be hidden by whitespace trimming', () => {
  assert.deepEqual(lost(rss('a '), rss('a'), 2), ['a ']);
  assert.deepEqual(lost(rss('a&#32;'), rss('a '), 2), []);
  assert.deepEqual(lost(rss('a'), '<rss><channel>\n  </channel></rss>', 2), ['a']);
});

test('invalid XML references cannot disappear or turn into a matching GUID', () => {
  for (const id of ['a&#0;b', 'a&#xD800;b', 'a&#x110000;b', 'a&nbsp;b']) {
    assert.throws(() => lost(rss(id), rss('ab'), 2), /Cannot read RSS feed/);
  }
});

test('a bare ampersand in an enclosure URL makes the live feed unreadable', () => {
  const live = rss('a').replace('</item>', '<enclosure url="a.mp3?x=1&y=2"/></item>');
  assert.throws(() => lost(live, rss('a'), 2), /Cannot read RSS feed/);
  assert.deepEqual(lost(live.replace('&', '&amp;'), live.replace('&', '&amp;'), 2), []);
});

test('reports even the oldest missing GUID when the new feed is short', () => {
  assert.deepEqual(lost(rss('002', '001'), rss('002'), 2), ['001']);
  assert.deepEqual(lost(rss('001'), rss(), 2), ['001']);
});

test('a full feed may drop only episodes after the last shared GUID in live order', () => {
  const live = rss('b', 'c', 'a');
  assert.deepEqual(lost(live, rss('new', 'b', 'c'), 3), []);
  assert.deepEqual(lost(live, rss('new', 'b', 'a'), 3), ['c']);
  assert.deepEqual(lost(live, rss('new', 'a', 'c'), 3), ['b']);
  assert.deepEqual(lost(live, rss('new'), 1), ['b', 'c', 'a']);
});

test('a sound that was cut off since it went live cannot pass for the same episode', () => {
  const sized = (length: string) => rss('a').replace('</item>', `<enclosure url="a.mp3" length="${length}"/></item>`);
  assert.deepEqual(lost(sized('10'), sized('9'), 1), ['a']);
  assert.deepEqual(lost(sized('10'), rss('a'), 1), ['a']);
  for (const made of ['10', '11']) assert.deepEqual(lost(sized('10'), sized(made), 1), []);
  assert.throws(() => lost(sized('ten'), sized('10'), 1), /Cannot read RSS feed/);
});

test('a text that became shorter or empty since it went live cannot pass for the same episode', () => {
  const entries = [1, 2].map((day) => ({
    name: `2028-03-0${day}`,
    size: 9,
    episode: {
      date: `2028-03-0${day}`,
      title: 'All the boats of the northern harbour',
      audio_file: `${day}.mp3`,
      script: 'Boats are up. '.repeat(200),
    },
  }));
  const live = feed(settings, entries, now);
  const [first, second] = entries as [(typeof entries)[0], (typeof entries)[0]];
  const change = (episode: object) =>
    feed(settings, [{ ...first, episode: { ...first.episode, ...episode } }, second], now);
  const own = [`${settings.base_url}/episodes/1.mp3`];
  for (const script of ['', 'Boats are up. '.repeat(100)]) {
    assert.deepEqual(lost(live, change({ script }), 9), own); // The second is seen by its estimated time only.
  }
  assert.deepEqual(lost(live, change({ title: '' }), 9), own);
  assert.deepEqual(lost(live, change({ script: 'Boats are up. '.repeat(300) }), 9), []);
});

test('another address or a higher speed is no loss', () => {
  const live = feed(settings, episodes, now);
  const base_url = 'https://b.invalid';
  const moved = feed({ ...settings, base_url }, episodes, now).replaceAll(/<guid>.*?<\/guid>/g, (guid) =>
    guid.replace(base_url, settings.base_url),
  );
  assert.deepEqual(lost(live, moved, 99), []);
  assert.deepEqual(lost(live, feed({ ...settings, speed: settings.speed * 1.2 }, episodes, now), 99), []);
});

test('unreadable live XML or a missing GUID cannot pass as an empty feed', () => {
  for (const live of [
    '',
    '<rss><channel>',
    '<html/>',
    rss('a\0b'),
    rss('&#32;'),
    rss('<![CDATA[ ]]>'),
    '<rss><channel><item/></channel></rss>',
    '<rss><channel/><item><guid>old</guid></item></rss>',
    '<rss><channel/></rss><extra/>',
  ]) {
    assert.throws(() => lost(live, rss(), 2), /Cannot read RSS feed/);
  }
});
