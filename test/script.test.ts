import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConnectorError } from '../src/ask.ts';
import { episodeDay } from '../src/day.ts';
import { cleanOpening, message, news, writeScript } from '../src/script.ts';
import openings from './answers/opening.json' with { type: 'json' };

const tuesday = episodeDay(new Date('2028-03-07T08:00:00Z'));
const sampleNews = '## Macro News\n- Boats are up.';
const episode = `${tuesday.opener} ${'Boats are up today. '.repeat(123)}Shipping rates also rose.`;

test('does not switch the episode date at midnight UTC', () => {
  assert.deepEqual(episodeDay(new Date('2028-03-07T07:30:00Z')), {
    day: '2028-03-06',
    kind: 'weekday',
    file: '2028-03-06-am',
    opener: 'Welcome to Morning Signal.',
  });
});

test('does not use the weekday opener on a Saturday, Sunday or trading holiday', () => {
  for (const stamp of ['2028-07-01', '2028-07-02', '2028-07-04']) {
    const day = episodeDay(new Date(`${stamp}T12:00:00Z`));
    assert.equal(day.kind, 'weekend');
    assert.equal(day.file, `${stamp}-am`);
    assert.equal(day.opener, 'Welcome to Morning Signal, weekend edition.');
  }
});

test('does not infer trading days for a year absent from the holiday data', () => {
  assert.throws(() => episodeDay(new Date('2025-12-31T12:00:00Z')), /2025/);
});

test('keeps the Seattle civil date and the no-tool instructions in the model request', () => {
  assert.equal(
    message(tuesday, sampleNews),
    'Today is Tuesday, March 7, 2028. This is the MORNING edition of Morning Signal.\n\n' +
      `${sampleNews}\n\n` +
      "Write today's episode as the system prompt says, from the news above only. Nobody can search or call a tool. Leave out what has no news above, and don't say that it is missing.\n\n" +
      `Begin with exactly this line and nothing before it: ${tuesday.opener}`,
  );
  const holiday = episodeDay(new Date('2028-07-04T12:00:00Z'));
  assert.match(message(holiday, sampleNews), /^Today is Tuesday, July 4, 2028\. This is the WEEKEND edition/);
});

test('omits missing item fields and untitled sections without dropping usable news', () => {
  const published = '2028-03-07T09:00:00Z';
  assert.equal(
    news(
      {
        date: tuesday.day,
        sections: {
          macro_news: [
            { ticker: 'ZQL', title: 'Title', source: 'Harbour Post', published, excerpt: 'Excerpt' },
            { ticker: 'ZQL' },
            { title: ' Just a title ' },
            { title: 'Early bulletin', published },
            { title: 'Later bulletin', source: 'Harbour Post' },
          ],
          empty: [],
          ignored: [{ title: ' \t ' }],
          company_news: [{ title: 'Boats are up.' }],
        },
      },
      tuesday,
    ),
    [
      '## Macro News',
      `- [ZQL] Title (Harbour Post, ${published}) — Excerpt`,
      '- Just a title',
      `- Early bulletin (${published})`,
      '- Later bulletin (Harbour Post)',
      '',
      '## Company News',
      '- Boats are up.',
    ].join('\n'),
  );
});

test('does not turn stale, empty, or partly malformed digests into model input', () => {
  const sections = { macro_news: [{ title: 'Boats are up.' }] };
  assert.throws(() => news({ date: '2028-03-06', sections }, tuesday), /another day/);
  assert.throws(() => news({ date: tuesday.day, sections: { macro_news: [{}] } }, tuesday), /no titled items/);
  assert.throws(() => news({ date: tuesday.day, sections: { ...sections, other: {} } }, tuesday), /malformed digest/);
});

test('does not speak the preambles in the opening fixtures or change their episode text', () => {
  for (const { text, opener, script } of openings) assert.equal(cleanOpening(text, opener), script);
});

test('does not remove news in the paragraph that already starts with the opener', () => {
  const text = `${tuesday.opener} Regulators say they need more data before cutting rates.\n\nShipping rates rose.`;
  assert.equal(cleanOpening(text, tuesday.opener), text);
});

test('removes preambles before CRLF and whitespace-only blank lines without removing news', () => {
  for (const separator of ['\r\n\r\n', '\n \t\n']) {
    const body = `The Fed held rates steady.${separator}Shipping rates rose.`;
    assert.equal(
      cleanOpening(`Let me compile the segment.${separator}${body}`, tuesday.opener),
      `${tuesday.opener} ${body}`,
    );
  }
});

test('does not strip the entire answer or cut to an opener beyond the head window', () => {
  const preamble = 'Let me compile the segment.\n\nI will gather the latest.';
  assert.equal(cleanOpening(preamble, tuesday.opener), `${tuesday.opener} ${preamble}`);
  const text = `${'Boats are up. '.repeat(60)}${tuesday.opener}`;
  assert.equal(cleanOpening(text, tuesday.opener), `${tuesday.opener} ${text}`);
});

test('retries a short answer once with the same system and user messages', async () => {
  const ask = test.mock.fn(async () => episode);
  ask.mock.mockImplementationOnce(async () => 'Too short.');
  assert.equal(await writeScript(ask, 'System prompt', tuesday, sampleNews), episode);
  const expected = ['System prompt', message(tuesday, sampleNews)];
  assert.deepEqual(
    ask.mock.calls.map(({ arguments: args }) => args),
    [expected, expected],
  );
});

test('does not call the model without news', async () => {
  const ask = test.mock.fn(() => episode);
  await assert.rejects(writeScript(ask, 'System prompt', tuesday, ' \n'), /no news/);
  assert.equal(ask.mock.callCount(), 0);
});

test('stops after two short answers and reports the last word count, not the answer', async () => {
  const ask = test.mock.fn(() => 'Rejected model text.');
  await assert.rejects(writeScript(ask, 'System prompt', tuesday, sampleNews), {
    message: 'writeScript: minimum 500 words check failed (3 words)',
  });
  assert.equal(ask.mock.callCount(), 2);
});

test('rejects every written-out tool marker, even in a long answer before the opener', async () => {
  for (const marker of ['< ToOl_CaLlS >', '< FUNCTION_CALLS >', '<\tInVoKe  NaMe ="search">']) {
    const ask = test.mock.fn(() => `${marker}\n\n${episode}`);
    const words = `${marker} ${episode}`.split(/\s+/).length;
    await assert.rejects(writeScript(ask, 'System prompt', tuesday, sampleNews), {
      message: `writeScript: written-out tool call check failed (${words} words)`,
    });
    assert.equal(ask.mock.callCount(), 2);
  }
});

test('surfaces an adapter rejection without leaking the upstream error or retrying it', async () => {
  const ask = test.mock.fn(async () => {
    throw new Error('Private upstream response');
  });
  await assert.rejects(writeScript(ask, 'System prompt', tuesday, sampleNews), { message: 'writeScript: ask failed' });
  assert.equal(ask.mock.callCount(), 1);
});

test('preserves the connector failure without asking again', async () => {
  const failure = new ConnectorError('limit reached', '2028-03-07T09:00:00Z');
  const ask = test.mock.fn(async () => {
    throw failure;
  });
  await assert.rejects(writeScript(ask, 'System prompt', tuesday, sampleNews), (error) => error === failure);
  assert.equal(ask.mock.callCount(), 1);
});
