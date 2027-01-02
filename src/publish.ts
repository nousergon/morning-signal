import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { z } from 'zod';
import { alone } from './alone.ts';
import type { bucket } from './bucket.ts';
import { feed, lost, published } from './feed.ts';

type Store = ReturnType<typeof bucket>;
type Settings = Parameters<typeof feed>[0];

/** The show itself, or the trial beside it. They share the bucket and no file in it. */
export type Place = 'show' | 'trial';
const places = {
  show: { archive: 'archive/', sound: '', feedKey: 'feed.xml', title: '' },
  trial: { archive: 'trial/', sound: 'trial-', feedKey: 'episodes/trial-feed.xml', title: ' (trial)' },
};

const fields = z.object({
  date: z.iso.date(),
  edition: z.enum(['am', 'pm']),
  generated_at: z.iso.datetime({ offset: true }),
  title: z.string().nullable(),
  script: z.string().regex(/\S/),
});

const dayFields = fields.pick({ date: true, edition: true });
type Day = z.infer<typeof dayFields>;

/** An entry of the Python version, in the show's archive. The oldest have only the day and the sound. */
const oldEntry = z.object({
  date: fields.shape.date,
  edition: fields.shape.edition.optional(),
  generated_at: fields.shape.generated_at.or(z.literal('')).nullish(),
  title: z.string().nullish(),
  script: z.string().nullish(),
  audio_file: z.string(),
});
const oldDayFields = oldEntry.pick({ date: true, edition: true });

function files(place: Place, { date, edition }: z.infer<typeof oldDayFields>) {
  const name = edition ? `${date}-${edition}` : date;
  return { name, key: `${places[place].archive}${name}.json`, script_file: `${name}.md` };
}

const entry = fields.extend({
  script_file: z.string(),
  audio_file: z.string(),
  audio_bytes: z.int().positive(),
});

/** Before its name is used or shown anywhere, because anyone can have put the file there. */
function checkKey(place: Place, key: string) {
  const { archive } = places[place];
  const name = key.slice(archive.length, -'.json'.length);
  const input = { date: name.slice(0, 10), edition: name.slice(11) || undefined };
  const day = (place === 'show' ? oldDayFields : dayFields).safeParse(input);
  if (!day.success || files(place, day.data).key !== key) throw new Error(`Unknown file in ${archive}`);
}

function readEntry(place: Place, key: string, text: string | undefined) {
  try {
    const data = JSON.parse(text ?? '');
    if (place === 'show' && data.audio_bytes === undefined) {
      const episode = oldEntry.parse(data);
      const { name, key: expectedKey } = files(place, episode);
      const audio_file = basename(episode.audio_file); // Of a path on the machine that made it.
      if (key !== expectedKey || audio_file !== `${name}.mp3`) throw new Error();
      return { name, episode: { ...episode, audio_file } };
    }
    const episode = entry.parse(data);
    const { name, key: expectedKey, script_file } = files(place, episode);
    const ownAudio = new RegExp(`^${places[place].sound}${name}-[0-9a-f]{16}\\.mp3$`).test(episode.audio_file);
    if (key !== expectedKey || episode.script_file !== script_file || !ownAudio) throw new Error();
    return { name, episode, size: episode.audio_bytes };
  } catch {
    throw new Error(`Invalid episode in ${key}`);
  }
}

async function archived(store: Store, place: Place) {
  const keys = (await store.list(places[place].archive)).map(({ key }) => key);
  for (const key of keys) checkKey(place, key);
  const entries = await Promise.all(
    keys.map(async (key) => ({ key, ...readEntry(place, key, await store.read(key)) })),
  );
  // After the entries, because a sound is written before its entry.
  const sizes = new Map((await store.list('episodes/')).map(({ key, size }) => [key, size]));
  return entries.map(({ key, name, episode, size: expected }) => {
    const size = sizes.get(`episodes/${episode.audio_file}`);
    if (!size || (expected && size !== expected)) throw new Error(`Missing or damaged audio for ${key}`);
    return { name, episode, size };
  });
}

