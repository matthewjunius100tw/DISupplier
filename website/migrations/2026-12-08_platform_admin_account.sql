USE disupplier_db;

-- ==========================================
-- PLATFORM ADMIN DEMO ACCOUNT
-- Date: 2026-12-08
--
-- Purpose:
-- Create the demo Platform Admin account, so that a database
-- built from etl.sql + the migrations can sign in as the
-- system-wide administrator:
--
--   Email:    admin.platform@example.com
--   Password: Demo123!
--
-- A Platform Admin does not belong to a company (company_id NULL).
--
-- Run after:
--   2026-12-07_account_architecture.sql  (Platform Admin role)
--   2026-12-08_password_management.sql   (password columns)
--
-- Safe to run more than once: nothing is created when the
-- account already exists.
-- ==========================================


-- Step 1 - Create the Platform Admin Account

-- Purpose:
-- The password is stored as a scrypt hash of "Demo123!"
-- (the same format as utils/passwords.js).
-- must_change_password = 0 and no temporary password expiry,
-- like the other demo accounts, so it can sign in directly.

INSERT INTO users (
    user_id,
    company_id,
    role_id,
    first_name,
    last_name,
    email,
    password,
    phone,
    is_active,
    must_change_password,
    password_changed_at,
    temporary_password_expires_at
)
SELECT
    UUID(),
    NULL,
    r.role_id,
    'Platform',
    'Admin',
    'admin.platform@example.com',
    'scrypt$607280559c6c2c843a2d324a9a19f021$778520ae0b6392beb87e1b71334d4e1ff2e04678d6ec3c19180c773a4a1ceea342bfcf067f5a995c7567a9f2eba90d5e182f5df2474a60a300d7783255615627',
    NULL,
    1,
    0,
    UTC_TIMESTAMP(),
    NULL
FROM roles r
WHERE r.role_name = 'Platform Admin'
  AND NOT EXISTS (
        SELECT 1
        FROM users u
        WHERE u.email = 'admin.platform@example.com'
  );


-- Step 2 - Verification

-- Expected: one Platform Admin account without a company

SELECT
    u.email,
    r.role_name,
    u.company_id,
    u.is_active,
    u.must_change_password
FROM users u
JOIN roles r
    ON u.role_id = r.role_id
WHERE r.role_name = 'Platform Admin';
