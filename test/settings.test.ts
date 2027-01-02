import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { settings } from '../src/settings.ts';

const llm = { provider: 'krepis-agent', model: 'sample' };
const config = {
  s3_bucket: 'a',
  s3_region: 'west',
  base_url: 'https://example.invalid',
  podcast: { title: 'Boats', description: 'Shipping news' },
  tts: { google_voice: 'Reader', google_language: 'en', speed: 1 },
  feed_max_episodes: 10,
  news_context: { s3_bucket: 'b', s3_key: 'digest' },
  prompts: { weekday: 'Markets', weekend: 'Stories' },
  llm: JSON.stringify(llm),
};

test('accepts the shared file without passing Python-only keys to the show', () => {
  const shared = {
    ...config,
    s3_prefix: '',
    fallback_llm: null,
    max_tokens: 400,
    web_search_max_uses: 2,
    min_grounding_citations: 1,
    min_script_words: { am: 20 },
    required_search_topics: [{ name: 'Boats', keywords: ['ship'], min_matches: 1, editions: ['am'] }],
    required_search_topics_fatal: false,
    required_search_topics_recover: true,
    skip_dates: [],
    schedule: { enabled: false, s3_bucket: '', s3_key: '' },
    notifications: { enabled: false, telegram_message_thread_id: null },
    tts: { ...config.tts, engine: 'google', polly_voice: '', polly_engine: '', google_max_sentence_chars: 400 },
    news_context: { ...config.news_context, enabled: true, required: true },
  };
  assert.deepEqual(settings(stringify(shared)), { ...config, llm, schedule: shared.schedule });
});

test('refuses a folder or days off, which it would pass over without a word', () => {
  for (const [key, value] of [
    ['s3_prefix', 'boats'],
    ['skip_dates', ['2028-03-07']],
  ] as const) {
    assert.throws(() => settings(stringify({ ...config, [key]: value })), { message: RegExp(`^${key}`) });
  }
});

test('refuses a misspelt key by name without including its value', () => {
  assert.throws(
    () => settings(stringify({ ...config, tts: { google_voice: 'Reader', google_language: 'en', speeed: 'private' } })),
    {
      message: 'tts.speeed',
    },
  );
});

test('refuses two searches of one name, because the second would hide in the first', () => {
  const stars = { name: 'stars', query: 'news of stars' };
  const searches = { weekday: [stars, { ...stars, query: 'more stars' }], weekend: [stars] };
  assert.throws(() => settings(stringify({ ...config, searches })), { message: 'searches.weekday' });
});

test('refuses a mapping, broken JSON, another provider or a blank model', () => {
  for (const value of [
    llm,
    '{private',
    JSON.stringify({ ...llm, provider: 'private' }),
    JSON.stringify({ ...llm, model: ' ' }),
  ]) {
    assert.throws(() => settings(stringify({ ...config, llm: value })), /^Error: llm(\.provider|\.model)?$/);
  }
});

function fails(args: string[], env: NodeJS.ProcessEnv, step: string) {
  const result = spawnSync(process.execPath, ['src/main.ts', ...args], { env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, `${JSON.stringify({ step, outcome: 'error' })}\n`);
}

test('does not echo an unknown option or let --version hide it', () => {
  fails(['--private'], {}, 'options');
  fails(['--version', '--private'], {}, 'options');
});

test('reports missing files, broken YAML, invalid UTF-8, blank prompts and missing ffmpeg without printing input', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'private.yaml');
  const env = { MORNING_SIGNAL_CONFIG: file, FFMPEG: join(dir, 'private') };
  const args = ['--dry-run'];
  fails(args, {}, 'MORNING_SIGNAL_CONFIG');
  fails(args, env, 'MORNING_SIGNAL_CONFIG');
  writeFileSync(file, 'private: [');
  fails(args, env, 'MORNING_SIGNAL_CONFIG');
  const damaged = Buffer.from(stringify(config));
  damaged[damaged.indexOf(config.prompts.weekday)] = 0xff;
  writeFileSync(file, damaged);
  fails(args, env, 'MORNING_SIGNAL_CONFIG');
  writeFileSync(file, stringify({ ...config, prompts: { weekday: 'private', weekend: '  ' } }));
  fails(args, env, 'prompts.weekend');
  writeFileSync(file, stringify(config));
  fails(args, env, 'ffmpeg');
});
