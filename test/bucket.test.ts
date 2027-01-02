import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
import { bucket, connect } from '../src/bucket.ts';

function response(statusCode: number, text = '', headers: Record<string, string> = {}) {
  return { statusCode, headers, body: Readable.from([Buffer.from(text)]) };
}

type Request = {
  method: string;
  path: string;
  query: Record<string, unknown>;
  headers: Record<string, string>;
  body?: unknown;
};

function storage(reply: (request: Request) => ReturnType<typeof response>) {
  const client = new S3Client({
    region: 'us-east-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    forcePathStyle: true,
    requestHandler: { handle: async (request: Request) => ({ response: reply(request) }) },
  });
  return bucket(client, 'test');
}

test('reads UTF-8 text and reports its byte length, including zero', async () => {
  for (const text of ['', 'café']) {
    const length = Buffer.byteLength(text);
    const store = storage(({ method, path }) => {
      assert.equal(path, '/test/feed.xml');
      return response(200, method === 'GET' ? text : '', { 'content-length': String(length), etag: '"v1"' });
    });
    assert.equal(await store.read('feed.xml'), text);
    assert.equal(await store.size('feed.xml'), length);
  }
});

test('reads from a bucket in another region', async () => {
  const client = connect('us-west-2');
  client.config.credentials = async () => ({ accessKeyId: 'test', secretAccessKey: 'test' });
  const hosts: string[] = [];
  client.config.requestHandler.handle = async ({ hostname }: { hostname: string }) => {
    hosts.push(hostname);
    return {
      response: hostname.includes('us-west-2')
        ? response(301, '', { 'x-amz-bucket-region': 'us-east-1' })
        : response(200, 'news', { etag: '"v1"' }),
    } as never;
  };
  assert.equal(await bucket(client, 'test').read('latest.json'), 'news');
  assert.deepEqual(hosts, ['test.s3.us-west-2.amazonaws.com', 'test.s3.us-east-1.amazonaws.com']);
});

test('puts the complete audio with its content type at the requested key', async (t) => {
  const audio = Buffer.from([0, 255, 1]);
  const put = t.mock.fn(({ method, path, headers, body }: Request) => {
    assert.equal(method, 'PUT');
    assert.equal(path, '/test/episodes/2028-01-01.mp3');
    assert.equal(headers['content-type'], 'audio/mpeg');
    assert.deepEqual(body, audio);
    return response(200);
  });
  await storage(put).write('episodes/2028-01-01.mp3', audio, 'audio/mpeg');
  assert.equal(put.mock.callCount(), 1);
});

test('a write for one version tells the bucket so, and names the refusal', async () => {
  for (const [version, header, value] of [
    ['"v1"', 'if-match', '"v1"'],
    [null, 'if-none-match', '*'],
  ] as const) {
    const store = storage(({ headers }) => {
      assert.equal(headers[header], value);
      return response(412, '<Error><Code>PreconditionFailed</Code></Error>');
    });
    await assert.rejects(store.write('feed.xml', '<rss/>', 'application/xml', version), {
      message: 'write feed.xml: PreconditionFailed (HTTP 412)',
    });
  }
  const live = storage(() => response(200, '<rss/>', { etag: '"v1"' }));
  assert.deepEqual(await live.current('feed.xml'), { text: '<rss/>', version: '"v1"' });
});

test('recognizes both a missing GET key and a bodyless HEAD 404', async () => {
  const store = storage(({ method }) => response(404, method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : ''));
  assert.equal(await store.read('feed.xml'), undefined);
  assert.equal(await store.size('feed.xml'), undefined);
});

test('does not mistake a missing bucket for a missing key', async () => {
  const store = storage(() => response(404, '<Error><Code>NoSuchBucket</Code></Error>'));
  await assert.rejects(store.read('feed.xml'), /NoSuchBucket/);
});

test('reports access failures without disclosing the role in the service message', async () => {
  const store = storage(({ method }) =>
    response(
      403,
      method === 'HEAD' ? '' : '<Error><Code>AccessDenied</Code><Message>role private-reader</Message></Error>',
    ),
  );
  await assert.rejects(store.read('feed.xml'), { message: 'read feed.xml: AccessDenied (HTTP 403)' });
  await assert.rejects(store.size('feed.xml'), { message: 'size feed.xml: Unknown (HTTP 403)' });
  await assert.rejects(store.write('feed.xml', '<rss/>', 'application/xml'), {
    message: 'write feed.xml: AccessDenied (HTTP 403)',
  });
  await assert.rejects(store.list('episodes/'), { message: 'list episodes/: AccessDenied (HTTP 403)' });
});

test('follows the continuation token past the first thousand keys', async () => {
  const objects = Array.from({ length: 1001 }, (_, size) => ({ key: `episodes/${size}`, size }));
  let calls = 0;
  const store = storage(({ query }) => {
    assert.equal(query.prefix, 'episodes/');
    assert.equal(query['continuation-token'], calls === 0 ? undefined : 'next');
    const first = calls++ === 0;
    const entries = first ? objects.slice(0, 1000) : objects.slice(1000);
    const contents = entries
      .map(({ key, size }) => `<Contents><Key>${key}</Key><Size>${size}</Size></Contents>`)
      .join('');
    return response(
      200,
      `<ListBucketResult><IsTruncated>${first}</IsTruncated>${contents}
      ${first ? '<NextContinuationToken>next</NextContinuationToken>' : ''}</ListBucketResult>`,
    );
  });
  assert.deepEqual(await store.list('episodes/'), objects);
});

test('rejects a partial response even when the byte count matches the range', async () => {
  const store = storage(({ method }) =>
    response(206, method === 'GET' ? 'a' : '', { 'content-length': '1', 'content-range': 'bytes 0-0/10' }),
  );
  await assert.rejects(store.read('feed.xml'), /read feed.xml/);
  await assert.rejects(store.size('feed.xml'), /size feed.xml/);
});

test('rejects incomplete reads and missing sizes instead of returning partial data', async () => {
  await assert.rejects(storage(() => response(200, 'a', { 'content-length': '2' })).read('feed.xml'), /read feed.xml/);
  await assert.rejects(storage(() => response(200)).size('feed.xml'), /size feed.xml/);
  const store = storage(() =>
    response(
      200,
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a</Key></Contents></ListBucketResult>',
    ),
  );
  await assert.rejects(store.list('a'), /list a/);
});

test('rejects a repeated continuation token before requesting the same page again', async () => {
  let calls = 0;
  const store = storage(() => {
    calls++;
    return response(
      200,
      calls <= 2
        ? '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>x</NextContinuationToken></ListBucketResult>'
        : '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>',
    );
  });
  await assert.rejects(store.list('episodes/'), /list episodes/);
  assert.equal(calls, 2);
});
