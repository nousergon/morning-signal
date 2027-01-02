import { z } from 'zod';
import type { bucket } from './bucket.ts';
import { pacificDay } from './day.ts';
import { outside, type Parts, showModel, steps } from './run.ts';
import { configVariable, settings } from './settings.ts';

type Store = Pick<ReturnType<typeof bucket>, 'list' | 'read' | 'write'>;
type DrillParts = Pick<Parts, 'clock' | 'readFile' | 'ask' | 'log'> & {
  buckets: (region: string) => (name: string) => Store;
};

const dated = z.object({ day: z.iso.date() });
const text = z.string().regex(/\S/);
const reference = z.strictObject({ title: text, url: z.url({ protocol: /^https?$/ }), note: text });
const answer = z.strictObject({ title: text, markdown: text, references: z.array(reference) });

const stored = answer.extend({
  ...dated.shape,
  number: z.int().positive(),
  topic: text,
  model: text,
  imported: z.boolean(),
});

function filename(number: number) {
  return `${String(number).padStart(3, '0')}.json`;
}

async function next(store: Store, prefix: string, day: string) {
  let highest = 0;
  for (const { key } of await outside('list', () => store.list(prefix))) {
    const file = key.slice(prefix.length);
    const digits = /^(\d+)\.json$/.exec(file)?.[1];
    if (!digits) continue;
    const number = Number(digits);
    if (!Number.isSafeInteger(number + 1)) throw new Error('invalid drill number');
    if (filename(number) !== file) continue;
    highest = Math.max(highest, number);
    const body = await outside('read', () => store.read(key));
    try {
      const entry = JSON.parse(body ?? '');
      if (dated.parse(entry).day !== day) continue;
      if (stored.parse(entry).number !== number) throw new Error();
      return;
    } catch {
      throw new Error('invalid stored drill');
    }
  }
  return highest + 1;
}

async function question(ask: ReturnType<Parts['ask']>, prompt: string, number: number, topic: string, pass: number) {
  const filled = prompt.replace(/\{(number|topic)\}/g, (_, key) => (key === 'number' ? String(number) : topic));
  const user = [filled];
  if (!prompt.includes('{number}')) user.push(`Drill ${number}.`);
  if (!prompt.includes('{topic}')) user.push(`Topic: ${topic}.`);
  if (pass > 1)
    user.push(`This is the ${pass === 2 ? 'second pass' : `pass number ${pass}`}. Use a different scenario.`);
  const system =
    'Return only JSON: {"title":"...", "markdown":"...", "references":[{"title":"...", "url":"...", "note":"..."}]}.';
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await outside('ask', () => ask(system, user.join('\n')));
    try {
      return answer.parse(JSON.parse(reply));
    } catch {
      user.push('The last answer was invalid. Return only the requested JSON.');
    }
  }
  throw new Error('invalid drill answer');
}

async function reachable(url: string) {
  try {
    const response = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10_000) });
    void response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

class MissingDrill extends Error {}

export async function drill(parts: DrillParts, path: string | undefined) {
  const step = steps(parts);
  try {
    const { config, drill } = await step('settings', async () => {
      const config = settings(await outside(`read ${configVariable}`, () => parts.readFile(path)));
      if (!config.drill) throw new MissingDrill('drill setting missing');
      return { config, drill: config.drill };
    });
    const day = await step('day', (line) => {
      line.day = dated.parse(pacificDay(parts.clock())).day;
      return line.day;
    });
    const { open, store, number } = await step('list', async (line) => {
      const open = await outside('connect', () => parts.buckets(config.s3_region));
      const store = await outside('open bucket', () => open(drill.bucket));
      const number = await next(store, drill.prefix, day);
      if (number === undefined) line.why = 'drill skipped: already written';
      return { open, store, number };
    });
    if (number === undefined) return 0;

    const model = await step('model', (line) => {
      if (!drill.model) return showModel(open, config, line);
      line.model = drill.model;
      return drill.model;
    });
    const { topic, title, markdown, references } = await step('question', async () => {
      const ask = await outside('model', () => parts.ask(model));
      const pass = Math.floor((number - 1) / drill.topics.length) + 1;
      const topic = drill.topics[(number - 1) % drill.topics.length];
      if (!topic) throw new Error('missing topic');
      return { topic, ...(await question(ask, drill.prompt, number, topic, pass)) };
    });
    const checked = await step('references', async (line) => {
      const results = new Map<string, boolean>();
      for (const { url } of references) {
        if (!results.has(url)) results.set(url, await reachable(url));
      }
      const kept = references.filter(({ url }) => results.get(url));
      line.found = kept.length;
      if (!kept.length || kept.length !== references.length) line.outcome = 'degraded';
      return kept;
    });
    const key = `${drill.prefix}${filename(number)}`;
    const body = JSON.stringify({ number, title, topic, day, markdown, references: checked, model, imported: false });
    await step('write', () => outside('write', () => store.write(key, body, 'application/json', null)));
    await step('read', async () => {
      if ((await outside('read', () => store.read(key))) !== body) throw new Error('drill read back differs');
    });
    return 0;
  } catch (error) {
    return error instanceof MissingDrill ? 2 : 1;
  }
}
