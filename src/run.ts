import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { type askModel, ConnectorError, modelName } from './ask.ts';
import { BucketError, type bucket } from './bucket.ts';
import { episodeDay } from './day.ts';
import { type Place, publish } from './publish.ts';
import { countWords, format, news, writeScript } from './script.ts';
import type { Search, search } from './search.ts';
import { configVariable, SettingsError, settings, voiceVariable } from './settings.ts';
import { VoiceError } from './voice.ts';

type Store = Pick<ReturnType<typeof bucket>, 'read'>;

export type Parts = {
  clock: () => Date;
  readFile: (path: string | undefined) => string;
  buckets: (region: string) => (name: string) => Store;
  search: (searches: readonly Search[], day: ReturnType<typeof episodeDay>) => ReturnType<typeof search>;
  ask: typeof askModel;
  print: (script: string) => void | Promise<void>;
  log: (line: string) => void;
};

type Settings = ReturnType<typeof settings>;

/** With it, a run makes the sound too and publishes the episode. */
export type Publication = {
  place: Place;
  bucket: (region: string, name: string) => ReturnType<typeof bucket>;
  voiceKey: string | undefined;
  speak: (script: string, file: string, config: Settings, key: string) => Promise<number>;
};

type Line = {
  outcome: 'ok' | 'warning' | 'degraded' | 'error';
  why?: string;
  day?: string;
  words?: number;
  model?: string;
  parts?: number;
  bytes?: number;
  found?: number;
  empty?: string[];
  failed?: string[];
};

const choiceSchema = z.object({ model: z.string().regex(modelName) });

// An outside part's error can hold a secret, so its text stops here. These three have none in theirs.
export async function outside<T>(what: string, call: () => T | Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if ([BucketError, VoiceError, SettingsError].some((known) => error instanceof known)) throw error;
    throw new Error(`${what} failed`);
  }
}

// What the connector says is another service's text. Only a real time is taken from it, and written anew.
function connectorReason({ resetsAt }: ConnectorError) {
  const time = z.iso.datetime({ offset: true }).safeParse(resetsAt);
  return `no answer from the connector${time.success ? `, back at ${new Date(time.data).toISOString()}` : ''}`;
}

// This program's own errors are all named Error. The text of any other, such as a SyntaxError, can quote input.
function reason(error: unknown) {
  if (!(error instanceof Error)) return 'unknown';
  if (error instanceof SettingsError) return `invalid setting: ${error.known}`;
  if (error instanceof ConnectorError) return connectorReason(error);
  return error.name === 'Error' ? error.message : error.name;
}

async function readJson(open: (name: string) => Store, name: string, key: string): Promise<unknown> {
  const store = await outside('open bucket', () => open(name));
  const text = await outside('read', () => store.read(key));
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('read: not JSON');
  }
}

async function makeSound(speak: (file: string) => Promise<number>) {
  const folder = await outside('temporary folder', () => mkdtemp(join(tmpdir(), 'morning-signal-')));
  try {
    const file = join(folder, 'episode.mp3');
    const count = await outside('voice', () => speak(file));
    return { count, mp3: await outside('read sound', () => readFile(file)) };
  } finally {
    await outside('remove temporary folder', () => rm(folder, { recursive: true, force: true }));
  }
}

export async function showModel(open: (name: string) => Store, config: Settings, line: Line) {
  let name = config.llm.model;
  try {
    const choice = await readJson(open, config.s3_bucket, 'schedule/model.json');
    if (choice !== undefined) {
      const parsed = choiceSchema.safeParse(choice);
      if (!parsed.success) throw new Error('model.json: no valid model name');
      name = parsed.data.model;
    }
  } catch (error) {
    line.outcome = 'warning';
    line.why = reason(error);
  }
  if (!modelName.test(name)) throw new SettingsError('llm.model');
  line.model = name;
  return name;
}

