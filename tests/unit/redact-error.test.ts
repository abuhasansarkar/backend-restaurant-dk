import { Writable } from 'node:stream';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { redactQueryParams, serializeError } from '../../src/utils/redact-error.js';

const EMAIL = 'kunde@example.dk';

function queryError() {
  const cause = Object.assign(new Error('duplicate key value violates unique constraint'), {
    code: '23505',
    detail: `Key (email)=(${EMAIL}) already exists.`,
  });
  return new DrizzleQueryError(
    'insert into users values ($1, $2)',
    [EMAIL, 'line 1\nline 2'],
    cause,
  );
}

describe('database errors in logs', () => {
  it('keep the query and the reason, never the parameters', () => {
    let out = '';
    const sink = new Writable({
      write(chunk, _encoding, done) {
        out += String(chunk);
        done();
      },
    });
    const log = pino({ serializers: { err: serializeError } }, sink);
    log.error({ err: queryError() }, 'failed');
    log.error({ err: new AggregateError([queryError()], 'several') }, 'failed');
    expect(out).toContain('insert into users');
    expect(out).toContain('duplicate key value');
    expect(out).toContain('redact-error.test.ts'); // the stack is still there
    expect(out).not.toContain(EMAIL);
    expect(out).not.toContain('line 2');
  });

  it('other messages are unchanged', () => {
    expect(redactQueryParams('connect ECONNREFUSED')).toBe('connect ECONNREFUSED');
    expect(serializeError('text')).toBe('text');
  });
});
