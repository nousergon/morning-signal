/** Makes the podcast feed, and names what a new feed would take from its readers. */

import { basename } from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

const ITUNES_NS = 'http://www.itunes.com/dtds/podcast-1.0.dtd';
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export interface Podcast {
  title: string;
  description: string;
  author?: string;
  email?: string;
  language?: string;
  category?: string;
  subcategory?: string;
  explicit?: boolean;
  artwork?: string;
}

export interface Settings {
  podcast: Podcast;
  base_url: string;
  speed?: number;
  feed_max_episodes?: number;
  s3_prefix?: string;
  tts?: { speed?: number };
}

export interface Episode {
  date: string;
  edition?: string | null;
  generated_at?: string | null;
  script?: string | null;
  audio_file?: string | null;
  title?: string | null;
  script_file?: string | null;
  published_at?: string | null;
  [key: string]: unknown;
}

export interface EpisodeEntry {
  name: string;
  size: number;
  episode: Episode;
}

interface DateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  offset: number | null;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

function parseIso(value: string): DateParts | null {
  const match = ISO_DATE.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4] ?? 0);
  const minute = Number(match[5] ?? 0);
  const second = Number(match[6] ?? 0);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  const zone = match[7];
  let offset: number | null = null;
  if (zone) {
    if (zone === 'Z') {
      offset = 0;
    } else {
      const sign = zone.startsWith('-') ? -1 : 1;
      const digits = zone.slice(1).replace(':', '');
      const offsetHours = Number(digits.slice(0, 2));
      const offsetMinutes = Number(digits.slice(2, 4));
      if (offsetHours > 23 || offsetMinutes > 59) return null;
      offset = sign * (offsetHours * 60 + offsetMinutes);
    }
  }
  return { year, month, day, hour, minute, second, offset };
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function zoneOffset(offset: number | null): string {
  if (offset === null) return '-0000';
  const minutes = Math.abs(offset);
  return `${offset < 0 ? '-' : '+'}${pad2(Math.floor(minutes / 60))}${pad2(minutes % 60)}`;
}

function formatHttp(parts: DateParts): string {
  const weekday = DAYS[new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay()] ?? '';
  const month = MONTHS[parts.month - 1] ?? '';
  const year = String(parts.year).padStart(4, '0');
  const time = `${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}`;
  return `${weekday}, ${pad2(parts.day)} ${month} ${year} ${time} ${zoneOffset(parts.offset)}`;
}

