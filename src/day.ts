/** The day of an episode in Seattle, and what follows from it. */

import holidays from './market-holidays.json' with { type: 'json' };

const HOLIDAYS = new Set(holidays);
const YEARS = new Set(holidays.map((day) => day.slice(0, 4)));

export type EpisodeDay = {
  day: string;
  kind: 'weekday' | 'weekend';
  file: string;
  opener: string;
  date?: string;
  fileName?: string;
  filename?: string;
  name?: string;
};

const SEATTLE_DATE = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** The Seattle date determines the edition. Market holidays count as weekends. */
export function episodeDay(now: Date): EpisodeDay {
  const parts = SEATTLE_DATE.formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const year = part('year');
  const month = part('month');
  const date = part('day');
  const day = `${year}-${month}-${date}`;

  if (!YEARS.has(year)) {
    throw new Error(`no market holidays for ${year}`);
  }

  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  const weekend = weekday === 0 || weekday === 6 || HOLIDAYS.has(day);
  const kind = weekend ? 'weekend' : 'weekday';
  const opener = weekend ? 'Welcome to Morning Signal, weekend edition.' : 'Welcome to Morning Signal.';

  const result: EpisodeDay = { day, kind, file: `${day}-am`, opener };
  Object.defineProperties(result, {
    date: { value: day },
    fileName: { value: result.file },
    filename: { value: result.file },
    name: { value: result.file },
  });
  return result;
}
