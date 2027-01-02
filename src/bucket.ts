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
      return (await this.current(key)).text;
    },

    /** The text with its version, for `write` to replace exactly that. No text, and version null: there is none. */
    async current(key: string): Promise<{ text?: string; version: string | null }> {
      try {
        const { Body, ContentLength, ETag, $metadata } = await client.send(
          new GetObjectCommand({ Bucket: name, Key: key }),
        );
        if (!Body || !ETag) throw new Error();
        const data = await Body.transformToByteArray();
        if ($metadata.httpStatusCode !== 200 || (ContentLength !== undefined && data.length !== ContentLength)) {
          throw new RangeError();
        }
        return { text: new TextDecoder('utf-8', { fatal: true }).decode(data), version: ETag };
      } catch (error) {
        if (missing(error)) return { version: null };
        throw failure('read', key, error);
      }
    },

    /** With a version, it writes only over that one, or, with null, only where there is nothing. However late it lands. */
    async write(key: string, body: string | Uint8Array, contentType: string, version?: string | null) {
      const only = version ? { IfMatch: version } : version === null ? { IfNoneMatch: '*' } : {};
      try {
        await client.send(
          new PutObjectCommand({ Bucket: name, Key: key, Body: body, ContentType: contentType, ...only }),
        );
      } catch (error) {
        throw failure('write', key, error);
      }
    },

    /** The object's size with its version. No size, and version null: there is none. */
    async head(key: string): Promise<{ size?: number; version: string | null }> {
      try {
        const { ContentLength, ETag, $metadata } = await client.send(new HeadObjectCommand({ Bucket: name, Key: key }));
        if ($metadata.httpStatusCode !== 200 || !ETag) throw new Error();
        return { size: bytes(ContentLength), version: ETag };
      } catch (error) {
        if (missing(error)) return { version: null };
        throw failure('head', key, error);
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
