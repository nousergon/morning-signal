import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { type TestContext, test } from 'node:test';
import { AccessDeniedException, GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { googleToken } from '../src/google.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const account = {
  type: 'service_account',
  client_email: 'reader@example.com',
  private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }),
};
const key = JSON.stringify(account);

function store(t: TestContext, value: string | Error | undefined) {
  const parameters = new SSMClient();
  const name = randomUUID();
  const send = t.mock.method(parameters, 'send', async (command: GetParameterCommand) => {
    assert.ok(command instanceof GetParameterCommand);
    assert.deepEqual(command.input, { Name: name, WithDecryption: true });
    if (value instanceof Error) throw value;
    return { Parameter: { Value: value } };
  });
  return { token: googleToken(parameters, name), send };
}

test('overlapping calls and renewal share one decrypted key', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2028, 0, 1) });
  const { token, send } = store(t, key);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const assertion = new URLSearchParams(String(init.body)).get('assertion');
    assert.ok(assertion);
    const [header, payload, signature] = assertion.split('.');
    assert.ok(payload && signature);
    assert.ok(verify('sha256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')));
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    assert.equal(claims.iss, account.client_email);
    assert.equal(claims.scope, 'https://www.googleapis.com/auth/cloud-platform');
    return Response.json({ access_token: `token-${++requests}`, expires_in: 3600 });
  });

  assert.deepEqual(await Promise.all([token(), token()]), ['token-1', 'token-1']);
  assert.equal(await token(), 'token-1');
  t.mock.timers.tick(3600_000);
  assert.equal(await token(), 'token-2');
  assert.equal(send.mock.callCount(), 1);
});

test('missing and denied parameters give distinct errors without service details', async (t) => {
  const missing = new ParameterNotFound({ message: key, $metadata: {} });
  const denied = new AccessDeniedException({ Message: key, message: key, $metadata: {} });
  await assert.rejects(store(t, missing).token(), { message: 'googleToken: parameter not found' });
  await assert.rejects(store(t, denied).token(), { message: 'googleToken: parameter access denied' });
  await assert.rejects(store(t, new Error(key)).token(), { message: 'googleToken: parameter read failed' });
});

test('missing, malformed and non-service keys fail before contacting Google', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const nonRsa = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
  for (const value of [
    undefined,
    key.slice(1),
    JSON.stringify({ ...account, type: 'authorized_user' }),
    JSON.stringify({ ...account, client_email: '' }),
    JSON.stringify({ ...account, private_key: 'broken' }),
    JSON.stringify({ ...account, private_key: nonRsa }),
  ]) {
    await assert.rejects(store(t, value).token(), { message: 'googleToken: invalid service account key' });
  }
  assert.equal(request.mock.callCount(), 0);
});

test('a rejected token exchange hides the response and signing credentials', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: 'invalid_grant', error_description: key }, { status: 400 }),
  );
  await assert.rejects(store(t, key).token(), { message: 'googleToken: token request failed' });
});

test('a successful response with a blank token cannot authenticate', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ access_token: ' ', expires_in: 3600 }));
  await assert.rejects(store(t, key).token(), { message: 'googleToken: token request failed' });
});
