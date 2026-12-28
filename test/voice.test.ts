import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { chunkScript, speak } from '../src/voice.ts';

function fakeAudio(text = 'audio'): Response {
  return new Response(JSON.stringify({ audioContent: Buffer.from(text).toString('base64') }), { status: 200 });
}

test('parts stay within byte and sentence limits and keep every word in order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'morning-signal-voice-'));
  try {
    const word60 = 'w'.repeat(60);
    const clause = 'Curly “quoted” clauses — with dashes; and colons: stay in order, ';
    const sentence900 = `“${word60} ${clause.repeat(20)}`.slice(0, 898) + '.”';
    assert.equal(Array.from(sentence900).length, 900);
    assert.equal((sentence900.match(/[.!?]/g) ?? []).length, 1);
    let script = `${sentence900} `;
    while (script.length < 12_000) script += `Another “sentence” — with a dash, and a comma; it stays. `;

    const parts: string[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      assert.equal(url, 'https://texttospeech.googleapis.com/v1/text:synthesize');
      const body = JSON.parse(String(init.body)) as { input: { text: string } };
      parts.push(body.input.text);
      return fakeAudio();
    };

    await speak(script, join(dir, 'episode.mp3'), {
      token: async () => 'token',
      fetch,
      wait: async () => {},
      speed: 1,
    });

    assert.ok(parts.length > 1);
    for (const part of parts) {
      assert.ok(Buffer.byteLength(part, 'utf8') <= 4500);
      for (const sentence of part.split(/(?<=[.!?])\s+/)) {
        assert.ok(Array.from(sentence).length <= 400);
      }
    }
    const words = (text: string) => text.match(/[\p{L}\p{N}]+/gu) ?? [];
    assert.deepEqual(words(parts.join(' ')), words(script));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('long sentences split at unspaced dashes and every fragment ends in a period', () => {
  const first = 'first '.repeat(38).trim();
  const second = 'next '.repeat(44).trim();
  for (const ending of ['!', '?']) {
    const script = `${first}—${second}${ending} Short${ending}`;
    assert.deepEqual(chunkScript(script), [`${first}. ${second}. Short${ending}`]);
  }
});

test('large base64 responses decode without overflowing the stack', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'morning-signal-voice-'));
  try {
    const file = join(dir, 'episode.mp3');
    const audio = 'a'.repeat(3_750_000);
    await speak('Hello.', file, { token: () => 'token', fetch: async () => fakeAudio(audio) });
    assert.equal(await readFile(file, 'utf8'), audio);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a redirect fails with its original status without forwarding the script', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'morning-signal-voice-'));
  try {
    const redirects: RequestInit['redirect'][] = [];
    const fetch = async (_url: string, init: RequestInit) => {
      redirects.push(init.redirect);
      return Response.redirect('https://example.org/', 307);
    };
    await assert.rejects(speak('Hello.', join(dir, 'episode.mp3'), { token: () => 'token', fetch }), /307/);
    assert.deepEqual(redirects, ['manual']);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an empty script leaves an existing episode untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'morning-signal-voice-'));
  try {
    const file = join(dir, 'episode.mp3');
    await writeFile(file, 'previous episode');
    for (const script of ['', '  \n\t']) {
      await assert.rejects(speak(script, file, { token: () => 'token', fetch: async () => fakeAudio() }), /empty/i);
    }
    assert.equal(await readFile(file, 'utf8'), 'previous episode');
    assert.deepEqual(await readdir(dir), ['episode.mp3']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a transient 503 is retried twice, then one file is written', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'morning-signal-voice-'));
  try {
    let calls = 0;
    const waits: number[] = [];
    const fetch = async () => {
      calls++;
      if (calls <= 2) return new Response('busy', { status: 503 });
      return fakeAudio('synthesized');
    };
    const file = join(dir, 'episode.mp3');

    await speak('Hello there.', file, {
      token: async () => 'token',
      fetch,
      wait: async (ms) => {
        waits.push(ms);
      },
      speed: 1,
    });

    assert.equal(calls, 3);
    assert.deepEqual(waits, [2000, 4000]);
    assert.equal(await readFile(file, 'utf8'), 'synthesized');
    assert.deepEqual(await readdir(dir), ['episode.mp3']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a 403 fails once with its status and without the provider text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'morning-signal-voice-'));
  try {
    let calls = 0;
    const fetch = async () => {
      calls++;
      return new Response('private Google detail', { status: 403 });
    };
    const file = join(dir, 'episode.mp3');

    await assert.rejects(
      speak('Hello there.', file, {
        token: async () => 'token',
        fetch,
        wait: async () => {},
        speed: 1,
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /403/);
        assert.doesNotMatch(error.message, /private Google detail/);
        return true;
      },
    );

    assert.equal(calls, 1);
    assert.equal(existsSync(file), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ffmpeg failure reports its last lines and leaves no file behind', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'morning-signal-voice-'));
  try {
    const lines = Array.from({ length: 12 }, (_, index) => `ffmpeg line ${index + 1}`);
    const spawn = () => {
      const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
      child.stderr = new EventEmitter();
      queueMicrotask(() => {
        for (const line of lines) child.stderr.emit('data', Buffer.from(`${line}\n`));
        child.emit('close', 1);
      });
      return child;
    };
    const file = join(dir, 'episode.mp3');

    await assert.rejects(
      speak('Hello there.', file, {
        token: async () => 'token',
        fetch: async () => fakeAudio(),
        wait: async () => {},
        spawn,
        speed: 1.5,
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /ffmpeg line 12/);
        assert.match(error.message, /ffmpeg line 5/);
        assert.doesNotMatch(error.message, /ffmpeg line 4/);
        return true;
      },
    );

    assert.equal(existsSync(file), false);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
