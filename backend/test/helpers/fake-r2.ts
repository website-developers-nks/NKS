import { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

export interface FakeR2 {
  store: Map<string, Buffer>;
  restore(): void;
}

export async function installFakeR2(): Promise<FakeR2> {
  const { r2 } = await import('../../src/lib/r2');
  const store = new Map<string, Buffer>();
  const target = r2 as unknown as { send: (command: unknown) => Promise<unknown> };
  const original = target.send;
  target.send = async (command: unknown) => {
    if (command instanceof PutObjectCommand) {
      store.set(String(command.input.Key), Buffer.from(command.input.Body as Buffer));
      return {};
    }
    if (command instanceof GetObjectCommand) {
      const body = store.get(String(command.input.Key));
      if (!body) throw new Error('NoSuchKey');
      return { Body: Readable.from([body]) };
    }
    if (command instanceof DeleteObjectCommand) {
      store.delete(String(command.input.Key));
      return {};
    }
    throw new Error('Unsupported R2 command in tests');
  };
  return { store, restore: () => { target.send = original; } };
}
