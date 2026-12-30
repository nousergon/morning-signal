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
  const silent = { name: '2028-03-06', size: 0, episode: { date: '2028-03-06' } };
  const made = feed(settings, [...episodes, silent], now);
  assert.deepEqual(parser.parse(made, true), parser.parse(expected, true));
  assert.deepEqual(lost(expected, made, settings.feed_max_episodes), []);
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

test('invalid XML references cannot disappear or turn into a matching GUID', () => {
  for (const id of ['a&#0;b', 'a&#xD800;b', 'a&#x110000;b', 'a&nbsp;b']) {
    assert.throws(() => lost(rss(id), rss('ab'), 2), /Cannot read RSS feed/);
  }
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

test('unreadable live XML or a missing GUID cannot pass as an empty feed', () => {
  for (const live of [
    '',
    '<rss><channel>',
    '<html/>',
    '<rss><channel><item/></channel></rss>',
    '<rss><channel/><item><guid>old</guid></item></rss>',
    '<rss><channel/></rss><extra/>',
  ]) {
    assert.throws(() => lost(live, rss(), 2), /Cannot read RSS feed/);
  }
});