export function steps(parts: Pick<Parts, 'clock' | 'log'>) {
  let failed: string | undefined; // The innermost step that did, for the steps around it.

  async function step<T>(name: string, work: (line: Line) => T | Promise<T>): Promise<T> {
    const start = parts.clock().getTime();
    const line: Line = { outcome: 'ok' };
    try {
      return await work(line);
    } catch (error) {
      line.outcome = 'error';
      line.why = failed ?? reason(error);
      failed ??= `${name}: ${line.why}`;
      throw error;
    } finally {
      const { outcome, ...rest } = line;
      const seconds = (parts.clock().getTime() - start) / 1000;
      parts.log(JSON.stringify({ step: name, outcome, seconds, ...rest }));
    }
  }

  return step;
}

/**
 * Writes today's script and prints it, or publishes the whole episode.
 * Returns whether it did; the log's last line says why not.
 */
export async function run(
  parts: Parts,
  options: { settings: string | undefined; publication?: Publication | undefined },
): Promise<boolean> {
  const { publication } = options;
  const step = steps(parts);

  async function writeToday(config: Settings, today: ReturnType<typeof episodeDay>) {
    const { open, digest } = await step('news', async (line) => {
      const open = await outside('connect', () => parts.buckets(config.s3_region));
      const input = await readJson(open, config.news_context.s3_bucket, config.news_context.s3_key);
      if (input === undefined) throw new Error('news: no digest in the bucket');
      const digest = news(input, today);
      line.words = countWords(digest);
      return { open, digest };
    });

    const searches = config.searches?.[today.kind];
    const found =
      searches &&
      (await step('search', async (line) => {
        const { sections, empty, failed } = await outside('search', () => parts.search(searches, today));
        line.found = Object.keys(sections).length;
        line.empty = empty;
        line.failed = failed;
        // A shorter episode is better than none.
        if (failed.length > searches.length / 2) line.outcome = 'degraded';
        return format(sections);
      }));
    const input = [digest, found].filter(Boolean).join('\n\n');

    const model = await step('model', (line) => showModel(open, config, line));

    return step('script', async (line) => {
      line.model = model;
      const ask = (system: string, user: string) => parts.ask(model)(system, user);
      const script = await writeScript(ask, config.prompts[today.kind], today, input);
      line.words = countWords(script);
      if (!publication) await outside('print', () => parts.print(script));
      return script;
    });
  }

  async function work(whole: Line) {
    const config = await step('settings', async () => {
      const config = settings(await outside(`read ${configVariable}`, () => parts.readFile(options.settings)));
      if (publication?.place === 'show' && config.schedule?.enabled) throw new SettingsError('schedule.enabled');
      return config;
    });

    const today = await step('day', async (line) => {
      const day = episodeDay(await outside('clock', parts.clock));
      line.day = day.day;
      return day;
    });

    if (!publication) return writeToday(config, today);

    const store = await outside('open bucket', () => publication.bucket(config.s3_region, config.s3_bucket));
    const made = await publish(publication.place, store, config, { date: today.day, edition: 'am' }, async () => {
      const key = publication.voiceKey?.trim();
      if (!key) throw new SettingsError(voiceVariable); // Before a model is asked, so it costs nothing.
      const script = await writeToday(config, today);
      whole.words = countWords(script);
      const mp3 = await step('voice', async (line) => {
        const { count, mp3 } = await makeSound((file) => publication.speak(script, file, config, key));
        line.parts = count;
        line.bytes = whole.bytes = mp3.length;
        return mp3;
      });
      return { generated_at: parts.clock().toISOString(), title: null, script, mp3 };
    });
    if (!made) whole.why = 'made already';
  }

  try {
    // A published episode has a last line for the whole of it. A draft has its script.
    await (publication ? step(publication.place, work) : work({ outcome: 'ok' }));
    return true;
  } catch {
    return false; // The failed step has logged its reason.
  }
}