type Item = Awaited<ReturnType<typeof archived>>[number];

function makeFeed(place: Place, settings: Settings, items: readonly Item[], limit = settings.feed_max_episodes) {
  const podcast = { ...settings.podcast, title: `${settings.podcast.title}${places[place].title}` };
  const built = Math.max(...items.map(({ episode }) => published(episode).getTime()));
  return feed({ ...settings, podcast, feed_max_episodes: limit }, items, new Date(built));
}

async function commit(store: Store, key: string, text: string, type: string, over: string | null) {
  await store.write(key, text, type, over);
  if ((await store.read(key)) !== text) throw new Error(`Verification failed for ${key}`);
}

async function write(
  place: Place,
  store: Store,
  settings: Settings,
  items: readonly Item[],
  feedVersion: string | null,
  episode: z.input<typeof fields>,
  mp3: Uint8Array,
) {
  const parsed = fields.safeParse(episode);
  if (!parsed.success || !mp3.length) throw new Error('Invalid episode or empty audio');
  const { name, key, script_file } = files(place, parsed.data);
  const audio_file = `${places[place].sound}${name}-${createHash('sha256').update(mp3).digest('hex').slice(0, 16)}.mp3`;
  const own = { name, size: mp3.length, episode: { ...parsed.data, script_file, audio_file, audio_bytes: mp3.length } };
  const xml = makeFeed(place, settings, [...items, own]);
  lost(xml, xml, Infinity); // Throws when a reader could not read it, before anything is written.

  await store.write(`episodes/${audio_file}`, mp3, 'audio/mpeg');
  if ((await store.size(`episodes/${audio_file}`)) !== mp3.length) throw new Error('Verification failed for the audio');
  await commit(store, key, JSON.stringify(own.episode), 'application/json', null);
  await commit(store, places[place].feedKey, xml, 'application/rss+xml', feedVersion);
}

/**
 * Publishes the day's episode, once. Returns false, and doesn't call `make`, when the day is published already.
 *
 * What is published is never replaced, not even by a write that lands after its run has ended: a recording's name comes
 * from its sound, an entry is written only where there is none, and the feed only over the one that was read. An entry
 * comes after its sound, and the feed after the entry. So with an entry only the feed can be behind, and is repaired
 * here. When an entry or a recording is gone or damaged, this throws before `make`.
 *
 * Until it ends every other run of this version on this machine is refused, so that nobody pays twice. One machine makes
 * the show, with one version: two that meet would both pay, and the second to write its entry stops there.
 */
export async function publish(
  place: Place,
  store: Store,
  settings: Settings & { s3_bucket: string },
  input: Day,
  make: () => Promise<Omit<z.input<typeof fields>, keyof Day> & { mp3: Uint8Array }>,
): Promise<boolean> {
  const parsed = dayFields.safeParse(input);
  if (!parsed.success) throw new Error('Invalid day');
  const day = parsed.data;
  const { feedKey } = places[place];
  return alone(`morning-signal ${settings.s3_bucket}/${feedKey}`, async () => {
    const { text: previous, version } = await store.current(feedKey);
    const items = await archived(store, place);
    // Of the entire archive, so that even a one-item feed can rotate.
    const all = makeFeed(place, settings, items, items.length);
    if (lost(previous ?? all, all, Infinity).length) throw new Error('The feed would lose a published episode');
    const { name } = files(place, day);
    if (items.filter((item) => item.name > name).length >= settings.feed_max_episodes) {
      throw new Error('The feed omits the episode');
    }
    if (items.some((item) => item.name === name)) {
      const xml = makeFeed(place, settings, items);
      if (previous !== xml) await commit(store, feedKey, xml, 'application/rss+xml', version);
      return false;
    }
    const { mp3, ...episode } = await make();
    await write(place, store, settings, items, version, { ...episode, ...day }, mp3);
    return true;
  });
}
