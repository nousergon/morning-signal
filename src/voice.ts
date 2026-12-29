import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

type VoiceOptions = {
  languageCode: string;
  name: string;
  speed: number;
  token: () => string | Promise<string>;
  fetch?: typeof fetch;
  wait?: (milliseconds: number) => Promise<void>;
  start?: (program: string, args: string[]) => ChildProcess;
};

const sentenceLimit = 400;
const partLimit = 4500;
const retries = 4;

function* sentences(script: string) {
  for (const sentence of script.trim().split(/(?<=[.!?])\s+/)) {
    const chars = Array.from(sentence);
    if (!sentence) continue;
    if (chars.length <= sentenceLimit) {
      yield sentence;
      continue;
    }

    // Reserve the last character for a period. Keep numeric ranges and hyphenated words intact.
    let start = 0;
    while (start < chars.length) {
      const limit = Math.min(start + sentenceLimit - 1, chars.length);
      let clause: number | undefined;
      let word: number | undefined;
      if (limit < chars.length) {
        for (let i = start + 1; i <= limit; i++) {
          const char = chars[i] ?? '';
          if (/\s/.test(char)) word = i;
          const before = chars[i - 1] ?? '';
          const after = chars[i + 1] ?? '';
          if (/\d/.test(before) && /\d/.test(after)) continue;
          if (/[,;:—–]/.test(char) || (char === '-' && /\s/.test(before) && /\s/.test(after))) clause = i;
        }
      }
      const end = clause ?? word ?? limit;
      const piece = chars
        .slice(start, end)
        .join('')
        .trim()
        .replace(/[.!?]+$/, '');
      if (piece) yield `${piece}.`;
      start = end === clause ? end + 1 : end;
      while (start < chars.length && /\s/.test(chars[start] ?? '')) start++;
    }
  }
}

function* parts(script: string) {
  let part = '';
  for (const sentence of sentences(script)) {
    const next = part ? `${part} ${sentence}` : sentence;
    if (Buffer.byteLength(next) > partLimit) {
      yield part;
      part = sentence;
    } else {
      part = next;
    }
  }
  if (part) yield part;
}

function decode(body: string, status: number): Buffer {
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch {
    throw new Error(`speak: invalid JSON (HTTP ${status})`);
  }
  const audio = answer && typeof answer === 'object' && 'audioContent' in answer && answer.audioContent;
  if (typeof audio === 'string' && audio.length) {
    // Node's decoder silently skips invalid characters and accepts truncated input.
    const bytes = Buffer.from(audio, 'base64');
    if (bytes.toString('base64') === audio) return bytes;
  }
  throw new Error(`speak: invalid audio (HTTP ${status})`);
}

async function synthesize(text: string, options: VoiceOptions): Promise<Buffer> {
  const { languageCode, name, fetch: request = fetch, wait = sleep } = options;
  const body = JSON.stringify({
    input: { text },
    voice: { languageCode, name },
    audioConfig: { audioEncoding: 'MP3' },
  });
  for (let attempt = 0; ; attempt++) {
    if (attempt) await wait(1000 * 2 ** attempt);
    let token: string;
    try {
      token = await options.token();
    } catch {
      throw new Error('speak: authentication failed');
    }
    if (!token.trim()) throw new Error('speak: missing token');
    let response: Response;
    let content: string;
    try {
      response = await request('https://texttospeech.googleapis.com/v1/text:synthesize', {
        method: 'POST',
        redirect: 'manual',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(60_000),
      });
      // Fetch keeps the signal active through the response body read.
      content = response.ok ? await response.text() : '';
    } catch {
      if (attempt < retries) continue;
      throw new Error('speak: connection failed');
    }
    if (response.ok) return decode(content, response.status);
    await response.body?.cancel().catch(() => {});
    if (attempt === retries || (response.status !== 429 && response.status < 500)) {
      throw new Error(`speak: HTTP ${response.status}`);
    }
  }
}

function fileError(error: NodeJS.ErrnoException): never {
  throw new Error(`speak: audio file operation failed (${error.code ?? 'Error'})`);
}

async function adjustSpeed(input: string, output: string, { start = spawn, speed }: VoiceOptions) {
  const args = ['-y', '-i', input, '-filter:a', `atempo=${speed}`, '-vn', output];
  const startError = new Error('speak: could not start ffmpeg');
  let child: ChildProcess;
  try {
    child = start(process.env.FFMPEG || 'ffmpeg', args);
  } catch {
    throw startError;
  }
  let tail = '';
  child.stderr?.setEncoding('utf8').on('data', (data: string) => {
    tail = (tail + data).slice(-4096);
  });
  await new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(startError));
    child.once('close', (code) => {
      if (code === 0) resolve();
      else {
        tail = tail.replaceAll(input, 'in.mp3').replaceAll(output, 'out.mp3');
        reject(new Error(`speak: ffmpeg failed (${code})\n${tail.trimEnd().split('\n').slice(-5).join('\n')}`));
      }
    });
  });
  if (!(await stat(output).catch(fileError)).size) throw new Error('speak: empty ffmpeg output');
}

export async function speak(script: string, file: string, options: VoiceOptions): Promise<void> {
  if (!Number.isFinite(options.speed) || options.speed <= 0) throw new Error('speak: invalid speed');
  const audio = [];
  for (const text of parts(script)) audio.push(await synthesize(text, options));
  if (!audio.length) throw new Error('speak: empty script');

  const dir = await mkdtemp(join(dirname(file), '.voice-')).catch(fileError);
  try {
    const input = join(dir, 'in.mp3');
    const output = join(dir, 'out.mp3');
    await writeFile(input, audio).catch(fileError);
    if (options.speed !== 1) await adjustSpeed(input, output, options);
    await rename(options.speed === 1 ? input : output, file).catch(fileError);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(fileError);
  }
}
