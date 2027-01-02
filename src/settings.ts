import { parseDocument } from 'yaml';
import { z } from 'zod';
import { modelName } from './ask.ts';

const text = z.string().regex(/\S/);
const ignored = z.unknown().optional();

// Keys used only by the Python reader in morning_signal/config.py. Two of them have to be empty here.
const pythonOnly = {
  root: {
    s3_prefix: z.literal('').optional(), // This version writes at the bucket's root only.
    fallback_llm: ignored,
    max_tokens: ignored,
    web_search_max_uses: ignored,
    min_grounding_citations: ignored,
    min_script_words: ignored,
    required_search_topics: z
      .array(
        z.strictObject({
          name: ignored,
          keywords: ignored,
          min_matches: ignored,
          editions: ignored,
        }),
      )
      .optional(),
    required_search_topics_fatal: ignored,
    required_search_topics_recover: ignored,
    skip_dates: z.array(z.never()).nullish(), // It has no days off.
    notifications: z.strictObject({ enabled: ignored, telegram_message_thread_id: ignored }).nullish(),
  },
  tts: { engine: ignored, polly_voice: ignored, polly_engine: ignored, google_max_sentence_chars: ignored },
  news_context: { enabled: ignored, required: ignored },
} satisfies Record<string, z.ZodRawShape>;

function shared<T extends z.ZodRawShape>(shape: T, extra: object) {
  return z.strictObject({ ...extra, ...shape }).transform((value) => {
    for (const key of Object.keys(extra)) Reflect.deleteProperty(value, key);
    return value;
  });
}

const llm = z
  .string()
  .transform((value, ctx) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Invalid JSON' });
      return z.NEVER;
    }
  })
  .pipe(z.strictObject({ provider: z.literal('krepis-agent'), model: text }));

const searches = z
  .array(z.strictObject({ name: text, query: text }))
  .min(1)
  .refine((list) => new Set(list.map(({ name }) => name)).size === list.length, 'Two searches have the same name');

const schema = shared(
  {
    s3_bucket: text,
    s3_region: text,
    base_url: z.httpUrl(),
    podcast: z.strictObject({
      title: text,
      description: text,
      author: z.string().optional(),
      email: z.string().optional(),
      language: z.string().optional(),
      category: z.string().optional(),
      subcategory: z.string().optional(),
      explicit: z.boolean().optional(),
      artwork: z.string().optional(),
    }),
    tts: shared({ google_voice: text, google_language: text, speed: z.number().positive() }, pythonOnly.tts),
    feed_max_episodes: z.int().positive(),
    news_context: shared({ s3_bucket: text, s3_key: text }, pythonOnly.news_context),
    prompts: z.strictObject({ weekday: text, weekend: text }),
    llm,
    drill: z
      .strictObject({
        prompt: text,
        topics: z.array(text).min(1),
        bucket: text,
        prefix: text,
        model: z.string().regex(modelName).optional(),
      })
      .optional(),
    // Special days and days off, which only the Python version knows. The show refuses it, the trial doesn't mind.
    schedule: z.strictObject({ enabled: z.boolean().optional(), s3_bucket: ignored, s3_key: ignored }).nullish(),
    searches: z.strictObject({ weekday: searches, weekend: searches }).optional(),
  },
  pythonOnly.root,
);

export const configVariable = 'MORNING_SIGNAL_CONFIG';
export const voiceVariable = 'MORNING_SIGNAL_GOOGLE_KEY';

/** Its text can name a key that the schema doesn't know. `known` holds only the schema's own keys. */
export class SettingsError extends Error {
  readonly known: string;

  constructor(message: string, known = message) {
    super(message);
    this.known = known;
  }
}

export function settings(source: string) {
  let input: unknown;
  try {
    const document = parseDocument(source, { stringKeys: true });
    if (!document.errors.length && !document.warnings.length) input = document.toJS();
  } catch {
    throw new SettingsError(configVariable);
  }

  const result = schema.safeParse(input);
  if (result.success) return result.data;

  const issues = result.error.issues;
  const issue = issues.find((entry) => entry.code === 'unrecognized_keys') ?? issues[0];
  const path = issue?.path ?? [];
  if (issue?.code === 'unrecognized_keys') {
    const known = [...path, 'unknown key'].join('.');
    throw new SettingsError([...path, issue.keys.join(', ')].join('.'), known);
  }
  throw new SettingsError(path.join('.') || configVariable);
}
