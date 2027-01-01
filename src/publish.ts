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

type Day = Pick<z.infer<typeof fields>, 'date' | 'edition'>;

function files({ date, edition }: Day) {
  const name = `${date}-${edition}`;
  return { name, key: `${archive}${name}.json`, script_file: `${name}.md`, audio_file: `trial-${name}.mp3` };
}

const entry = fields.extend({ script_file: z.string(), audio_file: z.string() });

function readEntry(key: string, text: string | undefined) {
  try {
    const episode = entry.parse(JSON.parse(text ?? ''));
    const { name, key: expectedKey, script_file, audio_file } = files(episode);
    if (key !== expectedKey || episode.script_file !== script_file || episode.audio_file !== audio_file) {
      throw new Error();
    }
    return { name, episode };
  } catch {
    throw new Error(`Invalid episode in ${key}`);
  }
}

async function archived(store: Store) {
  const items = [];
  for (const { key } of await store.list(archive)) {
    const text = await store.read(key);
    const item = readEntry(key, text);
    items.push({ ...item, size: await store.size(`episodes/${item.episode.audio_file}`) });
  }
  return items;
}

type Item = Pick<Awaited<ReturnType<typeof archived>>[number], 'name' | 'episode' | 'size'>;

function trialFeed(settings: Settings, items: readonly Item[], limit = settings.feed_max_episodes) {
  const podcast = { ...settings.podcast, title: `${settings.podcast.title} (trial)` };
  const entries = items.map(({ name, episode, size }) => {
    if (!size) throw new Error(`Missing or empty audio for ${files(episode).key}`);
    return { name, episode, size };
  });
  const built = Math.max(...items.map(({ episode }) => Date.parse(episode.generated_at)));
  return feed({ ...settings, podcast, feed_max_episodes: limit }, entries, new Date(built));
}

function feedWith(settings: Settings, own: Item, items: readonly Item[]) {
  const xml = trialFeed(settings, items);
  if (lost(trialFeed(settings, [own]), xml, settings.feed_max_episodes).length) {
    throw new Error('Trial feed omits episode');
  }
  return xml;
}

async function writeFeed(store: Store, xml: string) {
  await store.write(feedKey, xml, 'application/rss+xml');
  if ((await store.read(feedKey)) !== xml) throw new Error('Trial feed verification failed');
}

async function write(
  store: Store,
  settings: Settings,
  items: readonly Item[],
  episode: z.input<typeof fields>,
  mp3: Uint8Array,
) {
  const parsed = fields.safeParse(episode);
  if (!parsed.success || !mp3.length) throw new Error('Invalid trial episode or empty audio');
  const { name, key, script_file, audio_file } = files(parsed.data);
  const current = { ...parsed.data, script_file, audio_file };
  const own = { name, episode: current, size: mp3.length };
  const xml = feedWith(settings, own, [...items, own]); // Before anything is written.
  const body = JSON.stringify(current);

  await store.write(`episodes/${audio_file}`, mp3, 'audio/mpeg');
  if ((await store.size(`episodes/${audio_file}`)) !== mp3.length) throw new Error('Trial audio verification failed');
  await store.write(key, body, 'application/json');
  if ((await store.read(key)) !== body) throw new Error(`Trial entry verification failed for ${key}`);
  await writeFeed(store, xml);
}

/**
 * Publishes the day's trial, once. Returns false, and doesn't call `make`, when the day is published already.
 *
 * Until it ends every other run on this machine is refused, so nobody pays twice or writes in between. An entry is
 * written after its whole sound, and the feed after the entry. So with an entry only the feed can be behind, and is
 * repaired here. What is published is never replaced: when an entry or a recording is gone, this throws before `make`.
 */
export async function publishTrial(
  store: Store,
  settings: Settings,
  day: Day,
  make: () => Promise<Omit<z.input<typeof fields>, keyof Day> & { mp3: Uint8Array }>,
): Promise<boolean> {
  return alone(`morning-signal-trial ${settings.base_url}`, async () => {
    const previous = await store.read(feedKey);
    const items = await archived(store);
    // Against the entire archive, so that even a one-item feed can rotate.
    if (previous !== undefined && lost(previous, trialFeed(settings, items, items.length), Infinity).length) {
      throw new Error('Trial feed would lose a published episode');
    }
    const own = items.find(({ name }) => name === files(day).name);
    if (own) {
      const xml = feedWith(settings, own, items);
      if (previous !== xml) await writeFeed(store, xml);
      return false;
    }
    const { mp3, ...episode } = await make();
    await write(store, settings, items, { ...episode, ...day }, mp3);
    return true;
  });
}
