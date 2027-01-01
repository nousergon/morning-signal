import { createHash } from 'node:crypto';
import { z } from 'zod';
import { alone } from './alone.ts';
import type { bucket } from './bucket.ts';
import { feed, lost } from './feed.ts';

type Store = ReturnType<typeof bucket>;
type Settings = Parameters<typeof feed>[0];
const archive = 'trial/';
const feedKey = 'episodes/trial-feed.xml';

const fields = z.object({
  date: z.iso.date(),
  edition: z.enum(['am', 'pm']),
  generated_at: z.iso.datetime({ offset: true }),
  title: z.string().nullable(),
  script: z.string().regex(/\S/),
});

const dayFields = fields.pick({ date: true, edition: true });
type Day = z.infer<typeof dayFields>;

function files({ date, edition }: Day) {
  const name = `${date}-${edition}`;
  return { name, key: `${archive}${name}.json`, script_file: `${name}.md` };
}

const entry = fields.extend({
  script_file: z.string(),
  audio_file: z.string(),
  audio_bytes: z.int().positive(),
});

/** Before its name is used or shown anywhere, because anyone can have put the file there. */
function checkKey(key: string) {
  const day = dayFields.safeParse({ date: key.slice(archive.length, -8), edition: key.slice(-7, -5) });
  if (!day.success || files(day.data).key !== key) throw new Error(`Unknown file in ${archive}`);
}

function readEntry(key: string, text: string | undefined) {
  try {
    const episode = entry.parse(JSON.parse(text ?? ''));
    const { name, key: expectedKey, script_file } = files(episode);
    const ownAudio = new RegExp(`^trial-${name}-[0-9a-f]{16}\\.mp3$`).test(episode.audio_file);
    if (key !== expectedKey || episode.script_file !== script_file || !ownAudio) throw new Error();
    return { name, episode };
  } catch {
    throw new Error(`Invalid episode in ${key}`);
  }
}

async function archived(store: Store) {
  const items = [];
  for (const { key } of await store.list(archive)) {
    checkKey(key);
    const item = readEntry(key, await store.read(key));
    const { audio_file, audio_bytes: size } = item.episode;
    if ((await store.size(`episodes/${audio_file}`)) !== size) throw new Error(`Missing or damaged audio for ${key}`);
    items.push({ ...item, size });
  }
  return items;
}

type Item = Awaited<ReturnType<typeof archived>>[number];

function trialFeed(settings: Settings, items: readonly Item[], limit = settings.feed_max_episodes) {
  const podcast = { ...settings.podcast, title: `${settings.podcast.title} (trial)` };
  const built = Math.max(...items.map(({ episode }) => Date.parse(episode.generated_at)));
  return feed({ ...settings, podcast, feed_max_episodes: limit }, items, new Date(built));
}

async function commit(store: Store, key: string, text: string, type: string, over: string | null) {
  await store.write(key, text, type, over);
  if ((await store.read(key)) !== text) throw new Error(`Verification failed for ${key}`);
}

async function write(
  store: Store,
  settings: Settings,
  items: readonly Item[],
  feedVersion: string | null,
  episode: z.input<typeof fields>,
  mp3: Uint8Array,
) {
  const parsed = fields.safeParse(episode);
  if (!parsed.success || !mp3.length) throw new Error('Invalid trial episode or empty audio');
  const { name, key, script_file } = files(parsed.data);
  const audio_file = `trial-${name}-${createHash('sha256').update(mp3).digest('hex').slice(0, 16)}.mp3`;
  const own = { name, size: mp3.length, episode: { ...parsed.data, script_file, audio_file, audio_bytes: mp3.length } };
  const xml = trialFeed(settings, [...items, own]);
  lost(xml, xml, Infinity); // Throws when a reader could not read it, before anything is written.

  await store.write(`episodes/${audio_file}`, mp3, 'audio/mpeg');
  if ((await store.size(`episodes/${audio_file}`)) !== mp3.length) throw new Error('Verification failed for the audio');
  await commit(store, key, JSON.stringify(own.episode), 'application/json', null);
  await commit(store, feedKey, xml, 'application/rss+xml', feedVersion);
}

/**
 * Publishes the day's trial, once. Returns false, and doesn't call `make`, when the day is published already.
 *
 * What is published is never replaced, not even by a write that lands after its run has ended: a recording's name comes
 * from its sound, an entry is written only where there is none, and the feed only over the one that was read. An entry
 * comes after its sound, and the feed after the entry. So with an entry only the feed can be behind, and is repaired
 * here. When an entry or a recording is gone or damaged, this throws before `make`.
 *
 * Until it ends every other run on this machine is refused, so that nobody pays twice.
 */
export async function publishTrial(
  store: Store,
  settings: Settings & { s3_bucket: string },
  input: Day,
  make: () => Promise<Omit<z.input<typeof fields>, keyof Day> & { mp3: Uint8Array }>,
): Promise<boolean> {
  const parsed = dayFields.safeParse(input);
  if (!parsed.success) throw new Error('Invalid trial day');
  const day = parsed.data;
  return alone(`morning-signal ${settings.s3_bucket}/${feedKey}`, async () => {
    const { text: previous, version } = await store.current(feedKey);
    const items = await archived(store);
    // Of the entire archive, so that even a one-item feed can rotate.
    const all = trialFeed(settings, items, items.length);
    if (lost(previous ?? all, all, Infinity).length) throw new Error('Trial feed would lose a published episode');
    const { name } = files(day);
    if (items.filter((item) => item.name > name).length >= settings.feed_max_episodes) {
      throw new Error('Trial feed omits episode');
    }
    if (items.some((item) => item.name === name)) {
      const xml = trialFeed(settings, items);
      if (previous !== xml) await commit(store, feedKey, xml, 'application/rss+xml', version);
      return false;
    }
    const { mp3, ...episode } = await make();
    await write(store, settings, items, version, { ...episode, ...day }, mp3);
    return true;
  });
}
