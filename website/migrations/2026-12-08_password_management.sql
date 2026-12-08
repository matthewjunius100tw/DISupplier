USE disupplier_db;

/* ==========================================
PHASE F - PASSWORD MANAGEMENT
========================================== */
/* 1. Preserve existing demo account access */
ALTER TABLE users
ADD COLUMN must_change_password TINYINT (1) NOT NULL DEFAULT 0,
ADD COLUMN password_changed_at DATETIME NULL DEFAULT NULL,
ADD COLUMN temporary_password_expires_at DATETIME NULL DEFAULT NULL,
ADD COLUMN last_login_at DATETIME NULL DEFAULT NULL;

/* 2. New accounts require password changes */
ALTER TABLE users
ALTER COLUMN must_change_password
SET DEFAULT 1,
ALTER COLUMN temporary_password_expires_at
SET DEFAULT (UTC_TIMESTAMP () + INTERVAL 24 HOUR);

/* 3. Server-side authentication sessions */
CREATE TABLE account_sessions (
    token_hash CHAR(64) CHARACTER
    SET
        ascii COLLATE ascii_bin NOT NULL,
        user_id CHAR(36) NOT NULL,
        created_at DATETIME NOT NULL,
        expires_at DATETIME NOT NULL,
        PRIMARY KEY (token_hash),
        KEY idx_account_session_user (user_id),
        KEY idx_account_session_expiry (expires_at),
        CONSTRAINT fk_account_session_user FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;

/* 4. Password security audit trail */
CREATE TABLE password_audit_logs (
    audit_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    target_user_id CHAR(36) NOT NULL,
    actor_user_id CHAR(36) NOT NULL,
    event_type ENUM ('PASSWORD_CHANGED', 'PASSWORD_RESET') NOT NULL,
    created_at DATETIME NOT NULL,
    PRIMARY KEY (audit_id),
    KEY idx_password_audit_target (target_user_id, created_at),
    KEY idx_password_audit_actor (actor_user_id, created_at)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;

/* 5. Verify existing account flags */
SELECT
    must_change_password,
    COUNT(*) AS total_accounts
FROM
    users
GROUP BY
    must_change_password;