import { createPrivateKey } from 'node:crypto';
import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import { JWT } from 'google-auth-library';
import { z } from 'zod';

const serviceAccount = z.object({
  type: z.literal('service_account'),
  client_email: z.email(),
  private_key: z.string(),
});

async function loadClient(parameters: SSMClient, name: string) {
  let value: string | undefined;
  try {
    const result = await parameters.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    value = result.Parameter?.Value;
  } catch (error) {
    if (error instanceof Error && error.name === 'ParameterNotFound') {
      throw new Error('googleToken: parameter not found');
    }
    if (error instanceof Error && error.name === 'AccessDeniedException') {
      throw new Error('googleToken: parameter access denied');
    }
    throw new Error('googleToken: parameter read failed');
  }

  try {
    const { client_email: email, private_key: key } = serviceAccount.parse(JSON.parse(value ?? ''));
    if (createPrivateKey(key).asymmetricKeyType !== 'rsa') throw new Error();
    return new JWT({
      email,
      key,
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
      transporterOptions: { fetchImplementation: fetch },
    });
  } catch {
    throw new Error('googleToken: invalid service account key');
  }
}

export function googleToken(parameters: SSMClient, name: string): () => Promise<string> {
  let client: Promise<JWT> | undefined;
  return async () => {
    client ??= loadClient(parameters, name);
    const auth = await client;
    try {
      const { token } = await auth.getAccessToken();
      if (typeof token !== 'string' || !token.trim()) throw new Error();
      return token;
    } catch {
      throw new Error('googleToken: token request failed');
    }
  };
}
