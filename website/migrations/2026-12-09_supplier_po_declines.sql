-- DISupplier I2: supplier decline history and replacement order eligibility.
-- Apply after I1, with the application stopped and database backed up.
-- The installer checks existing schema/constraints before executing these statements.
CREATE TABLE IF NOT EXISTS purchase_order_declines (
    purchase_order_id CHAR(36) NOT NULL,
    declined_by CHAR(36) NOT NULL,
    reason VARCHAR(1000) NOT NULL,
    declined_at DATETIME (6) NOT NULL,
    restored_quantity DECIMAL(15, 3) NOT NULL,
    PRIMARY KEY (purchase_order_id),
    CONSTRAINT fk_po_decline_order FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders (purchase_order_id),
    CONSTRAINT chk_po_decline_restored CHECK (restored_quantity > 0),
    CONSTRAINT chk_po_decline_reason CHECK (CHAR_LENGTH(TRIM(reason)) > 0)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;

-- Store actor ID for audit retention; do not cascade-delete history when a user is removed.
INSERT INTO
    statuses (status_id, status_type, status_name)
SELECT
    UUID (),
    'Purchase Order',
    'Declined'
WHERE
    NOT EXISTS (
        SELECT
            1
        FROM
            statuses
        WHERE
            status_type = 'Purchase Order'
            AND status_name = 'Declined'
    );