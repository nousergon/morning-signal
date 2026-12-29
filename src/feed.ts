/**
 * Makes the podcast feed and names what a new feed would take from its readers.
 *
 * The next change, "the publisher", calls `feed` with the settings and episodes it
 * reads, calls `lost` against the live feed before uploading, and publishes nothing
 * when `lost` names anything. Until then only the tests call these two exports.
 *
 * The live feed is read with fast-xml-parser, as the issue names. Bytes are decoded
 * with the standard TextDecoder in fatal mode so damaged UTF-8 is an error. Dates are
 * formatted by hand to match Python's email.utils.format_datetime, and word splitting
 * uses Python's str.split() whitespace set because JavaScript's \s differs.
 */

import { basename } from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

const ITUNES_NS = 'http://www.itunes.com/dtds/podcast-1.0.dtd';
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export interface Podcast {
  title: string;
  description: string;
  author?: string | null;
  email?: string | null;
  language?: string | null;
  category?: string | null;
  subcategory?: string | null;
  explicit?: boolean | null;
  artwork?: string | null;
}

export interface Settings {
  podcast: Podcast;
  base_url: string;
  speed?: number;
  feed_max_episodes?: number;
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

interface ParsedItem {
  guid: string;
  fields: Map<string, string>;
  metaKey: string;
  stem: string;
  metadataName: string;
  pubDateMs: number | null;
}

interface ParsedFeed {
  items: ParsedItem[];
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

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

function parseDateOnly(value: unknown): DateParts | null {
  if (typeof value !== 'string') return null;
  if (!DATE_ONLY.test(value)) return null;
  const parsed = parseIso(value);
  return parsed ? { ...parsed, hour: 0, minute: 0, second: 0, offset: null } : null;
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
  const parsed = typeof now === 'string' ? parseIso(now) : null;
  if (!parsed) throw new Error('invalid now');
  return { ...parsed, offset: parsed.offset ?? 0 };
}

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

function escapeXml(text: string, inAttribute = false): string {
  return text.replace(/[&<>"'\t\n\r]/g, (char) => {
    if (char === '\t') return inAttribute ? '&#09;' : char;
    if (char === '\n') return inAttribute ? '&#10;' : char;
    if (char === '\r') return inAttribute ? '&#13;' : char;
    return ESCAPES[char] ?? char;
  });
}

const PY_SPACE_CHAR =
  '[\\t\\n\\v\\f\\r\\u001c-\\u001f \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const PY_SPACE = new RegExp(PY_SPACE_CHAR, 'u');
const PY_SPACE_RUN = new RegExp(`${PY_SPACE_CHAR}+`, 'gu');
const PY_TRIM = new RegExp(`^${PY_SPACE_CHAR}+|${PY_SPACE_CHAR}+$`, 'gu');

function pyStrip(text: string): string {
  return text.replace(PY_TRIM, '');
}

function codePointLength(text: string): number {
  return Array.from(text).length;
}

function descriptionFor(raw: string, date: string): string {
  if (!raw) return `Morning Signal briefing for ${date}.`;
  const chars = Array.from(raw);
  if (chars.length <= 500) return raw;
  const first = chars.slice(0, 500).join('');
  const cut = first.lastIndexOf(' ');
  return `${cut === -1 ? first : first.slice(0, cut)}...`;
}

function wordCount(text: string): number {
  return text.split(PY_SPACE_RUN).filter((part) => part.length > 0).length;
}

export function feed(settings: Settings, episodes: EpisodeEntry[], now: Date | string): string {
  const pc = settings?.podcast;
  if (
    !pc ||
    typeof pc.title !== 'string' ||
    typeof pc.description !== 'string' ||
    typeof settings.base_url !== 'string'
  ) {
    throw new Error('invalid settings');
  }
  if (!Array.isArray(episodes)) throw new Error('invalid episodes');

  const baseUrl = settings.base_url;
  const trimmedBase = baseUrl.replace(/\/+$/, '');
  const url = (path: string): string => `${trimmedBase}/${path}`;
  const rawLimit = settings.feed_max_episodes ?? 90;
  if (!Number.isInteger(rawLimit) || rawLimit < 0) throw new Error('invalid feed limit');
  const limit = rawLimit;
  const parsedSpeed = Number(settings.speed ?? settings.tts?.speed ?? 1);
  const speed = Number.isFinite(parsedSpeed) && parsedSpeed !== 0 ? parsedSpeed : 1;

  const names = new Set<string>();
  for (const entry of episodes) {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || entry.name.length === 0) {
      throw new Error('invalid episode entry');
    }
    if (names.has(entry.name)) throw new Error('duplicate episode name');
    names.add(entry.name);
  }

