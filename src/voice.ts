import { spawn } from 'node:child_process';
import { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';

const SYNTHESIZE = 'https://texttospeech.googleapis.com/v1/text:synthesize';
const PART_BYTES = 4_500;
const SENTENCE_CHARS = 400;
const ATTEMPT_MS = 60_000;
const RETRY_MS = [2_000, 4_000, 8_000, 16_000];

interface VoiceOptions {
  languageCode: string;
  name: string;
  speed: number;
  getToken: () => Promise<string | null | undefined>;
  fetch?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  startFfmpeg?: (program: string, args: string[]) => FfmpegProcess;
}

interface FfmpegProcess {
  stderr: Readable;
  once(event: 'close', listener: (code: number | null) => void): void;
  once(event: 'error', listener: () => void): void;
}

class VoiceError extends Error {}

function* sentences(script: string): Generator<string> {
  for (const sentence of script.split(/(?<=[.!?])\s+/u)) {
    if (!sentence) continue;
    if ([...sentence].length <= SENTENCE_CHARS) {
      yield sentence;
      continue;
    }

    // Reserve a character for the new period, including on the final fragment.
    const content = [...sentence.replace(/[.!?]+$/u, '')];
    const endMark = SENTENCE_CHARS - 1;
    let start = 0;
    while (content.length - start > endMark) {
      const limit = start + endMark;
      let clause = start;
      let word = start;
      for (let i = start + 1; i <= limit; i++) {
        const char = content[i];
        if (char === undefined) break;
        if (/\s/u.test(char)) word = i;
        // A hyphen within a word and an unspaced numeric range are not clauses.
        const prev = content[i - 1] ?? '';
        const next = content[i + 1] ?? '';
        const betweenDigits = /\p{Nd}/u.test(prev) && /\p{Nd}/u.test(next);
        if ((/[,;:–—]/u.test(char) && !betweenDigits) || (char === '-' && /\s/u.test(prev + next))) {
          clause = i;
        }
      }
      if (clause > start) {
        yield `${content.slice(start, clause).join('').trimEnd()}.`;
        start = clause + 1;
      } else {
        const end = word > start ? word : limit;
        yield `${content.slice(start, end).join('').trimEnd()}.`;
        start = end;
      }
      while (start < content.length && /\s/u.test(content[start] ?? '')) start++;
    }
    if (start < content.length || content.length === 0) yield `${content.slice(start).join('')}.`;
  }
}

function* parts(script: string): Generator<string> {
  let part = '';
  let bytes = 0;
  for (const sentence of sentences(script)) {
    const size = Buffer.byteLength(sentence);
    if (part && bytes + 1 + size > PART_BYTES) {
      yield part;
      part = '';
      bytes = 0;
    }
    if (part) {
      part += ' ';
      bytes++;
    }
    part += sentence;
    bytes += size;
  }
  if (part) yield part;
}

function decode(text: string, status: number): Buffer {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new VoiceError(`voice.ts:decode: SyntaxError in Google TTS response (HTTP ${status})`);
  }
  const audio = payload && typeof payload === 'object' && 'audioContent' in payload ? payload.audioContent : undefined;
  if (typeof audio === 'string' && audio.length > 0) {
    // Buffer's decoder is permissive. Round-trip to check canonical base64 without regex recursion.
    const mp3 = Buffer.from(audio, 'base64');
    if (mp3.length > 0 && mp3.toString('base64') === audio) return mp3;
  }
  throw new VoiceError(`voice.ts:decode: invalid audioContent (HTTP ${status})`);
}

