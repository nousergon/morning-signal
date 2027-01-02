import { z } from 'zod';
import type { EpisodeDay } from './day.ts';

export type Search = { name: string; query: string };
type SearchOptions = { router: string; key: string; fetch: typeof fetch };
type Item = { title: string; source: string; published: string; excerpt: string };

const line = z
  .string()
  .transform((text) => text.replace(/[\s\u0085]+/gu, ' ').trim())
  .pipe(z.string().min(1));
const answer = z.object({
  results: z.array(
    z.object({
      title: line,
      url: z.httpUrl(),
      content: line,
      published_date: line,
    }),
  ),
});

async function lookup(query: string, start: string, { router, key, fetch }: SearchOptions) {
  const body = JSON.stringify({
    query,
    topic: 'news',
    max_results: 5,
    start_date: start,
    filter_by_published_date: true,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    let text: string;
    try {
      const response = await fetch(`${router.replace(/\/$/, '')}/v1/search`, {
        method: 'POST',
        redirect: 'manual',
        headers: { Authorization: `Bearer sk-${key}`, 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        if (response.status === 429 || response.status >= 500) continue;
        return;
      }
      text = await response.text();
    } catch {
      continue;
    }

    try {
      const { results } = answer.parse(JSON.parse(text));
      const earliest = Date.parse(start);
      if (!results.every(({ published_date }) => Date.parse(published_date) >= earliest)) return;
      return results.map(({ title, url, content, published_date }) => {
        const address = new URL(url);
        const source = address.hostname.replace(/^www\./, '');
        const excerpt = content.slice(0, 500).toWellFormed();
        if ([title, source, published_date, excerpt].some((field) => field.includes(key))) {
          throw new Error('search: unsafe response');
        }
        return { url: address.href, item: { title, source, published: published_date, excerpt } };
      });
    } catch {
      return;
    }
  }
}

export async function search(searches: readonly Search[], day: EpisodeDay, options: SearchOptions) {
  if (!options.key || searches.some(({ name }) => name.includes(options.key)))
    throw new Error('search: invalid settings');
  const start = new Date(day.day);
  start.setUTCDate(start.getUTCDate() - (day.kind === 'weekend' ? 3 : 1));
  const startDate = start.toISOString().slice(0, 10);

  // Keep input order for shared URLs, even when the later request finishes first.
  const pending = searches.entries();
  const answers: Awaited<ReturnType<typeof lookup>>[] = [];
  async function worker() {
    for (const [index, { query }] of pending) {
      answers[index] = await lookup(query, startDate, options);
    }
  }
  await Promise.all([worker(), worker(), worker()]);

  const sections = new Map<string, Item[]>();
  const failed: string[] = [];
  const empty: string[] = [];
  const seen = new Set<string>();
  for (const [index, { name }] of searches.entries()) {
    const results = answers[index];
    if (!results) {
      failed.push(name);
      continue;
    }
    const items = [];
    for (const { url, item } of results) {
      if (seen.has(url)) continue;
      seen.add(url);
      items.push(item);
    }
    if (!items.length) empty.push(name);
    else sections.set(name, [...(sections.get(name) ?? []), ...items]);
  }
  return { sections: Object.fromEntries(sections), failed, empty };
}
