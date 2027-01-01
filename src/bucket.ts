import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  paginateListObjectsV2,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';

/** Its text holds only the action, the key, and the error's code and status. */
export class BucketError extends Error {}

/** What every AWS client of this program is made with: the region, and the role when there is one. */
export function access(region: string, role?: string) {
  if (!role) return { region };
  return { region, credentials: fromTemporaryCredentials({ params: { RoleArn: role }, clientConfig: { region } }) };
}

export function connect(region: string, role?: string) {
  return new S3Client(access(region, role));
}

function missing(error: unknown) {
  return (
    error instanceof S3ServiceException &&
    error.$metadata.httpStatusCode === 404 &&
    (error.name === 'NoSuchKey' || error.name === 'NotFound')
  );
}

function failure(step: string, key: string, error: unknown) {
  const code = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]*$/.test(error.name) ? error.name : 'Unknown';
  const status = error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
  return new BucketError(`${step} ${key}: ${code}${status ? ` (HTTP ${status})` : ''}`);
}

function bytes(size: number | undefined) {
  if (size === undefined || !Number.isSafeInteger(size) || size < 0) throw new RangeError();
  return size;
}

export function bucket(client: S3Client, name: string) {
  return {
    async read(key: string) {
      try {
        const { Body, ContentLength, $metadata } = await client.send(new GetObjectCommand({ Bucket: name, Key: key }));
        if (!Body) throw new Error();
        const data = await Body.transformToByteArray();
        if ($metadata.httpStatusCode !== 200 || (ContentLength !== undefined && data.length !== ContentLength)) {
          throw new RangeError();
        }
        return new TextDecoder('utf-8', { fatal: true }).decode(data);
      } catch (error) {
        if (missing(error)) return undefined;
        throw failure('read', key, error);
      }
    },

    async write(key: string, body: string | Uint8Array, contentType: string) {
      try {
        await client.send(new PutObjectCommand({ Bucket: name, Key: key, Body: body, ContentType: contentType }));
      } catch (error) {
        throw failure('write', key, error);
      }
    },

    async size(key: string) {
      try {
        const { ContentLength, $metadata } = await client.send(new HeadObjectCommand({ Bucket: name, Key: key }));
        if ($metadata.httpStatusCode !== 200) throw new Error();
        return bytes(ContentLength);
      } catch (error) {
        if (missing(error)) return undefined;
        throw failure('size', key, error);
      }
    },

    async list(prefix: string) {
      const objects: { key: string; size: number }[] = [];
      try {
        const tokens = new Set<string>();
        const pages = paginateListObjectsV2({ client }, { Bucket: name, Prefix: prefix });
        for await (const page of pages) {
          const token = page.NextContinuationToken;
          if (page.IsTruncated !== Boolean(token) || (token && tokens.has(token))) throw new Error();
          if (token) tokens.add(token);
          const entries = page.Contents ?? [];
          if (page.KeyCount !== undefined && page.KeyCount !== entries.length) throw new Error();
          for (const { Key, Size } of entries) {
            if (Key === '' || !Key?.startsWith(prefix)) throw new Error();
            objects.push({ key: Key, size: bytes(Size) });
          }
        }
        return objects;
      } catch (error) {
        throw failure('list', prefix, error);
      }
    },
  };
}