async function synthesize(text: string, headers: Headers, options: VoiceOptions): Promise<Buffer> {
  const { fetch: request = fetch, wait: sleep = wait, languageCode, name } = options;
  const body = JSON.stringify({
    input: { text },
    voice: { languageCode, name },
    audioConfig: { audioEncoding: 'MP3' },
  });
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.timeout(ATTEMPT_MS);
    let response: Response | undefined;
    let json: string | undefined;
    let transportError: string | undefined;
    try {
      response = await request(SYNTHESIZE, { method: 'POST', headers, body, redirect: 'manual', signal });
      if (response.ok) json = await response.text();
    } catch (error) {
      if (!signal.aborted && !(error instanceof TypeError)) throw error;
      transportError = signal.aborted ? 'TimeoutError' : 'TypeError';
    }
    if (json !== undefined && response) return decode(json, response.status);

    const status = response?.status;
    const detail = transportError
      ? `${transportError}${status === undefined ? '' : ` (HTTP ${status})`}`
      : `HTTP ${status}`;
    const failure = new VoiceError(`voice.ts:synthesize: Google TTS ${detail}`);
    if (response && !response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.status !== 429 && (response.status < 500 || response.status >= 600)) throw failure;
    }
    const delay = RETRY_MS[attempt];
    if (delay === undefined) throw failure;
    await sleep(delay);
  }
}

// ffmpeg can echo paths, tags, or other input in stderr. Only expose fixed diagnostics.
const SAFE_FFMPEG_LINES = new Set([
  'Conversion failed!',
  'Invalid data found when processing input',
  'Error initializing filters!',
  'Error opening output files: Invalid argument',
]);

const startFfmpeg: NonNullable<VoiceOptions['startFfmpeg']> = (program, args) =>
  spawn(program, args, { stdio: ['ignore', 'ignore', 'pipe'] });

async function changeSpeed(input: string, output: string, options: VoiceOptions): Promise<void> {
  const start = options.startFfmpeg ?? startFfmpeg;
  const child = start(process.env.FFMPEG || 'ffmpeg', [
    '-y',
    '-i',
    input,
    '-filter:a',
    `atempo=${options.speed}`,
    '-vn',
    output,
  ]);
  let stderr = '';
  let startFailed = false;
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr = (stderr + text).slice(-4096);
  });
  const code = await new Promise<number | null>((resolve) => {
    child.once('error', () => {
      startFailed = true;
    });
    child.once('close', resolve);
  });
  if (startFailed) throw new VoiceError('voice.ts:changeSpeed: ffmpeg could not start (Error)');
  if (code !== 0) {
    const tail = stderr
      .trimEnd()
      .split(/\r?\n/u)
      .filter(Boolean)
      .slice(-5)
      .map((line) => (SAFE_FFMPEG_LINES.has(line) ? line : '[stderr redacted]'))
      .join('\n');
    throw new VoiceError(`voice.ts:changeSpeed: ffmpeg failed (exit ${code})${tail ? `\n${tail}` : ''}`);
  }
}

/** Synthesize an episode, publishing the completed file with a single rename. */
export async function speak(script: string, file: string, options: VoiceOptions): Promise<void> {
  const text = script.trim();
  if (!text) throw new VoiceError('voice.ts:speak: empty script');
  if (!Number.isFinite(options.speed) || options.speed <= 0) throw new VoiceError('voice.ts:speak: invalid speed');
  if (!options.languageCode?.trim() || !options.name?.trim())
    throw new VoiceError('voice.ts:speak: missing Google TTS voice');
  try {
    const token = await options.getToken();
    if (!token?.trim()) throw new VoiceError('voice.ts:speak: missing Google TTS token');
    const headers = new Headers({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
    const audio = [];
    for (const part of parts(text)) audio.push(await synthesize(part, headers, options));

    // A private directory on the destination filesystem isolates overlapping calls.
    const temporary = await mkdtemp(join(dirname(file), '.voice-'));
    try {
      const input = join(temporary, 'input.mp3');
      await writeFile(input, Buffer.concat(audio));
      let output = input;
      if (options.speed !== 1) {
        output = join(temporary, 'output.mp3');
        await changeSpeed(input, output, options);
        if ((await stat(output)).size === 0) throw new VoiceError('voice.ts:speak: empty ffmpeg output');
      }
      await rename(output, file);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  } catch (error) {
    if (error instanceof VoiceError) throw error;
    const type = error instanceof TypeError ? 'TypeError' : 'Error';
    throw new VoiceError(`voice.ts:speak: ${type}`);
  }
}
