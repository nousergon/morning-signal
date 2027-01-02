import { basename } from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import type { settings as readSettings } from './settings.ts';

type Settings = Pick<ReturnType<typeof readSettings>, 'base_url' | 'feed_max_episodes' | 'podcast'> &
  ({ speed: number } | { tts: { speed: number } });

type Entry = {
  name: string;
  size: number;
  episode: {
    date: string;
    edition?: string | null | undefined;
    generated_at?: string | null | undefined;
    audio_file?: string | null;
    title?: string | null | undefined;
    script?: string | null | undefined;
  };
};

function xml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/** Old episodes have no time of their own. */
export function published({ date, generated_at }: Pick<Entry['episode'], 'date' | 'generated_at'>) {
  return new Date(generated_at || `${date}T05:00:00Z`);
}

function utc(date: Date): string {
  return date.toUTCString().replace('GMT', '+0000');
}

function notes(script: string, date: string): string {
  if (!script) return `Morning Signal briefing for ${date}.`;
  const points = Array.from(script);
  const limit = 500;
  if (points.length <= limit) return script;
  const start = points.slice(0, limit).join('');
  const space = start.lastIndexOf(' ');
  return `${space < 0 ? start : start.slice(0, space)}...`;
}

function duration(script: string, speed: number): string {
  const words = script.match(/\P{White_Space}+/gu)?.length ?? 0;
  const seconds = Math.floor(((words / 150) * 60) / speed);
  if (!seconds) return '';
  const time = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
  return `<itunes:duration>${time}</itunes:duration>`;
}

export function feed(settings: Settings, episodes: readonly Entry[], now: Date | string): string {
  const { podcast, base_url, feed_max_episodes } = settings;
  const speed = 'speed' in settings ? settings.speed : settings.tts.speed;
  const { title, description, author = '', email, language = 'en-us', category = 'Business', subcategory } = podcast;
  const base = base_url.replace(/\/+$/, '');
  const artwork = xml(`${base}/${podcast.artwork ?? 'artwork.jpg'}`);
  const items = episodes
    .filter(({ episode }) => episode.audio_file)
    .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
    .slice(0, feed_max_episodes)
    .map(({ size, episode }) => {
      const { date, edition } = episode;
      const title = episode.title || `Morning Signal — ${date}${edition ? ` ${edition.toUpperCase()}` : ''}`;
      const script = episode.script ?? '';
      const description = xml(notes(script, date));
      const guid = xml(`${base}/episodes/${basename(episode.audio_file ?? '')}`);
      return `<item>
        <title>${xml(title)}</title>
        <description>${description}</description>
        <pubDate>${utc(published(episode))}</pubDate>
        <guid>${guid}</guid>
        <enclosure url="${guid}" length="${size}" type="audio/mpeg"/>
        <itunes:summary>${description}</itunes:summary>
        <itunes:explicit>no</itunes:explicit>
        <itunes:episodeType>full</itunes:episodeType>
        ${duration(script, speed)}
      </item>`;
    });

  return `<?xml version="1.0" encoding="utf-8"?>
<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" version="2.0">
  <channel>
    <title>${xml(title)}</title>
    <description>${xml(description)}</description>
    <language>${xml(language)}</language>
    <link>${xml(base_url)}</link>
    <generator>Morning Signal</generator>
    <lastBuildDate>${utc(new Date(now))}</lastBuildDate>
    <itunes:author>${xml(author)}</itunes:author>
    <itunes:summary>${xml(description)}</itunes:summary>
    <itunes:explicit>${podcast.explicit ? 'yes' : 'no'}</itunes:explicit>
    ${email ? `<itunes:owner><itunes:email>${xml(email)}</itunes:email><itunes:name>${xml(author)}</itunes:name></itunes:owner>` : ''}
    <itunes:category text="${xml(category)}">
      ${subcategory ? `<itunes:category text="${xml(subcategory)}"/>` : ''}
    </itunes:category>
    <itunes:image href="${artwork}"/>
    <image><url>${artwork}</url><title>${xml(title)}</title><link>${xml(base_url)}</link></image>
    ${items.join('\n')}
  </channel>
</rss>`;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  parseTagValue: false,
  trimValues: false,
  htmlEntities: true, // Decode numeric character references in GUIDs.
  ignoreDeclaration: true,
  ignorePiTags: true,
  isArray(tag, path) {
    if (tag !== 'item') return false;
    if (path !== 'rss.channel.item') throw new Error();
    return true;
  },
});

