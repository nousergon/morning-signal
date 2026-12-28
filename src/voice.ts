/** Reads the script aloud with Google's voice, at the speed the settings ask for. */
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const TTS_URL = 'https://texttospeech.googleapis.com/v1/text:synthesize';
const MAX_ATTEMPTS = 5;
const TRY_TIMEOUT_MS = 60_000;
const MAX_PART_BYTES = 4500;
const MAX_SENTENCE_CHARS = 400;

export interface FetchResponse {
  ok?: boolean;
  status?: number;
  json(): unknown;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<FetchResponse>;
export type WaitLike = (ms: number) => unknown;
export type ProcessStart = (program: string, args: string[]) => unknown;

export interface SpeakOptions {
  voice?: unknown;
  name?: unknown;
  voiceName?: unknown;
  googleVoice?: unknown;
  language?: unknown;
  languageCode?: unknown;
  googleLanguage?: unknown;
  speed?: unknown;
  token?: unknown;
  getToken?: unknown;
  accessToken?: unknown;
  fetch?: FetchLike;
  wait?: WaitLike;
  sleep?: WaitLike;
  delay?: WaitLike;
  spawn?: ProcessStart;
  start?: ProcessStart;
  startFfmpeg?: ProcessStart;
  run?: ProcessStart;
  exec?: ProcessStart;
  execFile?: ProcessStart;
  env?: unknown;
  ffmpeg?: unknown;
  tts?: unknown;
  settings?: unknown;
  config?: unknown;
  [key: string]: unknown;
}

export type VoiceOptions = SpeakOptions;
export type Options = SpeakOptions;

type Evented = {
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return false;
  return typeof (value as { then?: unknown }).then === 'function';
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function charLength(value: string): number {
  return Array.from(value).length;
}

function optionValue(options: SpeakOptions, keys: string[]): unknown {
  const queue: Record<string, unknown>[] = [options];
  const seen = new Set<unknown>();
  while (queue.length > 0) {
    const source = queue.shift();
    if (!source || seen.has(source)) continue;
    seen.add(source);
    for (const key of keys) {
      if (key in source && source[key] !== undefined) return source[key];
    }
    for (const nestedKey of ['settings', 'config', 'tts']) {
      const nested = source[nestedKey];
      if (isRecord(nested) && !seen.has(nested)) queue.push(nested);
    }
  }
  return undefined;
}

function splitOversizedSentence(sentence: string, maxChars = MAX_SENTENCE_CHARS): string[] {
  if (charLength(sentence) <= maxChars) return [sentence];

  const budget = Math.max(1, maxChars - 1);
  const parts = sentence.replace(/[.!?]+$/, '').split(/(?<=[,;:])\s+|[—–]|\s+-\s+/);
  const fragments: string[] = [];
  let current = '';

  const flush = () => {
    if (current) {
      fragments.push(current);
      current = '';
    }
  };

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    if (charLength(part) > budget) {
      flush();
      let wordCurrent = '';
      for (const word of part.split(/\s+/)) {
        if (!word) continue;
        const wordLength = charLength(word);
        if (wordLength > budget) {
          if (wordCurrent) {
            fragments.push(wordCurrent);
            wordCurrent = '';
          }
          const chars = Array.from(word);
          for (let i = 0; i < chars.length; i += budget) {
            fragments.push(chars.slice(i, i + budget).join(''));
          }
          continue;
        }
        if (wordCurrent && charLength(wordCurrent) + 1 + wordLength > budget) {
          fragments.push(wordCurrent);
          wordCurrent = word;
        } else {
          wordCurrent = wordCurrent ? `${wordCurrent} ${word}` : word;
        }
      }
      if (wordCurrent) fragments.push(wordCurrent);
    } else if (current && charLength(current) + 1 + charLength(part) > budget) {
      flush();
      current = part;
    } else {
      current = current ? `${current} ${part}` : part;
    }
  }
  flush();

  const out: string[] = [];
  for (const fragment of fragments) {
    const trimmed = fragment.replace(/[ ,;:—–-]+$/u, '');
    const piece = trimmed || fragment;
    out.push(piece.endsWith('.') ? piece : `${piece}.`);
  }
  return out;
}

export function chunkScript(script: string): string[] {
  const sentences: string[] = [];
  for (const rawSentence of script.split(/(?<=[.!?])\s+/)) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    for (const piece of splitOversizedSentence(sentence, MAX_SENTENCE_CHARS)) {
      const trimmed = piece.trim();
      if (trimmed) sentences.push(trimmed);
    }
  }

