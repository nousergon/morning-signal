import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { SSMClient } from '@aws-sdk/client-ssm';
import { askModel } from './ask.ts';
import { access, bucket, connect } from './bucket.ts';
import { episodeDay } from './day.ts';
import { drill } from './drill.ts';
import { googleToken } from './google.ts';
import { type Publication, run } from './run.ts';
import { search } from './search.ts';
import { configVariable, SettingsError, settings, voiceVariable } from './settings.ts';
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

function publication(place: Publication['place']): Publication {
  const role = process.env.MORNING_SIGNAL_RUNNER_ROLE_ARN;
  const parameters = process.env.MORNING_SIGNAL_SSM_REGION || 'us-east-1'; // As the Python version reads it.
  return {
    place,
    bucket: (region, name) => bucket(connect(region, role), name),
    voiceKey: process.env[voiceVariable],
    speak: (script, file, { tts }, key) =>
      speak(script, file, {
        languageCode: tts.google_language,
        name: tts.google_voice,
        speed: tts.speed,
        token: googleToken(new SSMClient(access(parameters, role)), key),
      }),
  };
}

const common = {
  clock: () => new Date(),
  readFile,
  buckets: (region: string) => {
    const client = connect(region, process.env.MORNING_SIGNAL_RUNNER_ROLE_ARN);
    return (name: string) => bucket(client, name);
  },
  ask: askModel,
  log: (line: string) => console.error(line),
};

function make(publication?: Publication) {
  return run(
    {
      ...common,
      search: (searches, day) => {
        const { KREPIS_ROUTER_URL: router, KREPIS_ROUTER_KEY: key } = process.env;
        if (!router || !key) throw new SettingsError('KREPIS_ROUTER_URL and KREPIS_ROUTER_KEY');
        return search(searches, day, { router, key, fetch });
      },
      print: (script) =>
        new Promise((resolve, reject) => {
          process.stdout.once('error', reject);
          process.stdout.write(`${script}\n`, (error) => (error ? reject(error) : resolve()));
        }),
    },
    { settings: process.env[configVariable], publication },
  );
}

const args = process.argv.slice(2);
if (args.length === 0) {
  if (!(await make(publication('show')))) process.exitCode = 1;
} else if (args.length === 1 && args[0] === '--version') {
  console.log('morning-signal, the TypeScript version');
} else if (args.length === 1 && args[0] === '--drill') {
  process.exitCode = await drill(common, process.env[configVariable]);
} else if (args.length === 1 && args[0] === '--draft') {
  if (!(await make())) process.exitCode = 1;
} else if (args.length === 1 && args[0] === '--trial') {
  if (!(await make(publication('trial')))) process.exitCode = 1;
} else {
  const failure = args.length === 1 && args[0] === '--dry-run' ? dryRun() : 'options';
  console.log(JSON.stringify({ step: failure ?? 'dry-run', outcome: failure ? 'error' : 'ok' }));
  if (failure) process.exitCode = 1;
}
