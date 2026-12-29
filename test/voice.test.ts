import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { type TestContext, test } from 'node:test';
import { speak } from '../src/voice.ts';

type Options = Parameters<typeof speak>[2];
const options: Options = {
  languageCode: 'en-US',
  name: 'en-US-Chirp3-HD-Test',
  speed: 1,
  getToken: async () => 'test-token',
  wait: async () => assert.fail('unexpected retry'),
  startFfmpeg: () => assert.fail('unexpected ffmpeg call'),
};

async function destination(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'voice-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'episode.mp3') };
}

function audio(text = 'audio') {
  return Response.json({ audioContent: Buffer.from(text).toString('base64') });
}

test('oversized scripts preserve word order and send UTF-8 parts and sentences within Google limits', async (t) => {
  const { file } = await destination(t);
  const clause = `“${'é'.repeat(60)}” ${'markets moved higher after trading '.repeat(6).trim()}`;
  const report = 'returns rose from 3–5% in 2028–2030 with firmer demand ';
  const lead = `${clause}—${report.repeat(Math.floor((897 - clause.length) / report.length))}`;
  const long = `${lead}${'x'.repeat(899 - lead.length)}!`;
  assert.equal(long.length, 900);
  const ordinary = '“Élan” 😀 returned — and markets agreed. ';
  const prefix = `${long} ${ordinary.repeat(Math.floor((12_000 - long.length - 3) / ordinary.length))}`;
  const script = `${prefix}${'é'.repeat(11_999 - prefix.length)}.`;
  const requests: string[] = [];
  await speak(script, file, {
    ...options,
    fetch: async (url, init) => {
      assert.equal(url, 'https://texttospeech.googleapis.com/v1/text:synthesize');
      assert.equal(init?.method, 'POST');
      assert.equal(init.redirect, 'manual');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-token');
      assert.equal(new Headers(init.headers).get('content-type'), 'application/json');
      const payload = JSON.parse(String(init.body));
      const text: string = payload.input.text;
      assert.deepEqual(payload, {
        input: { text },
        voice: { languageCode: options.languageCode, name: options.name },
        audioConfig: { audioEncoding: 'MP3' },
      });
      assert.ok(Buffer.byteLength(text) <= 4_500);
      for (const sentence of text.split(/(?<=[.!?])\s+/u)) assert.ok([...sentence].length <= 400);
      requests.push(text);
      return audio(String(requests.length));
    },
  });
  const joined = requests.join(' ');
  const words = (text: string) => text.replace(/(?<=\p{L})—(?=\p{L})/gu, ' ').match(/[\p{L}\p{N}%–]+/gu);
  assert.equal(script.length, 12_000);
  assert.ok(requests.length > 1);
  assert.ok(joined.startsWith(`${clause}. returns`), 'split at the unspaced em dash before using a word break');
  assert.ok(joined.includes('. “Élan”'), 'the last fragment ends with a period, not the original exclamation mark');
  assert.ok(!joined.includes('!'));
  assert.deepEqual(words(joined), words(script));
  assert.equal(await readFile(file, 'utf8'), requests.map((_, i) => i + 1).join(''));
});

test('a clause break preserves minus signs and hyphenated words in long sentences', async (t) => {
  const { file } = await destination(t);
  const forecast = 'The overnight forecast calls for snow across the region '.repeat(5).trim();
  const detail = 'temperature -5 degrees with wind-driven snow '.repeat(4).trim();
  await speak(`${forecast} - ${detail}?`, file, {
    ...options,
    fetch: async (_url, init) => {
      assert.equal(JSON.parse(String(init?.body)).input.text, `${forecast}. ${detail}.`);
      return audio();
    },
  });
});

test('punctuation-only run-ons cannot bypass either Google limit', async (t) => {
  const { file } = await destination(t);
  await speak('—'.repeat(1_600), file, {
    ...options,
    fetch: async (_url, init) => {
      const text: string = JSON.parse(String(init?.body)).input.text;
      assert.ok(text);
      assert.ok(Buffer.byteLength(text) <= 4_500);
      for (const sentence of text.split(/(?<=[.!?])\s+/u)) assert.ok([...sentence].length <= 400);
      return audio();
    },
  });
});

test('503 twice, then success publishes exactly one file', async (t) => {
  const { dir, file } = await destination(t);
  const delays: number[] = [];
  let calls = 0;
  await speak('Briefing.', file, {
    ...options,
    fetch: async () => (++calls < 3 ? new Response('private service error', { status: 503 }) : audio()),
    wait: async (ms) => {
      delays.push(ms);
      assert.deepEqual(await readdir(dir), []);
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [2_000, 4_000]);
  assert.deepEqual(await readdir(dir), ['episode.mp3']);
  assert.equal(await readFile(file, 'utf8'), 'audio');
});

test('a stalled successful response body times out and persistent transient failures stop after five attempts', async (t) => {
  const { dir, file } = await destination(t);
  const signals: AbortController[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 60_000);
    const controller = new AbortController();
    signals.push(controller);
    return controller.signal;
  });
  const delays: number[] = [];
  let calls = 0;
  await assert.rejects(
    speak('Briefing.', file, {
      ...options,
      fetch: async (_url, init) => {
        calls++;
        assert.equal(init?.signal, signals.at(-1)?.signal);
        if (calls === 2) return new Response(null, { status: 429 });
        if (calls === 3) throw new TypeError('private connection error');
        return new Response(
          new ReadableStream({
            pull(stream) {
              // Model fetch rejecting the pending body read when its signal aborts.
              init?.signal?.addEventListener('abort', () => stream.error(init.signal?.reason), { once: true });
              const controller = signals.at(-1);
              setImmediate(() => controller?.abort(new DOMException('timed out', 'TimeoutError')));
            },
          }),
        );
      },
      wait: async (ms) => {
        delays.push(ms);
      },
    }),
    /TimeoutError \(HTTP 200\)/,
  );
  assert.equal(calls, 5);
  assert.deepEqual(delays, [2_000, 4_000, 8_000, 16_000]);
  assert.deepEqual(await readdir(dir), []);
});

