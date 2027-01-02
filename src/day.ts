import holidays from './market-holidays.json' with { type: 'json' };

export type EpisodeDay = {
  day: string;
  kind: 'weekday' | 'weekend';
  file: string;
  opener: string;
};

const seattle = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  era: 'short',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
});
const marketHolidays = new Set(holidays);
const holidayYears = new Set(holidays.map((day) => day.slice(0, 4)));

export function pacificDay(now: Date) {
  const {
    year,
    month,
    day: date,
    weekday,
    era,
  } = Object.fromEntries(seattle.formatToParts(now).map(({ type, value }) => [type, value]));
  return { year, weekday, era, day: `${year}-${month}-${date}` };
}

export function episodeDay(now: Date): EpisodeDay {
  const { year, weekday, era, day } = pacificDay(now);
  if (era !== 'AD' || !year || !holidayYears.has(year)) {
    throw new Error(`Market holidays are not listed for ${year}${era === 'BC' ? ' BC' : ''}`);
  }

  const weekend = weekday === 'Sat' || weekday === 'Sun' || marketHolidays.has(day);
  return {
    day,
    kind: weekend ? 'weekend' : 'weekday',
    file: `${day}-am`,
    opener: `Welcome to Morning Signal${weekend ? ', weekend edition' : ''}.`,
  };
}
