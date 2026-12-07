-- Only tokens revoked by normal rotation may be reused during the grace window.
ALTER TABLE refresh_tokens
  ADD COLUMN revoked_reason TEXT NULL
  CHECK (revoked_reason IS NULL OR revoked_reason IN (
    'rotation', 'logout', 'password_change', 'admin', 'replay', 'expired'
  ));

-- Existing revoked tokens predate reason tracking and remain ineligible for grace.
UPDATE refresh_tokens
SET revoked_reason = 'admin'
WHERE revoked_at IS NOT NULL;
