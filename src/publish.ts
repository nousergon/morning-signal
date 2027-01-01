import { z } from 'zod';
import type { bucket } from './bucket.ts';
import { feed, lost } from './feed.ts';

type Store = ReturnType<typeof bucket>;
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
    items.push({ ...item, key, text, size: await store.size(`episodes/${item.episode.audio_file}`) });
  }
  return items;
}

type Item = Pick<Awaited<ReturnType<typeof archived>>[number], 'name' | 'episode' | 'size'>;

function trialFeed(settings: Parameters<typeof feed>[0], items: readonly Item[], limit = settings.feed_max_episodes) {
  const podcast = { ...settings.podcast, title: `${settings.podcast.title} (trial)` };
  const entries = items.map(({ name, episode, size }) => {
    if (!size) throw new Error(`Missing or empty audio for ${files(episode).key}`);
    return { name, episode, size };
  });
  const built = Math.max(...items.map(({ episode }) => Date.parse(episode.generated_at)));
  return feed({ ...settings, podcast, feed_max_episodes: limit }, entries, new Date(built));
}

function refuseLoss(previous: string | undefined, settings: Parameters<typeof feed>[0], items: readonly Item[]) {
  // Against the entire archive, so that even a one-item feed can rotate.
  if (previous !== undefined && lost(previous, trialFeed(settings, items, items.length), Infinity).length) {
    throw new Error('Trial feed would lose a published episode');
  }
}

function refuseOmission(made: string, settings: Parameters<typeof feed>[0], own: Item) {
  const gone = lost(trialFeed(settings, [own]), made, settings.feed_max_episodes);
  if (gone.length) throw new Error('Trial feed omits episode');
}

/**
 * Whether the day's trial is made already. An entry is written only after its sound was stored whole, so with an entry
 * only the feed can be behind, and is written from the archive. Without one the day is not in the feed either.
 */
export async function finishTrial(store: Store, settings: Parameters<typeof feed>[0], day: Day) {
  const previous = await store.read(feedKey);
  const items = await archived(store);
  refuseLoss(previous, settings, items);
  const own = items.find(({ key }) => key === files(day).key);
  if (!own) return false;
  const xml = trialFeed(settings, items);
  refuseOmission(xml, settings, own);
  if (previous !== xml) await store.write(feedKey, xml, 'application/rss+xml');
  return true;
}

/** Publishes a day that has no entry yet. What is published is never replaced. */
export async function publishTrial(
  store: Store,
  settings: Parameters<typeof feed>[0],
  episode: z.input<typeof fields>,
  mp3: Uint8Array,
) {
  const parsed = fields.safeParse(episode);
  if (!parsed.success || !mp3.length) throw new Error('Invalid trial episode or empty audio');
  const { name, key: archiveKey, script_file, audio_file } = files(parsed.data);
  const current = { ...parsed.data, script_file, audio_file };
  const audioKey = `episodes/${audio_file}`;

  const replacement = { name, episode: current, size: mp3.length };
  const body = JSON.stringify(current);

  async function makeFeed(preview: boolean) {
    const previous = await store.read(feedKey);
    const saved = await archived(store);
    const own = saved.find(({ key }) => key === archiveKey);
    if (preview && own) throw new Error(`Made already: ${archiveKey}`);
    if (!preview && own && own.text !== body) throw new Error(`Unexpected episode in ${archiveKey}`);
    if (!preview && own && own.size !== mp3.length) throw new Error('Trial audio verification failed');
    const items: Item[] = preview ? [...saved, replacement] : saved;

    const xml = trialFeed(settings, items);
    refuseOmission(xml, settings, replacement);
    refuseLoss(previous, settings, items);
    return { xml, previous };
  }

  // Check the proposed feed before writing anything.
  await makeFeed(true);
  await store.write(audioKey, mp3, 'audio/mpeg');
  if ((await store.size(audioKey)) !== mp3.length) throw new Error('Trial audio verification failed');
  await store.write(archiveKey, body, 'application/json');
  const { xml } = await makeFeed(false);
  await store.write(feedKey, xml, 'application/rss+xml');

  // A delayed write can overtake another day's feed. Repair only our own stale output.
  let latest = await makeFeed(false);
  if (latest.previous === xml && latest.xml !== xml) {
    await store.write(feedKey, latest.xml, 'application/rss+xml');
    latest = await makeFeed(false);
  }
  if (latest.previous !== latest.xml) throw new Error('Trial feed verification failed');
}
