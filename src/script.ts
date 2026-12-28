/** The request to the model, the news as text, and the script it writes. */

import type { EpisodeDay } from './day.ts';

export type NewsItem = {
  title?: string | null;
  ticker?: string | null;
  source?: string | null;
  published?: string | null;
  excerpt?: string | null;
};

export type Digest = {
  date?: string | null;
  sections?: Record<string, readonly NewsItem[] | null | undefined> | null;
};

type Day = Pick<EpisodeDay, 'day' | 'kind' | 'opener'>;

export type Ask = (system: string, user: string) => string | Promise<string>;

const MIN_WORDS = 500;
const TOOL_CALL = /<\s*(?:tool_calls|function_calls)\s*>|<\s*invoke\s+name\s*=/i;

const META_PREAMBLE_LINE_PATTERNS = [
  /^\s*(I'll|I will|I need to|I need more|I'm going to|I am going to|Let me|Let's|Now let me|First,?\s+let me)\b.{0,40}\b(search|searching|gather|gathering|compile|compiling|research(ing)?|look(ing)?\s+up|fetch|pull(ing)?|find\b|the segment|the coverage|the briefing|enough info|more info|the latest|fresh info)/i,
  /^\s*(Great|Sure|Okay|OK|Alright|Got it|Perfect|Excellent)[,.!:]\s/i,
  /^\s*Here(\s+is|'s)\s+(your|the|today's)\s+(edition|briefing|episode|segment)\b/i,
  /^\s*(I\s+)?(gather|gathering|search(ing)?\s+for|look(ing)?\s+up|fetch|pull(ing)?\s+up)\b.{0,40}\b(fresh|latest|current|recent|information|news|data|info|updates?|developments?)\b/i,
  /\bnow\s+have\s+(enough|comprehensive|sufficient|solid)\b/i,
  /^\s*(the\s+)?search\s+results?\s+(show|indicate|reveal|confirm|suggest|point\s+to)\b/i,
  /^\s*(Based on|According to|Looking at|From|Drawing on)\b.{0,40}\bsearch(es|ing)?\b/i,
  /^\s*(I\s+)?(craft|crafting|compile|compiling|prepare|preparing|put\s+together)\b.{0,40}\b(segment|briefing|episode)\b/i,
  /\bneed\s+(more|additional|fresher?|the\s+latest)\b.{0,30}\b(current|recent|up-to-date|information|data|coverage|news)\b/i,
];

const FRIENDLY_DATE = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  weekday: 'long',
  month: 'long',
  day: 'numeric',
  year: 'numeric',
});

function field(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function words(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function heading(name: string): string {
  const text = name.replace(/_/g, ' ').trim().toLowerCase();
  return text.replace(/\b\w/g, (letter) => letter.toUpperCase()) || name;
}

function formatItem(item: NewsItem): string | null {
  const title = field(item.title);
  if (!title) return null;

  const ticker = field(item.ticker);
  const source = field(item.source);
  const published = field(item.published);
  const excerpt = field(item.excerpt);

  const prefix = ticker ? `[${ticker}] ` : '';
  const attributionParts = [source, published].filter(Boolean);
  const attribution = attributionParts.length > 0 ? ` (${attributionParts.join(', ')})` : '';
  const tail = excerpt ? ` — ${excerpt}` : '';
  return `- ${prefix}${title}${attribution}${tail}`;
}

/** Format a day's news digest as text. */
export function news(digest: Digest, day: Pick<EpisodeDay, 'day'>): string {
  if (digest.date !== day.day) {
    throw new Error(`digest date ${String(digest.date)} does not match ${day.day}`);
  }

  const blocks: string[] = [];
  const sections: Record<string, readonly NewsItem[] | null | undefined> = digest.sections ?? {};
  for (const [name, items] of Object.entries(sections)) {
    if (!Array.isArray(items)) continue;
    const bullets = items.map((item) => formatItem(item)).filter((line): line is string => line !== null);
    if (bullets.length === 0) continue;
    blocks.push(`## ${heading(name)}\n${bullets.join('\n')}`);
  }

  if (blocks.length === 0) {
    throw new Error(`news digest for ${day.day} has no items`);
  }
  return blocks.join('\n\n');
}

/** Build the request to the model. */
export function message(day: Day, newsInput: string | Digest): string {
  const date = FRIENDLY_DATE.format(new Date(`${day.day}T12:00:00Z`));
  const edition = day.kind === 'weekend' ? 'WEEKEND' : 'MORNING';
  const newsText = typeof newsInput === 'string' ? newsInput : news(newsInput, day);
  return [
    `Today is ${date}. This is the ${edition} edition of Morning Signal.`,
    newsText,
    "Write today's episode as the system prompt says, from the news above only. Nobody can search or call a tool. Leave out what has no news above, and don't say that it is missing.",
    `Begin with exactly this line and nothing before it: ${day.opener}`,
  ].join('\n\n');
}

function cleanOpening(script: string, opener: string): string {
  if (!script) return script;

  const idx = script.slice(0, 800).indexOf(opener);
  if (idx === 0) return script;
  if (idx > 0) return script.slice(idx).trimStart();

  const paragraphs = script.split(/\r?\n[ \t]*\r?\n/);
  while (paragraphs.length > 0) {
    const first = paragraphs[0]?.trim() ?? '';
    if (!first) {
      paragraphs.shift();
      continue;
    }
    const firstLine = first.split('\n', 1)[0] ?? '';
    if (META_PREAMBLE_LINE_PATTERNS.some((pattern) => pattern.test(firstLine))) {
      paragraphs.shift();
      continue;
    }
    break;
  }

  const scrubbed = paragraphs.join('\n\n').trim();
  return scrubbed || script;
}

/** Ask for the script, check it, and clean its opening. Retry once on a failed check. */
export async function writeScript(ask: Ask, prompt: string, day: Day, newsInput: string | Digest): Promise<string> {
  const user = message(day, newsInput);
  let failure: Error | undefined;

  for (let attempt = 0; attempt < 2; attempt++) {
    const answer = await ask(prompt, user);
    const count = words(answer);
    if (count < MIN_WORDS) {
      failure = new Error(`word count check failed: ${count} words; at least ${MIN_WORDS} words required`);
      continue;
    }
    if (TOOL_CALL.test(answer)) {
      failure = new Error(`tool call check failed: written-out tool call found (${count} words)`);
      continue;
    }

    const script = cleanOpening(answer, day.opener);
    return script.startsWith(day.opener) ? script : `${day.opener} ${script}`;
  }

  throw failure;
}
