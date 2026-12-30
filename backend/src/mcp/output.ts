import { z } from 'zod';

export function pickOutput<S extends z.ZodRawShape>(schema: S, value: unknown): z.output<z.ZodObject<S>> {
  return z.object(schema).strip().parse(value);
}
