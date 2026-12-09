import assert from 'node:assert/strict';
import { test } from 'node:test';
import jwt from 'jsonwebtoken';
import { requireAuth, requireRole } from '../src/middleware/auth.js';
import { env } from '../src/config/env.js';

function runAuth(authorization?: string): Promise<unknown> {
  return new Promise((resolve) => {
    const req = { headers: authorization ? { authorization } : {} } as never;
    const res = {} as never;
    requireAuth(req, res, (error?: unknown) => resolve(error));
  });
}

test('requireAuth rejects a missing access token', async () => {
  const error = await runAuth();
  assert.equal((error as { statusCode: number }).statusCode, 401);
  assert.match((error as Error).message, /Missing or malformed/);
});

test('requireAuth rejects invalid and expired access tokens', async () => {
  const invalid = await runAuth('Bearer not-a-jwt');
  assert.equal((invalid as { statusCode: number }).statusCode, 401);

  const expired = jwt.sign({ role: 'customer' }, env.jwtSecret, {
    algorithm: 'HS256', subject: 'expired-test-profile', expiresIn: -1,
  });
  const expiredError = await runAuth(`Bearer ${expired}`);
  assert.equal((expiredError as { statusCode: number }).statusCode, 401);
  assert.match((expiredError as Error).message, /Invalid or expired token/);
});

test('requireRole preserves the customer/admin/super-admin hierarchy', () => {
  for (const role of ['admin', 'super_admin']) {
    let error: unknown;
    const middleware = requireRole('admin', 'super_admin');
    middleware({ user: { role } } as never, {} as never, (nextError?: unknown) => { error = nextError; });
    assert.equal(error, undefined);
  }

  let denied: unknown;
  requireRole('admin', 'super_admin')(
    { user: { role: 'customer' } } as never,
    {} as never,
    (error?: unknown) => { denied = error; },
  );
  assert.equal((denied as { statusCode: number }).statusCode, 403);
});
