USE disupplier_db;

-- ==========================================
-- PHASE E0.1 - ACCOUNT ARCHITECTURE
-- ==========================================
-- 1. Allow platform users without a company
ALTER TABLE users MODIFY COLUMN company_id CHAR(36) NULL DEFAULT NULL;

START TRANSACTION;

-- 2. Rename the existing Administrator role
-- Preserve the existing role ID and user assignments
UPDATE roles
SET
    role_name = 'Company Admin',
    description = 'Administrator responsible for managing users, projects and procurement operations within their own company.'
WHERE
    role_name = 'Administrator';

-- 3. Create the Platform Admin role
INSERT INTO
    roles (role_id, role_name, description)
SELECT
    UUID (),
    'Platform Admin',
    'System-wide administrator responsible for managing all companies, users, projects and platform operations.'
FROM
    DUAL
WHERE
    NOT EXISTS (
        SELECT
            1
        FROM
            roles
        WHERE
            role_name = 'Platform Admin'
    );

COMMIT;

-- 4. Verify the updated roles
SELECT
    role_id,
    role_name,
    description
FROM
    roles
ORDER BY
    role_name;