  const parts: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const sentence of sentences) {
    const sentenceBytes = Buffer.byteLength(sentence, 'utf8');
    if (!current) {
      current = sentence;
      currentBytes = sentenceBytes;
    } else if (currentBytes + 1 + sentenceBytes > MAX_PART_BYTES) {
      parts.push(current);
      current = sentence;
      currentBytes = sentenceBytes;
    } else {
      current = `${current} ${sentence}`;
      currentBytes += 1 + sentenceBytes;
    }
  }
  if (current) parts.push(current);
  return parts;
}

export const chunkText = chunkScript;
export const splitScript = chunkScript;

function resolveFetch(options: SpeakOptions): FetchLike {
  const value = optionValue(options, ['fetch']);
  if (typeof value === 'function') return value as FetchLike;
  if (typeof globalThis.fetch !== 'function') throw new Error('fetch is not available');
  return globalThis.fetch.bind(globalThis) as unknown as FetchLike;
}

function resolveWait(options: SpeakOptions): WaitLike {
  const value = optionValue(options, ['wait', 'sleep', 'delay', 'pause']);
  if (typeof value === 'function') return value as WaitLike;
  return (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveToken(options: SpeakOptions): Promise<string> {
  const value = optionValue(options, ['token', 'getToken', 'accessToken', 'authToken', 'signIn', 'authorize', 'auth']);
  let resolved: unknown = value;
  if (typeof value === 'function') {
    resolved = await (value as () => unknown)();
  } else if (isRecord(value)) {
    const getter = value.getAccessToken ?? value.getToken ?? value.token;
    if (typeof getter === 'function') resolved = await getter.call(value);
  }
  if (isRecord(resolved) && typeof resolved.token === 'string') resolved = resolved.token;
  if (typeof resolved !== 'string' || resolved.length === 0) {
    throw new Error('speak requires a token function');
  }
  return resolved;
}

function resolveVoice(options: SpeakOptions): { name: string; languageCode: string } {
  const voiceValue = optionValue(options, ['voice']);
  let name = asString(optionValue(options, ['voiceName', 'googleVoice', 'google_voice', 'name']));
  let languageCode = asString(optionValue(options, ['languageCode', 'language', 'googleLanguage', 'google_language']));
  if (isRecord(voiceValue)) {
    name = asString(voiceValue.name) ?? asString(voiceValue.voiceName) ?? name;
    languageCode = asString(voiceValue.languageCode) ?? asString(voiceValue.language) ?? languageCode;
  } else if (typeof voiceValue === 'string') {
    name = voiceValue;
  }
  return { name: name ?? 'en-US-Chirp3-HD-Leda', languageCode: languageCode ?? 'en-US' };
}

function resolveSpeed(options: SpeakOptions): number {
  const value = optionValue(options, ['speed']);
  if (value === undefined || value === null || value === '') return 1;
  const speed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(speed)) throw new Error('speed must be a number');
  return speed;
}

function resolveStart(options: SpeakOptions): ProcessStart {
  for (const key of ['spawn', 'startFfmpeg', 'start', 'run', 'exec', 'execFile', 'ffmpeg']) {
    const value = options[key];
    if (typeof value === 'function') return value as ProcessStart;
  }
  return nodeSpawn as unknown as ProcessStart;
}

function resolveProgram(options: SpeakOptions): string {
  const env = options.env;
  const envFfmpeg = isRecord(env) ? asString(env.FFMPEG) : asString(process.env.FFMPEG);
  return envFfmpeg || asString(options.ffmpeg) || 'ffmpeg';
}

function statusError(status: number): Error & { status: number } {
  const error = new Error(`Google TTS failed with status ${status}`) as Error & { status: number };
  error.status = status;
  return error;
}

function responseError(status: number, message: string): Error & { status: number } {
  const error = new Error(`${message} (status ${status})`) as Error & { status: number };
  error.status = status;
  return error;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function retryDelay(attempt: number): number {
  return 2000 * 2 ** attempt;
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeAudio(value: string): Buffer | undefined {
  const trimmed = value.trim();
  if (trimmed.length % 4 !== 0 || !BASE64_PATTERN.test(trimmed)) return undefined;
  const audio = Buffer.from(trimmed, 'base64');
  return audio.length > 0 ? audio : undefined;
}

type AttemptResult =
  | { ok: true; audio: Buffer }
  | { ok: false; retry: true }
  | { ok: false; retry: false; error: Error };

async function attemptPart(body: string, token: string, fetchImpl: FetchLike): Promise<AttemptResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Google TTS request timed out'));
    }, TRY_TIMEOUT_MS);
  });

  try {
    let response: FetchResponse;
    try {
      response = await Promise.race([
        Promise.resolve().then(() =>
          fetchImpl(TTS_URL, {
            method: 'POST',
            redirect: 'manual',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body,
            signal: controller.signal,
          }),
        ),
        timeout,
      ]);
    } catch {
      return { ok: false, retry: true };
    }

    const status = typeof response.status === 'number' ? response.status : response.ok === false ? 500 : 200;
    const ok = typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
    if (!ok) {
      if (isRetryableStatus(status)) return { ok: false, retry: true };
      return { ok: false, retry: false, error: statusError(status) };
    }

    let data: unknown;
    try {
      data = await Promise.race([Promise.resolve().then(() => response.json()), timeout]);
    } catch (err) {
      if (err instanceof SyntaxError) {
        return { ok: false, retry: false, error: responseError(status, 'Google TTS returned malformed JSON') };
      }
      return { ok: false, retry: true };
    }
    if (!isRecord(data) || typeof data.audioContent !== 'string') {
      return { ok: false, retry: false, error: responseError(status, 'Google TTS returned no audio') };
    }
    const audio = decodeAudio(data.audioContent);
    if (!audio) {
      return { ok: false, retry: false, error: responseError(status, 'Google TTS returned invalid audio') };
    }
    return { ok: true, audio };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function synthesizePart(
  text: string,
  voice: { name: string; languageCode: string },
  token: string,
  fetchImpl: FetchLike,
  wait: WaitLike,
): Promise<Buffer> {
  const body = JSON.stringify({
    input: { text },
    voice: { languageCode: voice.languageCode, name: voice.name },
    audioConfig: { audioEncoding: 'MP3' },
  });

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const result = await attemptPart(body, token, fetchImpl);
    if (result.ok) return result.audio;
    if (!result.retry) throw result.error;
    if (attempt === MAX_ATTEMPTS - 1) throw new Error('Google TTS request failed');
    await wait(retryDelay(attempt));
  }
  throw new Error('Google TTS request failed');
}

