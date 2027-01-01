import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { episodeDay } from './day.ts';
import { configVariable, SettingsError, settings } from './settings.ts';

function dryRun() {
  let step = configVariable;
  try {
    const file = process.env[configVariable];
    if (!file) return step;
    settings(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file)));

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

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('morning-signal: the TypeScript version is not finished; nothing was made');
  process.exitCode = 1;
} else if (args.length === 1 && args[0] === '--version') {
  console.log('morning-signal, the TypeScript version');
} else {
  const failure = args.length === 1 && args[0] === '--dry-run' ? dryRun() : 'options';
  console.log(JSON.stringify({ step: failure ?? 'dry-run', outcome: failure ? 'error' : 'ok' }));
  if (failure) process.exitCode = 1;
}
