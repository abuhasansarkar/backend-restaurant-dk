import { z } from 'zod';
import { problemResponse, registry } from '../registry.js';

export const LiveResponseSchema = registry.register(
  'HealthLive',
  z.object({ status: z.literal('ok') }),
);

export const ReadyResponseSchema = registry.register(
  'HealthReady',
  z.object({
    status: z.enum(['ok', 'degraded']),
    checks: z.object({
      database: z.enum(['up', 'down']),
      migrations: z.enum(['up', 'down']),
      redis: z.enum(['up', 'down']),
    }),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/health/live',
  tags: ['Health'],
  summary: 'Process is running',
  responses: {
    200: { description: 'Alive', content: { 'application/json': { schema: LiveResponseSchema } } },
  },
});

registry.registerPath({
  method: 'get',
  path: '/health/ready',
  tags: ['Health'],
  summary: 'Database (migrated) and Redis are ready',
  responses: {
    200: { description: 'Ready', content: { 'application/json': { schema: ReadyResponseSchema } } },
    503: {
      description: 'Not ready',
      content: { 'application/json': { schema: ReadyResponseSchema } },
    },
    500: problemResponse('Unexpected error'),
  },
});
