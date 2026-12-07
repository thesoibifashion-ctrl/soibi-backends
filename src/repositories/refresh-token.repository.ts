import { pool } from '../database/pool.js';

export interface RefreshTokenRecord {
  id: string;
  familyId: string;
  profileId: string;
  expiresAt: Date;
  revokedAt: Date | null;
}

export async function createRefreshToken(input: { familyId: string; profileId: string; tokenHash: string; expiresAt: Date }): Promise<void> {
  await pool.query(
    `INSERT INTO refresh_tokens (family_id, profile_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [input.familyId, input.profileId, input.tokenHash, input.expiresAt],
  );
}

export async function rotateRefreshToken(input: {
  tokenHash: string;
  replacementHash: string;
  replacementExpiresAt: Date;
  gracePeriodSeconds: number;
}): Promise<{ status: 'ok'; profileId: string; familyId: string } | { status: 'invalid' | 'expired' | 'revoked' }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT id, family_id FROM refresh_tokens WHERE token_hash = $1`, [input.tokenHash],
    );
    const initialRow = found.rows[0] as Record<string, unknown> | undefined;
    if (!initialRow) { await client.query('COMMIT'); return { status: 'invalid' }; }
    const familyId = initialRow['family_id'] as string;
    // Serialize every operation in this family, including sibling refreshes and logout.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [familyId]);
    const locked = await client.query(
      `SELECT id, family_id, profile_id, expires_at, revoked_at, revoked_reason
       FROM refresh_tokens WHERE id = $1 FOR UPDATE`, [initialRow['id']],
    );
    const row = locked.rows[0] as Record<string, unknown>;
    const revokedAt = row['revoked_at'] as Date | null;
    const revokedReason = row['revoked_reason'] as string | null;
    const expiresAt = new Date(row['expires_at'] as string | Date);
    if (expiresAt.getTime() <= Date.now()) {
      await client.query("UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, now()), revoked_reason = COALESCE(revoked_reason, 'expired') WHERE id = $1", [row['id']]);
      await client.query('COMMIT');
      return { status: 'expired' };
    }

    if (revokedAt) {
      const familyState = await client.query(
        `SELECT EXISTS (
           SELECT 1 FROM refresh_tokens
           WHERE family_id = $1 AND revoked_reason IN ('logout', 'password_change', 'admin', 'replay')
         ) AS family_revoked`,
        [familyId],
      );
      const familyRevoked = (familyState.rows[0] as Record<string, unknown> | undefined)?.['family_revoked'] === true;
      const withinGrace = revokedReason === 'rotation' && !familyRevoked &&
        Date.now() - revokedAt.getTime() <= input.gracePeriodSeconds * 1000;
      if (!withinGrace) {
        if (!familyRevoked) {
          await client.query(
            "UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, now()), revoked_reason = 'replay' WHERE family_id = $1",
            [familyId],
          );
        }
        await client.query('COMMIT');
        return { status: 'revoked' };
      }
      await client.query(
        `INSERT INTO refresh_tokens (family_id, profile_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [familyId, row['profile_id'], input.replacementHash, input.replacementExpiresAt],
      );
      await client.query('COMMIT');
      return { status: 'ok', profileId: row['profile_id'] as string, familyId };
    }

    const replacement = await client.query(
      `INSERT INTO refresh_tokens (family_id, profile_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [familyId, row['profile_id'], input.replacementHash, input.replacementExpiresAt],
    );
    await client.query(
      `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'rotation', replaced_by = $2 WHERE id = $1`,
      [row['id'], (replacement.rows[0] as Record<string, unknown>)['id']],
    );
    await client.query('COMMIT');
    return { status: 'ok', profileId: row['profile_id'] as string, familyId };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function revokeRefreshToken(tokenHash: string, reason: 'logout' | 'password_change' | 'admin' = 'logout'): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT family_id FROM refresh_tokens WHERE token_hash = $1', [tokenHash]);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (row) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [row['family_id']]);
      await client.query('SELECT id FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE', [tokenHash]);
      await client.query(
        'UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, now()), revoked_reason = $2 WHERE family_id = $1',
        [row['family_id'], reason],
      );
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
