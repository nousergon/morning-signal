import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { type TestContext, test } from 'node:test';
import { speak } from '../src/voice.ts';

async function episode(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'voice-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'episode.mp3') };
}

const options = {
  languageCode: 'en-US',
  name: 'test-voice',
  speed: 1,
  token: async () => 'private-token',
  wait: async () => assert.fail('unexpected retry'),
  start: () => assert.fail('unexpected ffmpeg'),
};

function audio(text: string) {
  return Response.json({ audioContent: Buffer.from(text).toString('base64') });
}

function requestBody(init: RequestInit | undefined) {
  return JSON.parse(String(init?.body));
}

const echo: typeof fetch = async (_, init) => audio(requestBody(init).input.text);

test('keeps words and punctuation in order within Google sentence and UTF-8 request limits', async (t) => {
  const { file } = await episode(t);
  const lead = 'At -5 degrees the ranges were $3–$5 and 3%–5% on 5,000 trades — ';
  const ending = ` ${'a'.repeat(60)} rose!`;
  const long = `${lead}${'trade '.repeat(150).slice(0, 900 - lead.length - ending.length)}${ending}`;
  assert.equal(long.length, 900);
  const line = '“Up” — then “down” again? ';
  const script = `${long} ${line.repeat(500)}`.slice(0, 12000);
  assert.equal(script.length, 12000);
  const texts: string[] = [];
  await speak(script, file, {
    ...options,
    fetch: async (url, init) => {
      assert.equal(url, 'https://texttospeech.googleapis.com/v1/text:synthesize');
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer private-token');
      const body = requestBody(init);
      const text: string = body.input.text;
      assert.deepEqual(body, {
        input: { text },
        voice: { languageCode: options.languageCode, name: options.name },
        audioConfig: { audioEncoding: 'MP3' },
      });
      texts.push(text);
      return audio(String(texts.length));
    },
  });
  for (const text of texts) {
    assert.ok(Buffer.byteLength(text) <= 4500);
    for (const sentence of text.split(/(?<=[.!?])\s+/)) assert.ok(sentence.length <= 400);
  }
  const words = (text: string) =>
    text
      .trim()
      .split(/\s+/)
      .map((word) => word.replace(/\.$/, ''));
  assert.deepEqual(words(texts.join(' ')), words(script));
  assert.match(texts[0] ?? '', /rose! “Up”/);
  assert.equal(await readFile(file, 'utf8'), texts.map((_, i) => i + 1).join(''));
});

test('prefers the last fitting comma at a whitespace boundary and leaves the last piece unchanged', async (t) => {
  const { file } = await episode(t);
  const first = `Earlier, ${'trade '.repeat(64)}prices,`;
  const second = `${'prices rose — then fell '.repeat(5)}again!`;
  assert.equal(first.length, 400);
  await speak(`${first}\t  ${second}\n\nNext?  Yes.`, file, { ...options, fetch: echo });
  assert.equal(await readFile(file, 'utf8'), `${first.slice(0, -1)}. ${second}\n\nNext?  Yes.`);
});

test('rejects an unbreakable sentence before making any paid requests', async (t) => {
  const { file, dir } = await episode(t);
  const fetch = t.mock.fn(echo);
  await assert.rejects(
    speak(`${'News. '.repeat(1000)}${'—'.repeat(401)}`, file, { ...options, fetch }),
    /whitespace boundary/,
  );
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await readdir(dir), []);
});

test('two 503 responses produce one file after three calls', async (t) => {
  const { file, dir } = await episode(t);
  const waits: number[] = [];
  let calls = 0;
  await speak('News.', file, {
    ...options,
    wait: async (ms) => {
      waits.push(ms);
    },
    fetch: async () => (++calls <= 2 ? new Response(null, { status: 503 }) : audio('sound')),
  });
  assert.equal(calls, 3);
  assert.deepEqual(waits, [2000, 4000]);
  assert.deepEqual(await readdir(dir), ['episode.mp3']);
  assert.equal(await readFile(file, 'utf8'), 'sound');
});

test('bounds retries for throttling, disconnects and stalled response bodies', async (t) => {
  const { file, dir } = await episode(t);
  const waits: number[] = [];
  const signals: AbortSignal[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 60_000);
    const controller = new AbortController();
    signals.push(controller.signal);
    setImmediate(() => controller.abort());
    return controller.signal;
  });
  let calls = 0;
  await assert.rejects(
    speak('News.', file, {
      ...options,
      wait: async (ms) => {
        waits.push(ms);
      },
      fetch: async (_, init) => {
        if (++calls === 1) return new Response(null, { status: 429 });
        if (calls === 2) throw new TypeError('private');
        return new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener('abort', () =>
                controller.error(new DOMException('timeout', 'TimeoutError')),
              );
            },
          }),
        );
      },
    }),
    { message: 'speak: connection failed' },
  );
  assert.equal(calls, 5);
  assert.equal(new Set(signals).size, calls);
  assert.deepEqual(waits, [2000, 4000, 8000, 16000]);
  assert.deepEqual(await readdir(dir), []);
});

