import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { episodeDay } from '../src/day.ts';

const settings = {
  s3_bucket: 'show',
  s3_region: 'eu-north-1',
  base_url: 'https://example.invalid',
  podcast: { title: 'Boats', description: 'Shipping news' },
  tts: { google_voice: 'Reader', google_language: 'en', speed: 1 },
  feed_max_episodes: 10,
  news_context: { s3_bucket: 'wire', s3_key: 'digest' },
  prompts: { weekday: 'Markets', weekend: 'Stories' },
  llm: JSON.stringify({ provider: 'krepis-agent', model: 'from-settings' }),
};

test('the real parts of a trial ask the right service, in its own region, for the right thing', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'main-'));
  t.after(() => rm(folder, { recursive: true }));
  const config = join(folder, 'settings.yaml');
  await writeFile(config, stringify(settings));
  const { day, opener } = episodeDay(new Date());
  const script = `${opener} ${'Boats are up today. '.repeat(125)}`;
  const connector = `#!${process.execPath}\nprocess.stdin.resume().on('end', () => console.log(${JSON.stringify(script)}));\n`;
  await writeFile(join(folder, 'krepis-agent'), connector, { mode: 0o700 });

  const asked: string[] = [];
  const server = createServer(async (request, response) => {
    const body = await text(request);
    const [, region, service] =
      /Credential=[^/]+\/\d+\/([^/]+)\/([^/]+)/.exec(request.headers.authorization ?? '') ?? [];
    const path = new URL(request.url ?? '', 'http://localhost').pathname;
    asked.push(`${service} ${region} ${request.method} ${service === 'ssm' ? JSON.parse(body).Name : path}`);
    if (service === 'ssm') response.writeHead(400).end(JSON.stringify({ __type: 'ParameterNotFound' }));
    else if (path === '/wire/digest') {
      response.setHeader('etag', '"1"');
      response.end(JSON.stringify({ date: day, sections: { harbour: [{ title: 'Boats are up.' }] } }));
    } else if (request.url?.includes('list-type=2')) {
      response.end('<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>');
    } else response.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const child = spawn(process.execPath, ['src/main.ts', '--trial'], {
    env: {
      PATH: folder,
      MORNING_SIGNAL_CONFIG: config,
      MORNING_SIGNAL_GOOGLE_KEY: '/voice/key',
      AWS_ACCESS_KEY_ID: 'invented',
      AWS_SECRET_ACCESS_KEY: 'invented',
      AWS_ENDPOINT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    },
  });
  const [log, [status]] = await Promise.all([text(child.stderr), once(child, 'exit')]);
  const last = JSON.parse(log.trim().split('\n').at(-1) ?? '');
  assert.deepEqual(
    [status, last.step, last.outcome, last.why],
    [1, 'trial', 'error', 'voice: speak: authentication failed'],
  );
  assert.deepEqual(asked, [
    's3 eu-north-1 GET /show/episodes/trial-feed.xml',
    's3 eu-north-1 GET /show/',
    's3 eu-north-1 GET /show/',
    's3 eu-north-1 GET /wire/digest',
    's3 eu-north-1 GET /show/schedule/model.json',
    'ssm us-east-1 POST /voice/key',
  ]);
});