for (const [name, response, expected] of [
  ['403', () => new Response('private service error', { status: 403 }), 'HTTP 403'],
  ['redirect', () => Response.redirect('https://example.com'), 'HTTP 302'],
  ['malformed JSON', () => new Response('{"private"'), 'SyntaxError.*HTTP 200'],
  ['missing audio', () => Response.json({}), 'invalid audioContent.*HTTP 200'],
  ['empty audio', () => Response.json({ audioContent: '' }), 'invalid audioContent.*HTTP 200'],
  ['invalid base64', () => Response.json({ audioContent: 'YQ===bad' }), 'invalid audioContent.*HTTP 200'],
] as const) {
  test(`${name} fails once without printing the response or replacing the previous MP3`, async (t) => {
    const { dir, file } = await destination(t);
    await writeFile(file, 'previous');
    let calls = 0;
    await assert.rejects(
      speak('Briefing.', file, {
        ...options,
        fetch: async (_url, init) => {
          calls++;
          assert.equal(init?.redirect, 'manual');
          return response();
        },
      }),
      (error: Error) => new RegExp(expected).test(error.message) && !error.message.includes('private'),
    );
    assert.equal(calls, 1);
    assert.deepEqual(await readdir(dir), ['episode.mp3']);
    assert.equal(await readFile(file, 'utf8'), 'previous');
  });
}

test('large valid base64 audio decodes without stack overflow', async (t) => {
  const { file } = await destination(t);
  const mp3 = 'a'.repeat(3_750_000);
  await speak('Briefing.', file, { ...options, fetch: async () => audio(mp3) });
  assert.equal(await readFile(file, 'utf8'), mp3);
});

test('a blank script cannot replace a previous episode with an empty file', async (t) => {
  const { file } = await destination(t);
  await writeFile(file, 'previous');
  await assert.rejects(
    speak(' \n ', file, { ...options, getToken: async () => assert.fail('unexpected auth') }),
    /empty script/,
  );
  assert.equal(await readFile(file, 'utf8'), 'previous');
});

test('missing application-default credentials do not send an unauthenticated request', async (t) => {
  const { dir, file } = await destination(t);
  await assert.rejects(
    speak('Briefing.', file, {
      ...options,
      getToken: async () => null,
      fetch: async () => assert.fail('unexpected request'),
    }),
    /missing Google TTS token/,
  );
  assert.deepEqual(await readdir(dir), []);
});

function fakeFfmpeg() {
  return Object.assign(new EventEmitter(), { stderr: new PassThrough() });
}

test('ffmpeg failure waits for late stderr and removes both partial files', async (t) => {
  const { dir, file } = await destination(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = fakeFfmpeg();
  const ready = Promise.withResolvers<void>();
  let input = '';
  let output = '';
  const running = speak('Briefing.', file, {
    ...options,
    speed: 1.5,
    fetch: async () => audio(),
    startFfmpeg: (program, args) => {
      assert.equal(program, process.env.FFMPEG || 'ffmpeg');
      input = args[2] ?? '';
      output = args[6] ?? '';
      assert.deepEqual(args, ['-y', '-i', input, '-filter:a', 'atempo=1.5', '-vn', output]);
      ready.resolve();
      return child;
    },
  });
  const failed = assert.rejects(running, (error: Error) => {
    assert.match(error.message, /exit 1/);
    assert.match(error.message, /Invalid data found when processing input\nout of memory\nAborted$/);
    assert.ok(!error.message.includes(dir));
    return true;
  });
  await Promise.race([ready.promise, running]);
  assert.equal(await readFile(input, 'utf8'), 'audio');
  await writeFile(output, 'partial');
  child.emit('exit', 1);
  t.mock.timers.tick(11);
  await new Promise<void>((resolve) => setImmediate(resolve));
  child.stderr.write(`${input}: Invalid data found when processing input\n`);
  child.stderr.end('out of memory\nAborted\n');
  child.emit('close', 1);
  await failed;
  assert.deepEqual(await readdir(dir), []);
});

test('overlapping runs never share unfinished audio or remove another run’s files', async (t) => {
  const { dir, file } = await destination(t);
  const jobs = new Map<string, { child: ReturnType<typeof fakeFfmpeg>; input: string; output: string }>();
  const ready = Promise.withResolvers<void>();
  const run = (id: string) =>
    speak('Briefing.', file, {
      ...options,
      speed: 1.5,
      fetch: async () => audio(id),
      startFfmpeg: (_program, args) => {
        const child = fakeFfmpeg();
        jobs.set(id, { child, input: args[2] ?? '', output: args[6] ?? '' });
        if (jobs.size === 2) ready.resolve();
        return child;
      },
    });
  const first = run('first');
  const second = run('second');
  await Promise.race([ready.promise, first, second]);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  for (const [id, done] of [
    ['first', first],
    ['second', second],
  ] as const) {
    const job = jobs.get(id);
    assert.ok(job);
    assert.equal(await readFile(job.input, 'utf8'), id);
    await writeFile(job.output, `${id} processed`);
    job.child.stderr.end();
    job.child.emit('close', 0);
    await done;
    assert.equal(await readFile(file, 'utf8'), `${id} processed`);
  }
  assert.deepEqual(await readdir(dir), ['episode.mp3']);
});