test('forbidden, redirected and malformed responses fail once without replacing good audio', async (t) => {
  const { file, dir } = await episode(t);
  await writeFile(file, 'previous');
  for (const response of [
    new Response('private', { status: 403 }),
    Response.redirect('https://example.invalid', 307),
    new Response(null, { status: 206 }),
    new Response('private'),
    Response.json({}),
    Response.json({ audioContent: '' }),
    Response.json({ audioContent: 'YWJj%' }),
  ]) {
    const fetch = t.mock.fn<typeof globalThis.fetch>(async () => response);
    await assert.rejects(speak('News.', file, { ...options, fetch }), (error: Error) => {
      assert.match(error.message, new RegExp(`HTTP ${response.status}`));
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(fetch.mock.calls[0]?.arguments[1]?.redirect, 'manual');
  }
  await assert.rejects(speak('   ', file, { ...options, fetch: echo }), /empty script/);
  assert.equal(await readFile(file, 'utf8'), 'previous');
  assert.deepEqual(await readdir(dir), ['episode.mp3']);
});

test('a failed later part never replaces an earlier episode with partial audio', async (t) => {
  const { file, dir } = await episode(t);
  await writeFile(file, 'previous');
  const fetch = t.mock.fn(async () => new Response('private', { status: 403 }));
  fetch.mock.mockImplementationOnce(async () => audio('first part'));
  await assert.rejects(speak('News. '.repeat(1000), file, { ...options, fetch }), { message: 'speak: HTTP 403' });
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(await readFile(file, 'utf8'), 'previous');
  assert.deepEqual(await readdir(dir), ['episode.mp3']);
});

test('ffmpeg failure includes its last diagnostics and removes partial output', async (t) => {
  const { file, dir } = await episode(t);
  await assert.rejects(
    speak('News.', file, {
      ...options,
      speed: 1.5,
      fetch: async () => audio('sound'),
      start(program, args) {
        assert.equal(program, process.env.FFMPEG || 'ffmpeg');
        const input = args[2] ?? '';
        const output = args[6] ?? '';
        assert.deepEqual(args, ['-y', '-i', input, '-filter:a', 'atempo=1.5', '-vn', output]);
        const child = new ChildProcess();
        const stderr = new PassThrough();
        child.stderr = stderr;
        setImmediate(() => {
          assert.equal(readFileSync(input, 'utf8'), 'sound');
          writeFileSync(output, 'partial');
          child.emit('exit', 1, null);
          stderr.end(`${'banner\n'.repeat(10)}${input}: bad filter\nconversion failed\n`);
          child.emit('close', 1, null);
        });
        return child;
      },
    }),
    (error: Error) => {
      assert.match(error.message, /in\.mp3: bad filter\nconversion failed$/);
      assert.ok(!error.message.includes(dir));
      assert.equal(error.message.split('\n').length, 6);
      return true;
    },
  );
  assert.deepEqual(await readdir(dir), []);
});

test('overlapping speed changes keep independent inputs and publish only completed outputs', async (t) => {
  const { file, dir } = await episode(t);
  await writeFile(file, 'previous');
  const bothStarted = Promise.withResolvers<void>();
  const children: { child: ChildProcess; input: string; output: string }[] = [];
  const runs = ['first', 'second'].map((sound) =>
    speak('News.', file, {
      ...options,
      speed: 1.5,
      fetch: async () => audio(sound),
      start(_, args) {
        const child = new ChildProcess();
        children.push({ child, input: args[2] ?? '', output: args[6] ?? '' });
        if (children.length === 2) bothStarted.resolve();
        return child;
      },
    }),
  );
  await Promise.race([bothStarted.promise, Promise.all(runs)]);
  const inputs = [];
  for (const { input, output } of children) {
    const sound = await readFile(input, 'utf8');
    inputs.push(sound);
    await writeFile(output, sound.toUpperCase());
  }
  assert.deepEqual(inputs.sort(), ['first', 'second']);
  assert.equal(await readFile(file, 'utf8'), 'previous');
  for (const { child } of children) child.emit('close', 0, null);
  await Promise.all(runs);
  assert.match(await readFile(file, 'utf8'), /^(FIRST|SECOND)$/);
  assert.deepEqual(await readdir(dir), ['episode.mp3']);
});