function chunkTextValue(chunk: unknown): string {
  if (typeof chunk === 'string') return chunk;
  if (Buffer.isBuffer(chunk)) return chunk.toString('utf8');
  if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString('utf8');
  return String(chunk);
}

function extractStderr(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  if (!isRecord(value)) return '';
  const stderr = value.stderr;
  if (typeof stderr === 'string') return stderr;
  if (Buffer.isBuffer(stderr)) return stderr.toString('utf8');
  if (stderr instanceof Uint8Array) return Buffer.from(stderr).toString('utf8');
  return '';
}

function extractCode(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of ['code', 'status', 'exitCode', 'statusCode']) {
    const candidate = value[key];
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
  }
  return undefined;
}

function errorText(value: unknown): string {
  if (value instanceof Error) return value.message;
  return typeof value === 'string' ? value : '';
}

function ffmpegFailure(code: number, stderr: string): Error {
  const lines = stderr
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  const tail = lines.slice(-8).join('\n');
  return new Error(tail ? `ffmpeg failed (exit ${code}):\n${tail}` : `ffmpeg failed (exit ${code})`);
}

async function runFfmpeg(start: ProcessStart, program: string, args: string[]): Promise<void> {
  let result: unknown;
  try {
    result = start(program, args);
  } catch (err) {
    throw ffmpegFailure(extractCode(err) ?? 1, extractStderr(err) || errorText(err));
  }

  if (isPromiseLike(result)) {
    let value: unknown;
    try {
      value = await result;
    } catch (err) {
      throw ffmpegFailure(extractCode(err) ?? 1, extractStderr(err) || errorText(err));
    }
    const code = extractCode(value) ?? 0;
    const stderr = extractStderr(value);
    if (code !== 0) throw ffmpegFailure(code, stderr);
    return;
  }

  if (!isRecord(result) || typeof result.on !== 'function') {
    const code = extractCode(result) ?? 0;
    const stderr = extractStderr(result);
    if (code !== 0) throw ffmpegFailure(code, stderr);
    return;
  }

  const child = result;
  let stderr = extractStderr(child);
  const stderrStream = child.stderr;
  if (isRecord(stderrStream) && typeof stderrStream.on === 'function') {
    (stderrStream as unknown as Evented).on?.('data', (chunk: unknown) => {
      stderr += chunkTextValue(chunk);
    });
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (code: number, failure?: unknown) => {
      if (settled) return;
      settled = true;
      if (failure !== undefined) {
        reject(
          ffmpegFailure(
            extractCode(failure) ?? code,
            extractStderr(failure) || stderr || errorText(failure),
          ),
        );
      } else if (code !== 0) {
        reject(ffmpegFailure(code, stderr));
      } else {
        resolve();
      }
    };
    const onClose = (code?: unknown, signal?: unknown) => {
      if (typeof code === 'number') finish(code);
      else finish(1, new Error(`ffmpeg ended by ${String(signal ?? 'signal')}`));
    };
    const onError = (err: unknown) => {
      finish(extractCode(err) ?? 1, err);
    };
    const emitter = child as unknown as Evented;
    if (typeof emitter.once === 'function') {
      emitter.once('error', onError);
      emitter.once('close', onClose);
    } else {
      emitter.on?.('error', onError);
      emitter.on?.('close', onClose);
    }
  });
}

