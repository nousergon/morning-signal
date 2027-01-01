import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { SSMClient } from '@aws-sdk/client-ssm';
import { alone } from './alone.ts';
import { askModel } from './ask.ts';
import { access, bucket, connect } from './bucket.ts';
import { episodeDay } from './day.ts';
import { googleToken } from './google.ts';
import { run, type Trial } from './run.ts';
import { configVariable, SettingsError, settings } from './settings.ts';
import { speak } from './voice.ts';

function readFile(path = '') {
  return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
}

function dryRun() {
  let step = configVariable;
  try {
    settings(readFile(process.env[configVariable]));

    step = 'ffmpeg';
    const result = spawnSync(process.env.FFMPEG || 'ffmpeg', ['-version'], {
      env: { ...process.env, FFREPORT: undefined },
      stdio: 'ignore',
      timeout: 10000,
    });
    if (result.error || result.status !== 0) return step;

    step = 'market-holidays';
    episodeDay(new Date(Date.now() + 60 * 86400000));
    return undefined;
  } catch (error) {
    return error instanceof SettingsError ? error.message : step;
  }
}

const voiceKey = 'MORNING_SIGNAL_GOOGLE_KEY';

function failed(why: string) {
  console.error(JSON.stringify({ step: 'trial', outcome: 'error', why }));
  return false;
}

async function trial() {
  const role = process.env.MORNING_SIGNAL_RUNNER_ROLE_ARN;
  const key = process.env[voiceKey];
  if (!key) return failed(`no ${voiceKey}`); // Known before a model is asked, so it costs nothing.
  const parts: Trial = {
    bucket: (region, name) => bucket(connect(region, role), name),
    speak: (script, file, { s3_region, tts }) =>
      speak(script, file, {
        languageCode: tts.google_language,
        name: tts.google_voice,
        speed: tts.speed,
        token: googleToken(new SSMClient(access(s3_region, role)), key),
      }),
  };
  try {
    return await alone('morning-signal-trial', () => make(parts));
  } catch (error) {
    // A run itself never throws, so this is the lock's.
    const taken = error instanceof Error && 'code' in error && error.code === 'EADDRINUSE';
    return failed(taken ? 'another trial is running' : 'cannot take the lock');
  }
}

function make(trial?: Trial) {
  return run(
    {
      clock: () => new Date(),
      readFile,
      buckets: (region) => {
        const client = connect(region, process.env.MORNING_SIGNAL_RUNNER_ROLE_ARN);
        return (name) => bucket(client, name);
      },
      ask: askModel,
      print: (script) =>
        new Promise((resolve, reject) => {
          process.stdout.once('error', reject);
          process.stdout.write(`${script}\n`, (error) => (error ? reject(error) : resolve()));
        }),
      log: (line) => console.error(line),
    },
    { settings: process.env[configVariable], trial },
  );
}

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('morning-signal: the TypeScript version is not finished; nothing was made');
  process.exitCode = 1;
} else if (args.length === 1 && args[0] === '--version') {
  console.log('morning-signal, the TypeScript version');
} else if (args.length === 1 && args[0] === '--draft') {
  if (!(await make())) process.exitCode = 1;
} else if (args.length === 1 && args[0] === '--trial') {
  if (!(await trial())) process.exitCode = 1;
} else {
  const failure = args.length === 1 && args[0] === '--dry-run' ? dryRun() : 'options';
  console.log(JSON.stringify({ step: failure ?? 'dry-run', outcome: failure ? 'error' : 'ok' }));
  if (failure) process.exitCode = 1;
}
