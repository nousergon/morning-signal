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

function files({ date, edition }: z.infer<typeof fields>) {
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

/** Whether the trial's feed has the episode. An entry alone is not enough: a run can stop before it writes the feed. */
export async function inTrialFeed(
  store: Pick<Store, 'read'>,
  episode: Pick<z.infer<typeof fields>, 'date' | 'edition'>,
) {
  const text = await store.read(feedKey);
  return text?.includes(`/episodes/trial-${episode.date}-${episode.edition}.mp3`) ?? false;
}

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

  const podcast = { ...settings.podcast, title: `${settings.podcast.title} (trial)` };
  const trial = { ...settings, podcast };
  const replacement = { name, episode: current, size: mp3.length };
  const expected = feed(trial, [replacement], current.generated_at);
  const body = JSON.stringify(current);
  const generated = Date.parse(current.generated_at);

  async function makeFeed(preview: boolean) {
    const previous = await store.read(feedKey);
    const episodes = preview ? [replacement] : [];
    let built = generated;
    for (const { key } of await store.list(archive)) {
      const text = await store.read(key);
      const item = readEntry(key, text);
      const saved = Date.parse(item.episode.generated_at);
      if (key === archiveKey) {
        if (preview) {
          if (saved > generated) throw new Error(`Stale episode for ${key}`);
          continue;
        }
        if (text !== body) throw new Error(`Unexpected episode in ${key}`);
      }
      const size = await store.size(`episodes/${item.episode.audio_file}`);
      if (key === archiveKey && size !== mp3.length) throw new Error('Trial audio verification failed');
      if (!size) throw new Error(`Missing or empty audio for ${key}`);
      built = Math.max(built, saved);
      episodes.push({ ...item, size });
    }

    const xml = feed(trial, episodes, new Date(built));
    if (lost(expected, xml, settings.feed_max_episodes).length) throw new Error('Trial feed omits episode');
    if (previous !== undefined) {
      // Check against the entire archive so even a one-item feed can rotate.
      const all = feed({ ...trial, feed_max_episodes: episodes.length }, episodes, new Date(built));
      if (lost(previous, all, Infinity).length) throw new Error('Trial feed would lose a published episode');
    }
    return { xml, previous };
  }

  // Check the proposed revision before replacing any part of a published episode.
  await makeFeed(true);
  await store.write(audioKey, mp3, 'audio/mpeg');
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
