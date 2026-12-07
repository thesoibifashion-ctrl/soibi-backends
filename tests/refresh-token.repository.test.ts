import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { pool } from '../src/database/pool.js';
import { revokeRefreshToken, rotateRefreshToken } from '../src/repositories/refresh-token.repository.js';

type TokenRow = {
  id: string; family_id: string; profile_id: string; token_hash: string;
  expires_at: Date; revoked_at: Date | null; revoked_reason: string | null; replaced_by: string | null;
};

const tokens = new Map<string, TokenRow>();
let idCounter = 0;
let lockTail = Promise.resolve();
const originalConnect = pool.connect.bind(pool);

function acquireFamilyLock(): Promise<() => void> {
  const previous = lockTail;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  lockTail = previous.then(() => held);
  return previous.then(() => release);
}

const fakeConnect = async () => {
  let releaseLock: (() => void) | undefined;
  return {
    async query(sql: string, params: unknown[] = []) {
      const statement = sql.replace(/\s+/g, ' ').trim();
      if (statement === 'BEGIN') return { rows: [] };
      if (statement === 'COMMIT' || statement === 'ROLLBACK') {
        releaseLock?.();
        releaseLock = undefined;
        return { rows: [] };
      }
      if (statement.startsWith('SELECT pg_advisory_xact_lock')) {
        releaseLock = await acquireFamilyLock();
        return { rows: [] };
      }
      if (statement.startsWith('INSERT INTO refresh_tokens')) {
        const [familyId, profileId, tokenHash, expiresAt] = params as [string, string, string, Date];
        const id = `token-${++idCounter}`;
        tokens.set(tokenHash, { id, family_id: familyId, profile_id: profileId, token_hash: tokenHash,
          expires_at: expiresAt, revoked_at: null, revoked_reason: null, replaced_by: null });
        return { rows: [{ id }] };
      }
      if (statement.includes('FROM refresh_tokens WHERE token_hash = $1')) {
        const row = tokens.get(String(params[0]));
        if (statement.includes('SELECT family_id')) return { rows: row ? [{ family_id: row.family_id }] : [] };
        return { rows: row ? [{ id: row.id, family_id: row.family_id }] : [] };
      }
      if (statement.includes('FROM refresh_tokens WHERE id = $1 FOR UPDATE')) {
        const row = [...tokens.values()].find((candidate) => candidate.id === params[0]);
        return { rows: row ? [{ ...row }] : [] };
      }
      if (statement.startsWith('SELECT EXISTS')) {
        const familyId = params[0];
        const familyRevoked = [...tokens.values()].some((row) => row.family_id === familyId &&
          ['logout', 'password_change', 'admin', 'replay'].includes(row.revoked_reason ?? ''));
        return { rows: [{ family_revoked: familyRevoked }] };
      }
      if (statement.startsWith('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, now()), revoked_reason = COALESCE')) {
        const row = [...tokens.values()].find((candidate) => candidate.id === params[0]);
        if (row) { row.revoked_at ??= new Date(Date.now()); row.revoked_reason ??= 'expired'; }
        return { rows: [] };
      }
      if (statement.startsWith('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, now()), revoked_reason =')) {
        for (const row of tokens.values()) if (row.family_id === params[0]) {
          row.revoked_at ??= new Date(Date.now());
          row.revoked_reason = String(params[1] ?? (statement.includes("= 'replay'") ? 'replay' : 'admin'));
        }
        return { rows: [] };
      }
      if (statement.startsWith('UPDATE refresh_tokens SET revoked_at = now(), revoked_reason =')) {
        const row = [...tokens.values()].find((candidate) => candidate.id === params[0]);
        if (row) { row.revoked_at = new Date(Date.now()); row.revoked_reason = 'rotation'; row.replaced_by = String(params[1]); }
        return { rows: [] };
      }
      if (statement.startsWith('SELECT id FROM refresh_tokens WHERE token_hash')) return { rows: [] };
      throw new Error(`Unexpected SQL in fake database: ${statement}`);
    },
    release() { releaseLock?.(); releaseLock = undefined; },
  };
};

let currentTime = 1_800_000_000_000;
const realDateNow = Date.now;

beforeEach(() => {
  tokens.clear(); idCounter = 0; lockTail = Promise.resolve();
  currentTime = 1_800_000_000_000;
  Date.now = () => currentTime;
  Object.defineProperty(pool, 'connect', { configurable: true, value: fakeConnect });
});

afterEach(() => {
  Date.now = realDateNow;
  Object.defineProperty(pool, 'connect', { configurable: true, value: originalConnect });
});

async function seedToken(tokenHash = 'original') {
  const id = `token-${++idCounter}`;
  tokens.set(tokenHash, { id, family_id: 'family-1', profile_id: 'profile-1', token_hash: tokenHash,
    expires_at: new Date(currentTime + 60_000), revoked_at: null, revoked_reason: null, replaced_by: null });
  return tokenHash;
}

function rotate(tokenHash: string, replacementHash: string) {
  return rotateRefreshToken({ tokenHash, replacementHash,
    replacementExpiresAt: new Date(currentTime + 60_000), gracePeriodSeconds: 30 });
}

test('two simultaneous refreshes both succeed and create sibling tokens', async () => {
  const token = await seedToken();
  const [first, second] = await Promise.all([rotate(token, 'replacement-a'), rotate(token, 'replacement-b')]);
  assert.equal(first.status, 'ok');
  assert.equal(second.status, 'ok');
  assert.equal(tokens.size, 3);
  assert.equal(tokens.get(token)?.revoked_reason, 'rotation');
});

test('reuse within 30 seconds issues another token without revoking siblings', async () => {
  const token = await seedToken();
  assert.equal((await rotate(token, 'replacement-a')).status, 'ok');
  currentTime += 29_000;
  assert.equal((await rotate(token, 'replacement-b')).status, 'ok');
  assert.equal(tokens.get('replacement-a')?.revoked_at, null);
  assert.equal(tokens.get('replacement-b')?.revoked_at, null);
});

test('reuse after 30 seconds revokes the whole family', async () => {
  const token = await seedToken();
  assert.equal((await rotate(token, 'replacement-a')).status, 'ok');
  currentTime += 30_001;
  assert.equal((await rotate(token, 'replacement-b')).status, 'revoked');
  assert.ok([...tokens.values()].every((row) => row.revoked_reason === 'replay'));
});

test('reuse after logout is rejected and does not enter grace', async () => {
  const token = await seedToken();
  assert.equal((await rotate(token, 'replacement-a')).status, 'ok');
  await revokeRefreshToken('replacement-a', 'logout');
  assert.equal((await rotate(token, 'replacement-b')).status, 'revoked');
  assert.ok([...tokens.values()].every((row) => row.revoked_reason === 'logout'));
});