function nowParts(now: Date | string): DateParts {
  if (now instanceof Date) {
    if (Number.isNaN(now.getTime())) throw new Error('invalid now');
    return {
      year: now.getUTCFullYear(),
      month: now.getUTCMonth() + 1,
      day: now.getUTCDate(),
      hour: now.getUTCHours(),
      minute: now.getUTCMinutes(),
      second: now.getUTCSeconds(),
      offset: 0,
    };
  }
  const parsed = parseIso(now);
  if (!parsed) throw new Error('invalid now');
  return { ...parsed, offset: parsed.offset ?? 0 };
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function descriptionFor(raw: string, date: string): string {
  if (!raw) return `Morning Signal briefing for ${date}.`;
  const chars = Array.from(raw);
  if (chars.length <= 500) return raw;
  const first = chars.slice(0, 500);
  const cut = first.lastIndexOf(' ');
  return `${(cut === -1 ? first : first.slice(0, cut)).join('')}...`;
}

export function feed(settings: Settings, episodes: EpisodeEntry[], now: Date | string): string {
  const pc = settings.podcast;
  const baseUrl = settings.base_url;
  const prefix = (settings.s3_prefix ?? '').replace(/^\/+|\/+$/g, '');
  const url = (path: string): string => `${baseUrl.replace(/\/+$/, '')}/${prefix ? `${prefix}/` : ''}${path}`;
  const limit = settings.feed_max_episodes ?? 90;
  const speed = Number(settings.speed ?? settings.tts?.speed ?? 1) || 1;

  const shown = [...episodes]
    .filter((entry) => Boolean(entry.episode?.audio_file))
    .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
    .slice(0, Math.max(0, limit));

  const lines: string[] = [];
  const add = (indent: string, tag: string, text: string): void => {
    lines.push(`${indent}<${tag}>${escapeXml(text)}</${tag}>`);
  };

  lines.push('<?xml version="1.0" encoding="utf-8"?>');
  lines.push(`<rss xmlns:itunes="${ITUNES_NS}" version="2.0">`);
  lines.push('  <channel>');
  add('    ', 'title', pc.title);
  add('    ', 'description', pc.description);
  add('    ', 'language', pc.language ?? 'en-us');
  add('    ', 'link', baseUrl);
  add('    ', 'generator', 'Morning Signal');
  add('    ', 'lastBuildDate', formatHttp(nowParts(now)));
  add('    ', 'itunes:author', pc.author ?? '');
  add('    ', 'itunes:summary', pc.description);
  add('    ', 'itunes:explicit', pc.explicit ? 'yes' : 'no');

  if (pc.email) {
    lines.push('    <itunes:owner>');
    add('      ', 'itunes:email', pc.email);
    add('      ', 'itunes:name', pc.author ?? '');
    lines.push('    </itunes:owner>');
  }

  const category = pc.category ?? 'Business';
  if (pc.subcategory) {
    lines.push(`    <itunes:category text="${escapeXml(category)}">`);
    lines.push(`      <itunes:category text="${escapeXml(pc.subcategory)}" />`);
    lines.push('    </itunes:category>');
  } else {
    lines.push(`    <itunes:category text="${escapeXml(category)}" />`);
  }

  const artworkFile = pc.artwork ?? 'artwork.jpg';
  const artworkUrl = url(artworkFile);
  lines.push(`    <itunes:image href="${escapeXml(artworkUrl)}" />`);
  lines.push('    <image>');
  add('      ', 'url', artworkUrl);
  add('      ', 'title', pc.title);
  add('      ', 'link', baseUrl);
  lines.push('    </image>');

  for (const entry of shown) {
    const meta = entry.episode;
    const dateStr = meta.date;
    const audioFilename = basename(String(meta.audio_file));
    const raw = typeof meta.script === 'string' ? meta.script : '';
    const description = descriptionFor(raw, dateStr);

    const generated = typeof meta.generated_at === 'string' ? meta.generated_at.trim() : '';
    let pubDate = generated ? parseIso(generated) : null;
    if (!pubDate) {
      pubDate = parseIso(`${dateStr}T05:00:00Z`);
      if (!pubDate) throw new Error('invalid episode date');
    }

    const duration = raw ? Math.trunc((((raw.trim() ? raw.trim().split(/\s+/).length : 0) / 150) * 60) / speed) : 0;

    const edition = meta.edition ? String(meta.edition) : '';
    const titleDate = edition ? `${dateStr} ${edition.toUpperCase()}` : dateStr;
    const title = meta.title || `Morning Signal — ${titleDate}`;
    const audioUrl = url(`episodes/${audioFilename}`);

    lines.push('    <item>');
    add('      ', 'title', title);
    add('      ', 'description', description);
    add('      ', 'pubDate', formatHttp(pubDate));
    add('      ', 'guid', audioUrl);
    const enclosureUrl = escapeXml(audioUrl);
    const enclosureSize = escapeXml(String(entry.size ?? 0));
    const enclosure = `      <enclosure url="${enclosureUrl}" length="${enclosureSize}" type="audio/mpeg" />`;
    lines.push(enclosure);
    add('      ', 'itunes:summary', description);
    add('      ', 'itunes:explicit', 'no');
    add('      ', 'itunes:episodeType', 'full');
    if (duration) {
      const mins = Math.floor(duration / 60);
      const secs = duration % 60;
      const hours = Math.floor(mins / 60);
      add('      ', 'itunes:duration', `${pad2(hours)}:${pad2(mins % 60)}:${pad2(secs)}`);
    }
    lines.push('    </item>');
  }

  lines.push('  </channel>');
  lines.push('</rss>');
  return `${lines.join('\n')}\n`;
}

function asText(value: string | Uint8Array, which: string): string {
  if (typeof value === 'string') return value;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(value);
  } catch {
    throw new Error(`${which} feed is not readable`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (isObject(value) && '#text' in value) return textOf(value['#text']);
  return '';
}

function guidsIn(xml: string, which: string): string[] {
  if (!xml.trim()) throw new Error(`${which} feed is empty`);
  if (XMLValidator.validate(xml) !== true) throw new Error(`${which} feed is not readable XML`);
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: true,
  });
  const parsed: unknown = parser.parse(xml);
  if (!isObject(parsed) || !isObject(parsed.rss) || !isObject(parsed.rss.channel)) {
    throw new Error(`${which} feed is not readable`);
  }
  const rawItems = parsed.rss.channel.item;
  const items = rawItems === undefined ? [] : Array.isArray(rawItems) ? rawItems : [rawItems];
  const guids: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!isObject(item) || Array.isArray(item.guid)) throw new Error(`${which} feed item has no guid`);
    const guid = textOf(item.guid);
    if (!guid) throw new Error(`${which} feed item has no guid`);
    if (seen.has(guid)) throw new Error(`${which} feed has a repeated guid`);
    seen.add(guid);
    guids.push(guid);
  }
  return guids;
}

export function lost(live: string | Uint8Array, made: string | Uint8Array, limit: number | string): string[] {
  const liveGuids = guidsIn(asText(live, 'live'), 'live');
  const madeGuids = guidsIn(asText(made, 'new'), 'new');
  const kept = new Set(madeGuids);
  const missing = liveGuids.filter((guid) => !kept.has(guid));
  if (missing.length === 0) return [];

  let max: number | null = null;
  if (typeof limit === 'number') {
    max = limit;
  } else if (/^\d+$/.test(limit)) {
    max = Number(limit);
  }
  if (max === null || !Number.isFinite(max) || max <= 0) return missing;
  if (madeGuids.length < max) return missing;

  const oldestMade = madeGuids[madeGuids.length - 1];
  if (oldestMade === undefined) return missing;
  const anchor = liveGuids.indexOf(oldestMade);
  const cutoff = anchor === -1 ? max - 1 : anchor;
  return missing.filter((guid) => liveGuids.indexOf(guid) <= cutoff);
}