  const shown = [...episodes]
    .filter((entry) => Boolean(entry.episode?.audio_file))
    .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
    .slice(0, limit);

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
    lines.push(`    <itunes:category text="${escapeXml(category, true)}">`);
    lines.push(`      <itunes:category text="${escapeXml(pc.subcategory, true)}" />`);
    lines.push('    </itunes:category>');
  } else {
    lines.push(`    <itunes:category text="${escapeXml(category, true)}" />`);
  }

  const artworkFile = pc.artwork ?? 'artwork.jpg';
  const artworkUrl = url(artworkFile);
  lines.push(`    <itunes:image href="${escapeXml(artworkUrl, true)}" />`);
  lines.push('    <image>');
  add('      ', 'url', artworkUrl);
  add('      ', 'title', pc.title);
  add('      ', 'link', baseUrl);
  lines.push('    </image>');

  for (const entry of shown) {
    if (typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error('invalid episode size');
    }
    const meta = entry.episode;
    if (!meta || typeof meta !== 'object') throw new Error('invalid episode metadata');
    if (typeof meta.audio_file !== 'string' || meta.audio_file.length === 0) throw new Error('invalid audio file');
    const audioFilename = basename(meta.audio_file);
    if (!audioFilename) throw new Error('invalid audio file');

    const dateParts = parseDateOnly(meta.date);
    if (!dateParts) throw new Error('invalid episode date');
    const dateStr = meta.date as string;

    let raw = '';
    if (meta.script !== undefined && meta.script !== null) {
      if (typeof meta.script !== 'string') throw new Error('invalid episode script');
      raw = meta.script;
    }
    const description = descriptionFor(raw, dateStr);

    let pubDate: DateParts | null = null;
    if (meta.generated_at !== undefined && meta.generated_at !== null) {
      if (typeof meta.generated_at !== 'string') throw new Error('invalid episode date');
      if (meta.generated_at.trim() !== '') pubDate = parseIso(meta.generated_at);
    }
    if (!pubDate) {
      pubDate = { ...dateParts, hour: 5, minute: 0, second: 0, offset: 0 };
    }

    let durationSecs = 0;
    if (raw) {
      durationSecs = Math.trunc(((wordCount(raw) / 150) * 60) / speed);
    }

    if (meta.edition !== undefined && meta.edition !== null && typeof meta.edition !== 'string') {
      throw new Error('invalid episode edition');
    }
    const edition = typeof meta.edition === 'string' ? meta.edition : '';
    const titleDate = edition ? `${dateStr} ${edition.toUpperCase()}` : dateStr;
    let title = `Morning Signal — ${titleDate}`;
    if (meta.title) {
      if (typeof meta.title !== 'string') throw new Error('invalid episode title');
      title = meta.title;
    }
    const audioUrl = url(`episodes/${audioFilename}`);

    lines.push('    <item>');
    add('      ', 'title', title);
    add('      ', 'description', description);
    add('      ', 'pubDate', formatHttp(pubDate));
    add('      ', 'guid', audioUrl);
    lines.push(`      <enclosure url="${escapeXml(audioUrl, true)}" length="${entry.size}" type="audio/mpeg" />`);
    add('      ', 'itunes:summary', description);
    add('      ', 'itunes:explicit', 'no');
    add('      ', 'itunes:episodeType', 'full');
    if (durationSecs) {
      const mins = Math.floor(durationSecs / 60);
      const secs = durationSecs % 60;
      const hours = Math.floor(mins / 60);
      add('      ', 'itunes:duration', `${pad2(hours)}:${pad2(mins % 60)}:${pad2(secs)}`);
    }
    lines.push('    </item>');
  }

