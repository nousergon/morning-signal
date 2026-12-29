import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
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
  name: 'test',
  speed: 1,
  token: async () => 'private',
  wait: async () => assert.fail('unexpected retry'),
  start: () => assert.fail('unexpected ffmpeg'),
};

function audio(text: string) {
  return Response.json({ audioContent: Buffer.from(text).toString('base64') });
}

test('keeps all words in order within Google sentence and UTF-8 request limits', async (t) => {
  const { file } = await episode(t);
  const long = `${'trade '.repeat(139)}${'a'.repeat(60)} rose!`;
  assert.equal(long.length, 900);
  const line = '“Up” — then “down” again? ';
  const script = `${long} ${line.repeat(500)}`.slice(0, 12000);
  const texts: string[] = [];
  await speak(script, file, {
    ...options,
    fetch: async (url, init) => {
      assert.equal(url, 'https://texttospeech.googleapis.com/v1/text:synthesize');
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer private');
      const body = JSON.parse(String(init.body));
      const text = body.input.text;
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
  assert.deepEqual(texts.join(' ').match(/\w+/g), script.match(/\w+/g));
  assert.match(texts[0] ?? '', /rose\. “Up”/);
  assert.equal(await readFile(file, 'utf8'), texts.map((_, i) => i + 1).join(''));
});

test('breaks at an unspaced dash before words and preserves numeric ranges', async (t) => {
  const { file } = await episode(t);
  const clause = `2028–2030 saw 3–5% ${'growth '.repeat(30).trim()}`;
  await speak(`${clause}—${clause}?`, file, {
    ...options,
    fetch: async (_, init) => audio(JSON.parse(String(init?.body)).input.text),
  });
  assert.equal(await readFile(file, 'utf8'), `${clause}. ${clause}.`);
});

test('breaks at a spaced hyphen but keeps the minus sign on a negative number', async (t) => {
  const { file } = await episode(t);
  const first = 'The outlook was cold';
  const second = `the temperature held at -5 degrees on snow- and ice-covered roads with ${'light snow and '.repeat(21)}some wind`;
  await speak(`${first} - ${second}!`, file, {
    ...options,
    fetch: async (_, init) => audio(JSON.parse(String(init?.body)).input.text),
  });
  assert.equal(await readFile(file, 'utf8'), `${first}. ${second}.`);
});

test('never sends an oversized punctuation run or unbroken word', async (t) => {
  const { file } = await episode(t);
  await speak(`${'—'.repeat(1600)}. ${'z'.repeat(900)}`, file, {
    ...options,
    fetch: async (_, init) => {
      const text = JSON.parse(String(init?.body)).input.text;
      assert.ok(Buffer.byteLength(text) <= 4500);
      for (const sentence of text.split(/(?<=\.) /)) assert.ok(sentence.length <= 400);
      return audio(text);
    },
  });
  assert.equal((await readFile(file, 'utf8')).replace(/[^z]/g, '').length, 900);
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
  const { file } = await episode(t);
  const waits: number[] = [];
  const signals: AbortSignal[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 60000);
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
    /connection failed/,
  );
  assert.equal(calls, 5);
  assert.equal(signals.length, calls);
  assert.deepEqual(waits, [2000, 4000, 8000, 16000]);
});

test('redirects, forbidden requests and complete invalid answers fail once without replacing good audio', async (t) => {
  const { file } = await episode(t);
  await writeFile(file, 'previous');
  for (const response of [
    new Response('private', { status: 403 }),
    Response.redirect('https://example.invalid', 307),
    new Response('private'),
    Response.json({}),
    Response.json({ audioContent: '' }),
    Response.json({ audioContent: 'YWJj%' }),
  ]) {
    let calls = 0;
    await assert.rejects(
      speak('News.', file, {
        ...options,
        fetch: async (_, init) => {
          calls++;
          assert.equal(init?.redirect, 'manual');
          return response;
        },
      }),
      (error: Error) => {
        assert.match(error.message, new RegExp(`HTTP ${response.status}`));
        assert.doesNotMatch(error.message, /private/);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
  await assert.rejects(speak('   ', file, { ...options, fetch: async () => audio('bad') }), /empty script/);
  assert.equal(await readFile(file, 'utf8'), 'previous');
});

test('decodes large audio without overflowing the stack', async (t) => {
  const { file } = await episode(t);
  const sound = 'abc'.repeat(1250000);
  await speak('News.', file, { ...options, fetch: async () => audio(sound) });
  assert.equal(await readFile(file, 'utf8'), sound);
});

test('ffmpeg failure includes diagnostics drained after exit and removes partial output', async (t) => {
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
        setImmediate(async () => {
          assert.equal(await readFile(input, 'utf8'), 'sound');
          await writeFile(output, 'partial');
          child.emit('exit', 1, null);
          stderr.end('bad filter\nconversion failed\n');
          child.emit('close', 1, null);
        });
        return child;
      },
    }),
    /bad filter\nconversion failed/,
  );
  assert.deepEqual(await readdir(dir), []);
});

test('overlapping speed changes publish only completed outputs and keep independent inputs', async (t) => {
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
  await bothStarted.promise;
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

test('authentication and file failures do not expose secrets or private paths', async (t) => {
  const { file } = await episode(t);
  const settings = { ...options, fetch: async () => audio('sound') };
  await assert.rejects(
    speak('News.', file, {
      ...settings,
      token: async () => {
        throw new Error('private');
      },
    }),
    { message: 'speak: authentication failed' },
  );
  await assert.rejects(speak('News.', join(file, 'private', 'episode.mp3'), settings), {
    message: 'speak: audio file operation failed (ENOENT)',
  });
});
