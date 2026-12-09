USE disupplier_db;

-- ==========================================
-- SUPPLIER DEMO ACCOUNTS | 2026-12-09
-- Local academic demonstration only. NEVER run on production.
-- Run after password management and supplier account architecture.
-- Requires original ETL cleaned_companies table (500 suppliers).
-- Stop application traffic and back up before running.
-- Login: supplier.<supplier_id>@example.com (lowercase, keep leading zeros)
-- Password: Supplier123!
-- Existing accounts and supplier contact details are never updated.
-- ==========================================

START TRANSACTION;

-- Verify the original demo dataset and account ownership before inserting.
SET @supplier_demo_ready = (
    (SELECT COUNT(*) FROM cleaned_companies) = 500
    AND (SELECT COUNT(*) FROM suppliers) = 500
    AND (SELECT COUNT(*) FROM roles WHERE role_name = 'Supplier') = 1
    AND NOT EXISTS (
        SELECT 1 FROM suppliers s
        LEFT JOIN cleaned_companies c ON c.company_id = s.supplier_id
        WHERE c.company_id IS NULL
           OR NOT (BINARY s.supplier_name <=> BINARY c.name)
           OR NOT (BINARY s.email <=> BINARY c.email)
           OR s.supplier_id NOT REGEXP '^[A-Za-z0-9]{8}$'
           OR s.is_active IS NULL OR s.is_active NOT IN (0, 1)
    )
    AND NOT EXISTS (
        SELECT 1 FROM users u
        JOIN roles r ON r.role_id = u.role_id
        WHERE (r.role_name = 'Supplier' AND
               (u.supplier_id IS NULL OR u.company_id IS NOT NULL))
           OR (r.role_name <> 'Supplier' AND u.supplier_id IS NOT NULL)
    )
);

-- Precomputed scrypt hash, verified with website/utils/passwords.js.
-- Shared hash/password is intentional for LOCAL DEMO ONLY.
-- No INSERT IGNORE: a conflicting unique login causes the insert to fail.
INSERT INTO users (
    user_id, company_id, supplier_id, role_id,
    first_name, last_name, email, password, phone, is_active,
    must_change_password, password_changed_at, temporary_password_expires_at
)
SELECT
    UUID(), NULL, s.supplier_id, r.role_id,
    LEFT(s.supplier_name, 100), 'Supplier',
    CONCAT('supplier.', LOWER(s.supplier_id), '@example.com'),
    'scrypt$42c04aa01de84a1e7f79ab9e81a052f1$5d86b1a702a3b32e730c490ee78dc60d241b1f5cbc00410517fd7e4327f1b539a4f3873ca3c27a2c8c77056420fa948ca0da3c9bab66f46646f127b4ef7efdbd',
    NULL, s.is_active, 0, UTC_TIMESTAMP(), NULL
FROM suppliers s
JOIN roles r ON r.role_name = 'Supplier'
WHERE @supplier_demo_ready = 1
  AND NOT EXISTS (
      SELECT 1 FROM users u WHERE u.supplier_id = s.supplier_id
  );

SET @supplier_demo_created = ROW_COUNT();
COMMIT;

-- Fresh setup: READY, 500 created, 500 total.
-- Repeated run on same original dataset: READY, 0 created, 500 total.
-- SKIPPED means the dataset/ownership guard failed; do not bypass it.
SELECT IF(@supplier_demo_ready = 1, 'READY', 'SKIPPED: original demo dataset or ownership check failed') AS status,
       @supplier_demo_created AS accounts_created,
       COUNT(*) AS total_supplier_accounts
FROM users u
JOIN roles r ON r.role_id = u.role_id
WHERE r.role_name = 'Supplier' AND u.company_id IS NULL AND u.supplier_id IS NOT NULL;

-- Display sample login emails only (never print password hashes).
SELECT u.email, u.supplier_id, u.is_active
FROM users u
JOIN roles r ON r.role_id = u.role_id
WHERE r.role_name = 'Supplier'
ORDER BY u.supplier_id
LIMIT 5;