  lines.push('  </channel>');
  lines.push('</rss>');
  return `${lines.join('\n')}\n`;
}

function decodeFeed(value: string | Uint8Array, which: string): string {
  if (typeof value === 'string') return value;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(value);
  } catch {
    throw new Error(`${which} feed is not readable`);
  }
}

type XmlNode = Record<string, unknown>;

function isNode(value: unknown): value is XmlNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nodeTag(node: XmlNode): string | undefined {
  const keys = Object.keys(node).filter((key) => key !== ':@');
  if (keys.length !== 1) return undefined;
  return keys[0];
}

function childrenOf(node: XmlNode): XmlNode[] {
  const tag = nodeTag(node);
  if (!tag) return [];
  const value = node[tag];
  if (!Array.isArray(value)) return [];
  return value.filter(isNode);
}

function attributesOf(node: XmlNode): Array<[string, string]> {
  const attrs = node[':@'];
  if (!isNode(attrs)) return [];
  const out: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(attrs)) {
    if (typeof value === 'string') out.push([name, value]);
    else if (typeof value === 'number' || typeof value === 'boolean') out.push([name, String(value)]);
  }
  return out;
}

function localName(tag: string): string {
  const colon = tag.lastIndexOf(':');
  return colon === -1 ? tag : tag.slice(colon + 1);
}

function directText(node: XmlNode): string {
  const first = childrenOf(node)[0];
  if (!first || nodeTag(first) !== '#text') return '';
  const value = first['#text'];
  return typeof value === 'string' ? value : '';
}

function descendants(node: XmlNode, name: string): XmlNode[] {
  const out: XmlNode[] = [];
  const walk = (current: XmlNode): void => {
    for (const child of childrenOf(current)) {
      const tag = nodeTag(child);
      if (!tag || tag === '#text') continue;
      if (localName(tag) === name) out.push(child);
      walk(child);
    }
  };
  walk(node);
  return out;
}

function isUrlText(text: string): boolean {
  if (!text.startsWith('http://') && !text.startsWith('https://')) return false;
  const rest = text.slice(text.indexOf('://') + 3);
  if (rest.length === 0) return false;
  return !Array.from(rest).some((char) => PY_SPACE.test(char));
}

function normalizeText(text: string): string {
  const stripped = pyStrip(text);
  if (!isUrlText(stripped)) return stripped;
  return stripped.slice(stripped.lastIndexOf('/') + 1);
}

function itemFields(item: XmlNode): Map<string, string> {
  const fields = new Map<string, string>();
  const add = (tag: string, attribute: string, raw: string): void => {
    let field = attribute ? `${localName(tag)} ${localName(attribute)}` : localName(tag);
    while (fields.has(field)) field += '+';
    fields.set(field, normalizeText(raw));
  };
  const walk = (node: XmlNode): void => {
    const tag = nodeTag(node);
    if (!tag || tag === '#text') return;
    add(tag, '', directText(node));
    for (const [attribute, value] of attributesOf(node)) {
      const name = attribute.startsWith('@_') ? attribute.slice(2) : attribute;
      if (name === 'xmlns' || name.startsWith('xmlns:')) continue;
      add(tag, name, value);
    }
    for (const child of childrenOf(node)) {
      const childTag = nodeTag(child);
      if (childTag && childTag !== '#text') walk(child);
    }
  };
  walk(item);
  return fields;
}

