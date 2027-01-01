import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** Its text is this file's own: never the text, the token or the voice service's answer. */
export class VoiceError extends Error {}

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
const maxAttempts = 5;
// RFC 6750 bearer credential syntax; reject invalid headers before starting retries.
const bearerToken = /^[A-Za-z0-9._~+/-]+=*$/;

function* sentences(script: string) {
  const spans = script.trim().split(/(?<=[.!?])(\s+)/);
  for (let span = 0; span < spans.length; span += 2) {
    const chars = Array.from(spans[span] ?? '');
    const separator = spans[span + 1] ?? '';
    let start = 0;
    while (chars.length - start > sentenceLimit) {
      let commaCut: number | undefined;
      let wordCut: number | undefined;
      for (let i = start + 1; i <= start + sentenceLimit; i++) {
        if (!/\s/.test(chars[i] ?? '') || /\s/.test(chars[i - 1] ?? '')) continue;
        if (chars[i - 1] === ',') commaCut = i;
        // A period is one extra character unless it replaces a comma.
        if (i - start < sentenceLimit) wordCut = i;
      }
      const cut = commaCut ?? wordCut;
      if (cut === undefined) throw new VoiceError('speak: sentence cannot fit at a whitespace boundary');
      yield { sentence: `${chars.slice(start, commaCut === undefined ? cut : cut - 1).join('')}.`, separator: ' ' };
      start = cut;
      while (/\s/.test(chars[start] ?? '')) start++;
    }
    if (start < chars.length) yield { sentence: chars.slice(start).join(''), separator };
  }
}

function* parts(script: string) {
  let part = '';
  let bytes = 0;
  let gap = '';
  for (const { sentence, separator } of sentences(script)) {
    const size = Buffer.byteLength(sentence);
    const nextSize = bytes + Buffer.byteLength(gap) + size;
    if (nextSize > partLimit) {
      yield part;
      part = sentence;
      bytes = size;
    } else {
      part += gap + sentence;
      bytes = nextSize;
    }
    gap = separator;
  }
  if (part) yield part;
}

function decode(content: string, status: number): Buffer {
  let answer: unknown;
  try {
    answer = JSON.parse(content);
  } catch {
    throw new VoiceError(`speak: invalid JSON (HTTP ${status})`);
  }
  const audio = answer && typeof answer === 'object' && 'audioContent' in answer && answer.audioContent;
  if (typeof audio === 'string' && audio) {
    // Buffer's base64 decoder otherwise accepts truncated input and ignores invalid characters.
    const bytes = Buffer.from(audio, 'base64');
    if (bytes.toString('base64') === audio) return bytes;
  }
  throw new VoiceError(`speak: invalid audio (HTTP ${status})`);
}

async function synthesize(text: string, options: VoiceOptions): Promise<Buffer> {
  const { languageCode, name, fetch: request = fetch, wait = sleep } = options;
  const body = JSON.stringify({
    input: { text },
    voice: { languageCode, name },
    audioConfig: { audioEncoding: 'MP3' },
  });
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) {
      try {
        await wait(1000 * 2 ** (attempt - 1));
      } catch {
        throw new VoiceError('speak: retry wait failed');
      }
    }
    let token: string;
    try {
      token = await options.token();
    } catch {
      throw new VoiceError('speak: authentication failed');
    }
    if (typeof token !== 'string' || !bearerToken.test(token)) throw new VoiceError('speak: invalid token');

    let status: number;
    let content = '';
    try {
      const response = await request('https://texttospeech.googleapis.com/v1/text:synthesize', {
        method: 'POST',
        redirect: 'manual',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(60_000),
      });
      status = response.status;
      // Fetch's timeout also covers reading the response body.
      if (status === 200) content = await response.text();
      else void response.body?.cancel().catch(() => {});
    } catch {
      if (attempt < maxAttempts) continue;
      throw new VoiceError('speak: connection failed');
    }
    if (status === 200) return decode(content, status);
    if (attempt === maxAttempts || (status !== 429 && (status < 500 || status >= 600))) {
      throw new VoiceError(`speak: HTTP ${status}`);
    }
  }
}

function fileError(error: NodeJS.ErrnoException): never {
  throw new VoiceError(`speak: audio file operation failed (${error.code ?? 'Error'})`);
}

function startFfmpeg(program: string, args: string[]) {
  return spawn(program, args, { stdio: ['ignore', 'ignore', 'pipe'] });
}

async function adjustSpeed(input: string, output: string, { start = startFfmpeg, speed }: VoiceOptions) {
  const args = ['-y', '-i', input, '-filter:a', `atempo=${speed}`, '-vn', output];
  const startError = new VoiceError('speak: could not start ffmpeg');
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
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else {
        const lines = tail.replaceAll(input, 'in.mp3').replaceAll(output, 'out.mp3').trimEnd().split('\n').slice(-5);
        reject(new VoiceError(`speak: ffmpeg failed (${code ?? signal})\n${lines.join('\n')}`));
      }
    });
  });
  const result = await stat(output).catch(fileError);
  if (!result.isFile() || !result.size) throw new VoiceError('speak: invalid ffmpeg output');
}

/** Writes the sound to the file. Returns in how many parts the voice service read the script. */
export async function speak(script: string, file: string, options: VoiceOptions): Promise<number> {
  if (!Number.isFinite(options.speed) || options.speed <= 0) throw new VoiceError('speak: invalid speed');
  if (!options.languageCode?.trim() || !options.name?.trim()) throw new VoiceError('speak: missing voice settings');
  const texts = [...parts(script)];
  if (!texts.length) throw new VoiceError('speak: empty script');
  const audio = [];
  for (const text of texts) audio.push(await synthesize(text, options));

  const dir = await mkdtemp(resolve(dirname(file), '.voice-')).catch(fileError);
  try {
    const input = join(dir, 'in.mp3');
    const output = join(dir, 'out.mp3');
    await writeFile(input, audio).catch(fileError);
    if (options.speed !== 1) await adjustSpeed(input, output, options);
    await rename(options.speed === 1 ? input : output, file).catch(fileError);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(fileError);
  }
  return texts.length;
}
