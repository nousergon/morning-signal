import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { alone } from '../src/alone.ts';

test('two at once do not both do the work, and a killed one does not block the next', async () => {
  const name = `morning-signal-test-${process.pid}`;
  const code = `import { alone } from './src/alone.ts';
    await alone('${name}', () => new Promise(() => console.log('has it')));`;
  const other = spawn(process.execPath, ['--input-type=module', '-e', code]);
  await once(other.stdout, 'data');
  await assert.rejects(alone(name, assert.fail), /^Error: another run is at work$/);
  other.kill('SIGKILL');
  await once(other, 'close');
  assert.equal(await alone(name, async () => 'done'), 'done');
  assert.equal(await alone(name, async () => 'again'), 'again');
});