// XML 1.0 allows the same characters in literal text and numeric references.
const invalidCharacter = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

// fast-xml-parser accepts bare ampersands in attributes and drops some invalid references.
function checkReferences(text: string): void {
  const references = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|&([^;<&\s]*);|&/gu;
  for (const [match, name] of text.matchAll(references)) {
    if (match === '&') throw new Error();
    if (name === undefined || /^(amp|lt|gt|quot|apos)$/.test(name)) continue;
    if (!/^#(?:\d+|x[\da-fA-F]+)$/.test(name)) throw new Error();
    const point = Number(`0${name.slice(1)}`);
    if (invalidCharacter.test(String.fromCodePoint(point))) throw new Error();
  }
}

/** Every text of an item, by its name. Of a URL only the file, because the rest is configuration. */
function texts(value: unknown, name = '', found = new Map<string, string>()) {
  if (typeof value === 'string') found.set(name, /^https?:\/\/\S+$/.test(value) ? basename(value) : value.trim());
  else for (const [key, part] of Object.entries(value ?? {})) texts(part, `${name}/${key}`, found);
  return found;
}

type Item = { guid: string; texts: Map<string, string> };

function items(text: string): Item[] {
  try {
    if (invalidCharacter.test(text)) throw new Error();
    checkReferences(text);
    const document = parser.parse(text, true);
    if (Object.keys(document).length !== 1) throw new Error();
    const channel = document.rss.channel;
    if (typeof channel === 'string' && !channel.trim()) return [];
    if (typeof channel !== 'object' || Array.isArray(channel)) throw new Error();
    return (channel.item ?? []).map((item: { guid: unknown; enclosure?: { '@_length'?: string } }) => {
      if (typeof item.guid !== 'string' || !item.guid.trim()) throw new Error();
      if (!/^\d+$/.test(item.enclosure?.['@_length'] ?? '0')) throw new Error();
      return { guid: item.guid, texts: texts(item) };
    });
  } catch {
    throw new Error('Cannot read RSS feed');
  }
}

const time = '/itunes:duration';

/** The names of the texts that `now` lacks or has shorter. A number, or a time such as 00:10:44, counts by its value. */
function shorter(before: Item['texts'], now: Item['texts']) {
  const size = (text: string) => text.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  const isNumber = /^\d+(:\d\d)*$/;
  return [...before].flatMap(([name, old]) => {
    const text = now.get(name) ?? '';
    const less = isNumber.test(old) && isNumber.test(text) ? size(text) < size(old) : text.length < old.length;
    return less ? [name] : [];
  });
}

/**
 * The live feed's episodes that `made` lacks, or has with less: an empty script, a lost title, a sound that was cut off.
 * A file that is lost or cut off only ever makes something missing or shorter. What grew or changed is no loss.
 */
export function lost(live: string, made: string, limit: number): string[] {
  const before = items(live);
  const after = new Map(items(made).map((item) => [item.guid, item.texts]));
  const lastShared = before.findLastIndex(({ guid }) => after.has(guid));
  // Only the tail beyond a known shared episode can age out of a full feed.
  const end = after.size === limit && lastShared >= 0 ? lastShared + 1 : before.length;
  const less = before.slice(0, end).map(({ guid, texts }) => {
    const now = after.get(guid);
    return { guid, fields: now ? shorter(texts, now) : ['/guid'], long: /[1-9].*:/.test(texts.get(time) ?? '') };
  });
  // A higher speed shortens the estimated time of every episode of a minute or more, a loss that of some.
  const faster = less.every(({ fields, long }) => !long || fields.includes(time));
  return less.filter(({ fields }) => fields.some((name) => !(faster && name === time))).map(({ guid }) => guid);
}
