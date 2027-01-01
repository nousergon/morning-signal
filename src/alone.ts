import { once } from 'node:events';
import { createServer } from 'node:net';

/**
 * Does the work only when no other process on this machine does it under the same name.
 * The name is an abstract Unix socket (Linux): the system gives it to one process, and frees it however that one ends.
 */
export async function alone<T>(name: string, work: () => Promise<T>): Promise<T> {
  const server = createServer().listen(`\0${name}`);
  await once(server, 'listening');
  try {
    return await work();
  } finally {
    server.close();
  }
}
