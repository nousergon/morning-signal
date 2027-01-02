import { z } from 'zod';
import { ConnectorError } from './ask.ts';
import type { EpisodeDay } from './day.ts';

const friendlyDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeZone: 'UTC' });
const optionalText = z.string().trim().nullish();
const sectionsSchema = z.record(
  z.string(),
  z.array(
    z.object({
      title: optionalText,
      ticker: optionalText,
      source: optionalText,
      published: optionalText,
      excerpt: optionalText,
    }),
  ),
);
const digestSchema = z.object({ date: z.string(), sections: sectionsSchema });

export function message(day: EpisodeDay, news: string): string {
  if (!news.trim()) throw new Error('message: no news');
  const edition = day.kind === 'weekend' ? 'WEEKEND' : 'MORNING';
  return [
    `Today is ${friendlyDate.format(new Date(day.day))}. This is the ${edition} edition of Morning Signal.`,
    news,
    "Write today's episode as the system prompt says, from the news above only. Nobody can search or call a tool. Leave out what has no news above, and don't say that it is missing.",
    `Begin with exactly this line and nothing before it: ${day.opener}`,
  ].join('\n\n');
}

/** The sections as the model gets them. Items without a title, and sections without items, are left out. */
export function format(input: z.infer<typeof sectionsSchema>): string {
  const sections = [];
  for (const [name, items] of Object.entries(input)) {
    const bullets = [];
    for (const { title, ticker, source, published, excerpt } of items) {
      if (!title) continue;
      const prefix = ticker ? `[${ticker}] ` : '';
      const attribution = [source, published].filter(Boolean).join(', ');
      bullets.push(`- ${prefix}${title}${attribution ? ` (${attribution})` : ''}${excerpt ? ` — ${excerpt}` : ''}`);
    }
    if (bullets.length) {
      const heading = name
        .replaceAll('_', ' ')
        .trim()
        .toLowerCase()
        .replace(/(\p{L})(\p{L}*)/gu, (_, first: string, rest: string) => first.toUpperCase() + rest);
      sections.push([`## ${heading}`, ...bullets].join('\n'));
    }
  }
  return sections.join('\n\n');
}

export function news(digest: unknown, day: EpisodeDay): string {
  const parsed = digestSchema.safeParse(digest);
  if (!parsed.success) throw new Error('news: malformed digest');
  if (parsed.data.date !== day.day) throw new Error('news: digest is for another day');
  const text = format(parsed.data.sections);
  if (!text) throw new Error('news: digest has no titled items');
  return text;
}

// Match model process narration at the start of a paragraph (ported from claude.py).
const metaPreamble = [
  /^(I'll|I will|I need to|I need more|I'm going to|I am going to|Let me|Let's|Now let me|First,?\s+let me)\b.{0,40}\b(search|searching|gather|gathering|compile|compiling|research(ing)?|look(ing)?\s+up|fetch|pull(ing)?|find\b|the segment|the coverage|the briefing|enough info|more info|the latest|fresh info)/i,
  /^(Great|Sure|Okay|OK|Alright|Got it|Perfect|Excellent)[,.!:](?:\s|$)/i,
  /^Here(\s+is|'s)\s+(your|the|today's)\s+(edition|briefing|episode|segment)\b/i,
  /^(I\s+)?(gather|gathering|search(ing)?\s+for|look(ing)?\s+up|fetch|pull(ing)?\s+up)\b.{0,40}\b(fresh|latest|current|recent|information|news|data|info|updates?|developments?)\b/i,
  /^(?:I\s+)?now\s+have\s+(enough|comprehensive|sufficient|solid)\b/i,
  /^(the\s+)?search\s+results?\s+(show|indicate|reveal|confirm|suggest|point\s+to)\b/i,
  /^(Based on|According to|Looking at|From|Drawing on)\b.{0,40}\bsearch(es|ing)?\b/i,
  /^(I\s+)?(craft|crafting|compile|compiling|prepare|preparing|put\s+together)\b.{0,40}\b(segment|briefing|episode)\b/i,
  /^(?:I\s+)?need\s+(more|additional|fresher?|the\s+latest)\b.{0,30}\b(current|recent|up-to-date|information|data|coverage|news)\b/i,
];

export function cleanOpening(text: string, opener: string): string {
  const opening = text.indexOf(opener);
  if (opening >= 0 && opening < 800) return text.slice(opening).trimEnd();

  const body = text.trim();
  // Keep the separators so cleaning the opening does not rewrite the remaining paragraphs.
  const paragraphs = body.split(/(\r?\n(?:[ \t]*\r?\n)+)/);
  const firstSpoken = paragraphs.findIndex((paragraph, index) => {
    if (index % 2 !== 0) return false;
    const firstLine = paragraph.trimStart().split(/\r?\n/, 1)[0] ?? '';
    return !metaPreamble.some((pattern) => pattern.test(firstLine));
  });
  const script = firstSpoken < 0 ? body : paragraphs.slice(firstSpoken).join('').trimStart();
  return script.startsWith(opener) ? script : `${opener} ${script}`.trimEnd();
}

export function countWords(text: string) {
  return text.match(/\S+/g)?.length ?? 0;
}

const minimumWords = 500;
const toolCall = /<\s*(?:tool_calls|function_calls)\s*>|<\s*invoke\s+name\s*=/i;

type Ask = (system: string, user: string) => string | Promise<string>;

export async function writeScript(ask: Ask, prompt: string, day: EpisodeDay, news: string): Promise<string> {
  const user = message(day, news);
  for (let attempt = 0; ; attempt++) {
    let answer: unknown;
    try {
      answer = await ask(prompt, user);
    } catch (error) {
      if (error instanceof ConnectorError) throw error;
      throw new Error('writeScript: ask failed');
    }

    const text = typeof answer === 'string' ? answer : '';
    const words = countWords(text);
    const failure = toolCall.test(text)
      ? 'written-out tool call'
      : words < minimumWords
        ? `minimum ${minimumWords} words`
        : undefined;
    if (!failure) return cleanOpening(text, day.opener);
    if (attempt === 1) throw new Error(`writeScript: ${failure} check failed (${words} words)`);
  }
}
