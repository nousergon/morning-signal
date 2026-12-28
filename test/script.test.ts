import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { episodeDay } from '../src/day.ts';
import { message, news, writeScript } from '../src/script.ts';

type OpeningCase = {
  text: string;
  opener: string;
  script: string;
};

const OPENINGS = JSON.parse(readFileSync(new URL('./answers/opening.json', import.meta.url), 'utf8')) as OpeningCase[];
const FILLER = 'word '.repeat(600).trim();

test('at 07:30 UTC on 2028-03-07 it is still March 6 in Seattle', () => {
  const day = episodeDay(new Date('2028-03-07T07:30:00Z'));
  assert.equal(day.day, '2028-03-06');
  assert.equal(day.kind, 'weekday');
  assert.equal(day.file, '2028-03-06-am');
  assert.equal(day.opener, 'Welcome to Morning Signal.');
});

test('a trading holiday on a weekday is weekend', () => {
  const day = episodeDay(new Date('2028-01-17T15:00:00Z'));
  assert.equal(day.day, '2028-01-17');
  assert.equal(day.kind, 'weekend');
  assert.equal(day.opener, 'Welcome to Morning Signal, weekend edition.');
});

test('a year missing from the holiday list is an error that names it', () => {
  assert.throws(() => episodeDay(new Date('2029-01-02T15:00:00Z')), /2029/);
});

test('opening answers clean to the recorded scripts', async () => {
  for (const opening of OPENINGS) {
    const day: { day: string; kind: 'weekday' | 'weekend'; opener: string } = {
      day: '2028-03-07',
      kind: opening.opener === 'Welcome to Morning Signal.' ? 'weekday' : 'weekend',
      opener: opening.opener,
    };
    const text = `${opening.text}\n\n${FILLER}`;
    const expected = `${opening.script}\n\n${FILLER}`;
    const script = await writeScript(async () => text, 'system', day, 'news');
    assert.equal(script, expected);
  }
});

test('an opener at the start keeps a first paragraph that looks like a preamble', async () => {
  const day = {
    day: '2028-03-07',
    kind: 'weekday' as const,
    opener: 'Welcome to Morning Signal.',
  };
  const text = `Welcome to Morning Signal. Regulators say they need more data before cutting rates.\n\n${FILLER}`;
  const script = await writeScript(async () => text, 'system', day, 'news');
  assert.equal(script, text);
});

test('CRLF paragraph breaks let a leading preamble be removed', async () => {
  const day = {
    day: '2028-03-07',
    kind: 'weekday' as const,
    opener: 'Welcome to Morning Signal.',
  };
  const script = await writeScript(
    async () => `Let me compile the segment.\r\n\r\n${FILLER}`,
    'system',
    day,
    'news',
  );
  assert.equal(script, `Welcome to Morning Signal. ${FILLER}`);
});

test('spaces or tabs on a blank line keep the first news paragraph separate from the preamble', async () => {
  const day = episodeDay(new Date('2028-03-07T15:00:00Z'));
  const body = `The Fed held rates steady.\n\n${FILLER}`;
  for (const blank of ['  ', '\t']) {
    const text = `Let me compile the segment.\n${blank}\n${body}`;
    const script = await writeScript(async () => text, 'system', day, 'news');
    assert.equal(script, `${day.opener} ${body}`);
  }
});

test('news formats sections and omits missing parts and empty sections', () => {
  const day = { day: '2028-03-07' };
  const digest = {
    date: '2028-03-07',
    sections: {
      macro_news: [
        {
          title: 'Rates hold',
          ticker: 'ZQL',
          source: 'Harbour Post',
          published: '2028-03-07T09:00:00Z',
          excerpt: 'Steady.',
        },
        { title: 'No ticker', source: 'Harbour Post' },
        { ticker: 'MISSING' },
      ],
      empty: [{ excerpt: 'no title' }],
    },
  };
  assert.equal(
    news(digest, day),
    [
      '## Macro News',
      '- [ZQL] Rates hold (Harbour Post, 2028-03-07T09:00:00Z) — Steady.',
      '- No ticker (Harbour Post)',
    ].join('\n'),
  );
});

test('news rejects another day and an empty digest', () => {
  assert.throws(() => news({ date: '2028-03-06', sections: { macro_news: [{ title: 'x' }] } }, { day: '2028-03-07' }));
  assert.throws(() => news({ date: '2028-03-07', sections: { macro_news: [] } }, { day: '2028-03-07' }));
});

test('message has the date, edition, news, instruction and opener blocks', () => {
  const day = {
    day: '2028-03-07',
    kind: 'weekday' as const,
    opener: 'Welcome to Morning Signal.',
  };
  assert.equal(
    message(day, '## Macro News\n- Title'),
    [
      'Today is Tuesday, March 7, 2028. This is the MORNING edition of Morning Signal.',
      '## Macro News\n- Title',
      "Write today's episode as the system prompt says, from the news above only. Nobody can search or call a tool. Leave out what has no news above, and don't say that it is missing.",
      'Begin with exactly this line and nothing before it: Welcome to Morning Signal.',
    ].join('\n\n'),
  );
});

test('a short first answer and a good second one give the second', async () => {
  const day = {
    day: '2028-03-07',
    kind: 'weekday' as const,
    opener: 'Welcome to Morning Signal.',
  };
  let calls = 0;
  const good = `Welcome to Morning Signal. ${FILLER}`;
  const script = await writeScript(
    async () => {
      calls += 1;
      return calls === 1 ? 'Too short.' : good;
    },
    'system',
    day,
    'news',
  );
  assert.equal(script, good);
  assert.equal(calls, 2);
});

test('two bad answers fail with the check and word count, never the text', async () => {
  const day = {
    day: '2028-03-07',
    kind: 'weekday' as const,
    opener: 'Welcome to Morning Signal.',
  };
  let calls = 0;
  await assert.rejects(
    writeScript(
      async () => {
        calls += 1;
        return 'SECRET TEXT HERE';
      },
      'system',
      day,
      'news',
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /word count/);
      assert.match(error.message, /3 words/);
      assert.doesNotMatch(error.message, /SECRET TEXT HERE/);
      return true;
    },
  );
  assert.equal(calls, 2);
});
