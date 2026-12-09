-- DISupplier: supplier account architecture, apply once to existing database.
-- Stop application traffic and back up the database before applying.
USE disupplier_db;

ALTER TABLE users
ADD COLUMN supplier_id VARCHAR(8) DEFAULT NULL AFTER company_id,
ADD CONSTRAINT uq_users_supplier_id UNIQUE (supplier_id),
ADD CONSTRAINT fk_users_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers (supplier_id),
ADD CONSTRAINT chk_users_account_ownership CHECK (
    company_id IS NULL
    OR supplier_id IS NULL
);

INSERT INTO
    roles (role_id, role_name, description)
SELECT
    UUID (),
    'Supplier',
    'One login account for a supplier company.'
WHERE
    NOT EXISTS (
        SELECT
            1
        FROM
            roles
        WHERE
            role_name = 'Supplier'
    );

-- Demo account provisioning is a separate explicit local operation.
-- The original suppliers.email and suppliers.password columns are untouched.