function tempPath(file: string, label: string): string {
  return join(dirname(file), `.${basename(file)}.${randomUUID()}.${label}`);
}

export async function speak(script: string, file: string, options: SpeakOptions = {}): Promise<void> {
  const parts = chunkScript(script);
  if (parts.length === 0) throw new Error('Cannot speak an empty script');

  const token = await resolveToken(options);
  const fetchImpl = resolveFetch(options);
  const wait = resolveWait(options);
  const voice = resolveVoice(options);
  const speed = resolveSpeed(options);
  const start = resolveStart(options);
  const program = resolveProgram(options);

  const audioParts: Buffer[] = [];
  for (const part of parts) {
    audioParts.push(await synthesizePart(part, voice, token, fetchImpl, wait));
  }
  const audio = Buffer.concat(audioParts);

  if (speed === 1) {
    const temp = tempPath(file, 'tmp');
    try {
      await writeFile(temp, audio, { flag: 'wx' });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
    return;
  }

  const input = tempPath(file, 'in.mp3');
  const output = tempPath(file, 'out.mp3');
  try {
    await writeFile(input, audio, { flag: 'wx' });
    await runFfmpeg(start, program, ['-y', '-i', input, '-filter:a', `atempo=${speed}`, '-vn', output]);
    await rename(output, file);
  } finally {
    await rm(input, { force: true });
    await rm(output, { force: true });
  }
}

export default speak;
