import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { type askModel, ConnectorError, modelName } from './ask.ts';
import { BucketError, type bucket } from './bucket.ts';
import { episodeDay } from './day.ts';
import { inTrialFeed, publishTrial } from './publish.ts';
import { countWords, news, writeScript } from './script.ts';
import { configVariable, SettingsError, settings } from './settings.ts';
import { VoiceError } from './voice.ts';

type Store = Pick<ReturnType<typeof bucket>, 'read'>;

export type Parts = {
  clock: () => Date;
  readFile: (path: string | undefined) => string;
  buckets: (region: string) => (name: string) => Store;
  ask: typeof askModel;
  print: (script: string) => void | Promise<void>;
  log: (line: string) => void;
};

type Settings = ReturnType<typeof settings>;

/**
 * With it, a run makes the sound too and puts the episode into the trial's feed.
 * One run at a time: the service manager that starts it doesn't start a second one beside it, so there is no lock here.
 */
export type Trial = {
  force: boolean;
  bucket: (region: string, name: string) => ReturnType<typeof bucket>;
  speak: (script: string, file: string, config: Settings) => Promise<number>;
};

type Line = {
  outcome: 'ok' | 'warning' | 'error';
  why?: string;
  day?: string;
  words?: number;
  model?: string;
  parts?: number;
  bytes?: number;
};

const choiceSchema = z.object({ model: z.string().regex(modelName) });

// An outside part's error can hold a secret, so its text stops here. A BucketError and a VoiceError have none.
async function outside<T>(what: string, call: () => T | Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof BucketError || error instanceof VoiceError) throw error;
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

async function makeSound(speak: Trial['speak'], script: string, config: Settings) {
  const folder = await outside('temporary folder', () => mkdtemp(join(tmpdir(), 'morning-signal-')));
  try {
    const file = join(folder, 'episode.mp3');
    const count = await outside('voice', () => speak(script, file, config));
    return { count, sound: await outside('read sound', () => readFile(file)) };
  } finally {
    await outside('remove temporary folder', () => rm(folder, { recursive: true, force: true }));
  }
}

/** Writes today's script and prints it, or publishes it as a trial. Returns whether it did; the log says why not. */
export async function run(
  parts: Parts,
  options: { settings: string | undefined; trial?: Trial | undefined },
): Promise<boolean> {
  const { trial } = options;
  const begin = parts.clock().getTime();
  const whole: Line = { outcome: 'ok' };

  function log(name: string, start: number, { outcome, ...rest }: Line) {
    const seconds = (parts.clock().getTime() - start) / 1000;
    parts.log(JSON.stringify({ step: name, outcome, seconds, ...rest }));
  }

  async function step<T>(name: string, work: (line: Line) => T | Promise<T>): Promise<T> {
    const start = parts.clock().getTime();
    const line: Line = { outcome: 'ok' };
    try {
      return await work(line);
    } catch (error) {
      line.outcome = 'error';
      line.why = reason(error);
      whole.why = `${name}: ${line.why}`;
      throw error;
    } finally {
      log(name, start, line);
    }
  }

  try {
    const config = await step('settings', async () =>
      settings(await outside(`read ${configVariable}`, () => parts.readFile(options.settings))),
    );

    const today = await step('day', async (line) => {
      const day = episodeDay(await outside('clock', parts.clock));
      line.day = day.day;
      return day;
    });

    const episode = { date: today.day, edition: 'am' } as const;
    const store =
      trial &&
      (await step('trial feed', async (line) => {
        const store = await outside('open bucket', () => trial.bucket(config.s3_region, config.s3_bucket));
        if (trial.force || !(await outside('read', () => inTrialFeed(store, config, episode)))) return store;
        line.why = whole.why = 'already in the feed';
        return undefined;
      }));
    if (trial && !store) return true;

    const { open, digest } = await step('news', async (line) => {
      const open = await outside('connect', () => parts.buckets(config.s3_region));
      const input = await readJson(open, config.news_context.s3_bucket, config.news_context.s3_key);
      if (input === undefined) throw new Error('news: no digest in the bucket');
      const digest = news(input, today);
      line.words = countWords(digest);
      return { open, digest };
    });

    const model = await step('model', async (line) => {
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
    });

    const script = await step('script', async (line) => {
      line.model = model;
      const ask = (system: string, user: string) => parts.ask(model)(system, user);
      const script = await writeScript(ask, config.prompts[today.kind], today, digest);
      line.words = whole.words = countWords(script);
      if (!trial) await outside('print', () => parts.print(script));
      return script;
    });
    if (!trial || !store) return true;

    const sound = await step('voice', async (line) => {
      const { count, sound } = await makeSound(trial.speak, script, config);
      line.parts = count;
      line.bytes = whole.bytes = sound.length;
      return sound;
    });
    await step('publish', async (line) => {
      const generated_at = parts.clock().toISOString();
      await publishTrial(store, config, { ...episode, generated_at, title: null, script }, sound);
      line.bytes = sound.length;
    });
    return true;
  } catch {
    whole.outcome = 'error';
    return false; // The failed step has logged its reason.
  } finally {
    if (trial) log('trial', begin, whole);
  }
}
