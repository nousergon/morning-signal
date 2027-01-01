import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { askModel, ConnectorError } from '../src/ask.ts';

async function connector(t: TestContext, program?: string) {
  const directory = await mkdtemp(join(tmpdir(), 'ask-'));
  const path = process.env.PATH;
  t.after(async () => {
    process.env.PATH = path;
    await rm(directory, { recursive: true });
  });
  process.env.PATH = directory;
  if (program) {
    await writeFile(
      join(directory, 'krepis-agent'),
      `#!${process.execPath}
const input = () => JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
${program}
`,
      { mode: 0o700 },
    );
  }
}

test('passes the model, both texts and call site and preserves the complete answer', async (t) => {
  await connector(
    t,
    `
    process.stdout.write(JSON.stringify([process.argv.slice(2), input(), process.env.KREPIS_CALL_SITE, process.env.PATH]) + '\\n');
  `,
  );
  const model = 'Model_2.1-'.repeat(10);
  const system = 'Write "news".';
  const prompt = 'Boats\nCafé';
  assert.equal(
    await askModel(model)(system, prompt),
    `${JSON.stringify([['ask', model], { system, prompt }, 'episode', process.env.PATH])}\n`,
  );
});

test('rejects invalid model names before starting the connector', async (t) => {
  await connector(t, 'process.stdout.write("started")');
  for (const model of ['', 'a'.repeat(101), 'bad/name', 'two words', 'x\n']) {
    assert.throws(() => askModel(model), { message: 'askModel: invalid model' });
  }
});

test('exposes only meaning and reset time from the last JSON line on failure', async (t) => {
  const resetsAt = '2028-03-07T09:00:00Z';
  await connector(
    t,
    `
    console.error('{"meaning":"earlier"}');
    console.error('{"meaning":"limit reached","resetsAt":"${resetsAt}","detail":"private"}');
    console.error('private diagnostic');
    process.exitCode = 2;
  `,
  );
  await assert.rejects(askModel('test')('system', 'user'), (error) => {
    assert.ok(error instanceof ConnectorError);
    assert.equal(error.message, `limit reached, back at ${resetsAt}`);
    assert.deepEqual({ ...error }, { meaning: 'limit reached', resetsAt });
    return true;
  });
});

test('keeps the meaning when the connector exits before reading the prompt', async (t) => {
  await connector(t, `console.error('{"meaning":"unavailable"}'); process.exitCode = 1;`);
  await assert.rejects(askModel('test')('system', 'x'.repeat(1024 * 1024)), { message: 'unavailable' });
});

const noAnswer = { message: 'no answer from the connector' };
test('hides the system error when the connector is missing', async (t) => {
  await connector(t);
  await assert.rejects(askModel('test')('system', 'user'), noAnswer);
});

for (const [name, program] of Object.entries({
  'plain diagnostics': 'console.error("private"); process.exitCode = 1;',
  'missing meaning': `console.error('{"meaning":"earlier"}\\n{}'); process.exitCode = 1;`,
  'invalid UTF-8 in the answer': 'process.stdout.write(Buffer.from([255]));',
  'invalid UTF-8 in the error': `process.stderr.write(Buffer.from([255])); console.error('\\n{"meaning":"busy"}'); process.exitCode = 1;`,
})) {
  test(`reports no answer for ${name}`, async (t) => {
    await connector(t, program);
    await assert.rejects(askModel('test')('system', 'user'), noAnswer);
  });
}
