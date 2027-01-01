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

  // Validate the replacement feed before overwriting any part of a published episode.
  const replacement = { name, episode: current, size: mp3.length };
  const episodes = [replacement];
  for (const { key } of await store.list(archive)) {
    const item = readEntry(key, await store.read(key));
    if (key === archiveKey) continue;
    const size = await store.size(`episodes/${item.episode.audio_file}`);
    if (!size) throw new Error(`Missing or empty audio for ${key}`);
    episodes.push({ ...item, size });
  }

  const podcast = { ...settings.podcast, title: `${settings.podcast.title} (trial)` };
  const trial = { ...settings, podcast };
  const xml = feed(trial, episodes, current.generated_at);
  const expected = feed(trial, [replacement], current.generated_at);
  if (lost(expected, xml, settings.feed_max_episodes).length) throw new Error('Trial feed omits episode');
  const previous = await store.read(feedKey);
  if (previous !== undefined) {
    // Check against the entire archive so even a one-item feed can rotate.
    const all = feed({ ...trial, feed_max_episodes: episodes.length }, episodes, current.generated_at);
    if (lost(previous, all, Infinity).length) throw new Error('Trial feed would lose a published episode');
  }

  await store.write(audioKey, mp3, 'audio/mpeg');
  await store.write(archiveKey, JSON.stringify(current), 'application/json');
  await store.write(feedKey, xml, 'application/rss+xml');

  if ((await store.read(feedKey)) !== xml) throw new Error('Trial feed verification failed');
  if ((await store.size(audioKey)) !== mp3.length) throw new Error('Trial audio verification failed');
}
