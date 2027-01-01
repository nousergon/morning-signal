import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { z } from 'zod';

const failure = z.object({
  meaning: z.string().trim().min(1),
  resetsAt: z.string().trim().min(1).nullish(),
});

export const modelName = /^[A-Za-z0-9._-]{1,100}$/;

export class ConnectorError extends Error {
  readonly meaning: string;
  readonly resetsAt?: string;

  constructor(meaning = 'no answer from the connector', resetsAt?: string | null) {
    super(resetsAt ? `${meaning}, back at ${resetsAt}` : meaning);
    this.meaning = meaning;
    if (resetsAt) this.resetsAt = resetsAt;
  }
}

function connectorError(stderr: string): ConnectorError {
  for (const line of stderr.split('\n').reverse()) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = failure.safeParse(record);
    if (parsed.success) return new ConnectorError(parsed.data.meaning, parsed.data.resetsAt);
    break;
  }
  return new ConnectorError();
}

export function askModel(model: string) {
  if (!modelName.test(model)) throw new Error('askModel: invalid model');

  return async (system: string, user: string): Promise<string> => {
    try {
      const child = spawn('krepis-agent', ['ask', model], {
        env: { ...process.env, KREPIS_CALL_SITE: 'episode' },
        timeout: 15 * 60 * 1000,
        killSignal: 'SIGKILL',
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let inputFailed = false;
      const status = await new Promise<number | null>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', resolve);
        child.stdout.on('data', (chunk) => stdout.push(chunk)).on('error', reject);
        child.stderr.on('data', (chunk) => stderr.push(chunk)).on('error', reject);
        // An early rejection can close stdin before we finish writing the prompt.
        child.stdin.on('error', () => {
          inputFailed = true;
        });
        child.stdin.end(JSON.stringify({ system, prompt: user }));
      });
      const output = Buffer.concat(stdout);
      const errors = Buffer.concat(stderr);
      if (status === null || !isUtf8(output) || !isUtf8(errors)) throw new ConnectorError();
      if (status !== 0) throw connectorError(errors.toString());
      if (inputFailed) throw new ConnectorError();
      return output.toString();
    } catch (error) {
      if (error instanceof ConnectorError) throw error;
      throw new ConnectorError();
    }
  };
}
