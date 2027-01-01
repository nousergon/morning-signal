import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { askModel } from './ask.ts';
import { bucket, connect } from './bucket.ts';
import { episodeDay } from './day.ts';
import { run } from './run.ts';
import { configVariable, SettingsError, settings } from './settings.ts';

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

function draft() {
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
    { settings: process.env[configVariable] },
  );
}

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('morning-signal: the TypeScript version is not finished; nothing was made');
  process.exitCode = 1;
} else if (args.length === 1 && args[0] === '--version') {
  console.log('morning-signal, the TypeScript version');
} else if (args.length === 1 && args[0] === '--draft') {
  if (!(await draft())) process.exitCode = 1;
} else {
  const failure = args.length === 1 && args[0] === '--dry-run' ? dryRun() : 'options';
  console.log(JSON.stringify({ step: failure ?? 'dry-run', outcome: failure ? 'error' : 'ok' }));
  if (failure) process.exitCode = 1;
}