function guidStem(guid: string): string {
  const filename = guid.slice(guid.lastIndexOf('/') + 1);
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(0, dot) : filename;
}

const HTTP_DATE = /^[A-Z][a-z]{2}, (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/;

function pubDateMs(text: string): number | null {
  const match = HTTP_DATE.exec(text);
  if (!match) return null;
  const month = MONTHS.indexOf(match[2] as (typeof MONTHS)[number]);
  if (month === -1) return null;
  const year = Number(match[3]);
  const day = Number(match[1]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const sign = match[7] === '-' ? -1 : 1;
  const offset = sign * (Number(match[8]) * 60 + Number(match[9]));
  return Date.UTC(year, month, day, hour, minute, second) - offset * 60_000;
}

function metadataNameFor(title: string, pubDate: string): string {
  const titled = /^Morning Signal — (\d{4}-\d{2}-\d{2})(?: (AM|PM))?$/.exec(title);
  if (titled) return titled[2] ? `${titled[1]}-${titled[2].toLowerCase()}` : (titled[1] ?? '');
  const date = /\d{2} ([A-Z][a-z]{2}) (\d{4})/.exec(pubDate);
  if (!date) return '';
  const month = MONTHS.indexOf(date[1] as (typeof MONTHS)[number]);
  if (month === -1) return '';
  return `${date[2]}-${pad2(month + 1)}-${pad2(Number(date[0].slice(0, 2)))}`;
}

function parseFeed(xml: string, which: string): ParsedFeed {
  if (!xml.trim()) throw new Error(`${which} feed is not readable`);
  if (XMLValidator.validate(xml) !== true) throw new Error(`${which} feed is not readable`);

  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    textNodeName: '#text',
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false,
    htmlEntities: true,
  });
  let parsed: unknown;
  try {
    parsed = parser.parse(xml);
  } catch {
    throw new Error(`${which} feed is not readable`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${which} feed is not readable`);
  const roots = parsed.filter(isNode).filter((node) => {
    const tag = nodeTag(node);
    return tag !== undefined && !tag.startsWith('?') && !tag.startsWith('!');
  });
  if (roots.length !== 1) throw new Error(`${which} feed is not readable`);
  const root = roots[0];
  if (!root || nodeTag(root) === undefined || localName(nodeTag(root) ?? '') !== 'rss') {
    throw new Error(`${which} feed is not readable`);
  }

  const rootChildren = childrenOf(root);
  const directChannels = rootChildren.filter((child) => localName(nodeTag(child) ?? '') === 'channel');
  const allChannels = descendants(root, 'channel');
  if (directChannels.length !== 1 || allChannels.length !== 1) throw new Error(`${which} feed is not readable`);
  const channel = directChannels[0];
  if (!channel) throw new Error(`${which} feed is not readable`);

  const channelChildren = childrenOf(channel);
  const directItems = channelChildren.filter((child) => localName(nodeTag(child) ?? '') === 'item');
  const allItems = descendants(root, 'item');
  if (directItems.length !== allItems.length) throw new Error(`${which} feed is not readable`);

  const items: ParsedItem[] = [];
  const seen = new Set<string>();
  for (const item of directItems) {
    const itemChildren = childrenOf(item);
    const directGuids = itemChildren.filter((child) => localName(nodeTag(child) ?? '') === 'guid');
    const allGuids = descendants(item, 'guid');
    if (directGuids.length !== 1 || allGuids.length !== 1) throw new Error(`${which} feed item has no guid`);
    const guidNode = directGuids[0];
    if (!guidNode) throw new Error(`${which} feed item has no guid`);
    for (const child of childrenOf(guidNode)) {
      if (nodeTag(child) !== '#text') throw new Error(`${which} feed item has no guid`);
    }
    const guid = pyStrip(directText(guidNode));
    if (!guid) throw new Error(`${which} feed item has no guid`);
    if (seen.has(guid)) throw new Error(`${which} feed has a repeated guid`);
    seen.add(guid);

    const fields = itemFields(item);
    const title = fields.get('title') ?? '';
    const pubDate = fields.get('pubDate') ?? '';
    const metaKey = title || pubDate ? `${title}\u0000${pubDate}` : '';
    items.push({
      guid,
      fields,
      metaKey,
      stem: guidStem(guid),
      metadataName: metadataNameFor(title, pubDate),
      pubDateMs: pubDateMs(pubDate),
    });
  }
  return { items };
}

function numericSize(text: string): number | null {
  if (!/^\d+(?::\d\d)*$/.test(text)) return null;
  const parts = text.split(':').reverse();
  let total = 0;
  for (let index = 0; index < parts.length; index++) {
    total += Number(parts[index]) * 60 ** index;
  }
  return total;
}

function sizes(next: string, live: string): [number, number] {
  const nextNumber = numericSize(next);
  const liveNumber = numericSize(live);
  if (nextNumber !== null && liveNumber !== null) return [nextNumber, liveNumber];
  return [codePointLength(next), codePointLength(live)];
}

export function lost(live: string | Uint8Array, made: string | Uint8Array, limit: number | string): string[] {
  const liveFeed = parseFeed(decodeFeed(live, 'live'), 'live');
  const madeFeed = parseFeed(decodeFeed(made, 'new'), 'new');
  const madeByGuid = new Map(madeFeed.items.map((item) => [item.guid, item]));
  const madeMetaKeys = new Set(madeFeed.items.map((item) => item.metaKey).filter((key) => key !== ''));

  let cap: number | null = null;
  let cutoff: string | null = null;
  if (typeof limit === 'number') {
    if (Number.isFinite(limit) && limit > 0) cap = Math.trunc(limit);
  } else if (typeof limit === 'string') {
    const trimmed = limit.trim();
    if (/^\d+$/.test(trimmed)) {
      const value = Number(trimmed);
      if (Number.isFinite(value) && value > 0) cap = value;
    } else if (trimmed !== '') {
      cutoff = trimmed;
    }
  }

  const oldestMade =
    cap !== null && madeFeed.items.length >= cap ? madeFeed.items[madeFeed.items.length - 1] : undefined;

  const olderThan = (liveItem: ParsedItem, madeItem: ParsedItem): boolean => {
    if (liveItem.metadataName && madeItem.metadataName) {
      if (liveItem.metadataName !== madeItem.metadataName) return liveItem.metadataName < madeItem.metadataName;
      return false;
    }
    if (liveItem.pubDateMs !== null && madeItem.pubDateMs !== null && liveItem.pubDateMs !== madeItem.pubDateMs) {
      return liveItem.pubDateMs < madeItem.pubDateMs;
    }
    return liveItem.stem < madeItem.stem;
  };

  const losses: string[] = [];
  for (const liveItem of liveFeed.items) {
    const madeItem = madeByGuid.get(liveItem.guid);
    if (!madeItem) {
      const sameEpisode = liveItem.metaKey !== '' && madeMetaKeys.has(liveItem.metaKey);
      let exempt = false;
      if (!sameEpisode) {
        if (cutoff !== null) {
          const liveName = liveItem.metadataName || liveItem.stem;
          exempt = liveName < cutoff;
        } else if (oldestMade !== undefined) {
          exempt = olderThan(liveItem, oldestMade);
        }
      }
      if (!exempt) losses.push(liveItem.guid);
      continue;
    }
    for (const [field, liveText] of liveItem.fields) {
      const newText = madeItem.fields.get(field) ?? '';
      const [newSize, liveSize] = sizes(newText, liveText);
      if (newSize < liveSize) {
        losses.push(`${liveItem.guid}: ${field} ${newSize} of ${liveSize}`);
      }
    }
  }
  return losses;
}
