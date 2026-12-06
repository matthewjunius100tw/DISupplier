-- Purchase Order Numbering and Status History Migration
-- Date: 1 December 2026
-- Purpose: Implement permanent Purchase Order numbering
-- and automatic Purchase Order status history tracking.


USE disupplier_db;


-- Step 1 - Purchase Order Numbering


-- 1.1 Create Purchase Order Sequence Table
-- Purpose: Maintain independent annual numbering
-- sequences for each project.

CREATE TABLE IF NOT EXISTS purchase_order_sequence (

    project_id CHAR(36) NOT NULL,

    po_year SMALLINT UNSIGNED NOT NULL,

    last_number INT UNSIGNED NOT NULL DEFAULT 0,

    PRIMARY KEY (project_id, po_year),

    CONSTRAINT fk_po_sequence_project
        FOREIGN KEY (project_id)
        REFERENCES projects (project_id)
        ON DELETE CASCADE,

    CONSTRAINT chk_po_sequence_limit
        CHECK (last_number <= 99999),

    CONSTRAINT chk_po_sequence_year
        CHECK (po_year BETWEEN 1000 AND 9999)

) ENGINE = InnoDB
DEFAULT CHARSET = utf8mb4
COLLATE = utf8mb4_0900_ai_ci;


-- Step 2 - Purchase Order Status History


-- 2.1 Create Purchase Order Status History Table
-- Purpose: Record Purchase Order status changes and
-- their corresponding timestamps.

CREATE TABLE purchase_order_status_history (

    history_id CHAR(36) NOT NULL,

    purchase_order_id CHAR(36) NOT NULL,

    status_id CHAR(36) NOT NULL,

    changed_at DATETIME(6) NOT NULL,

    PRIMARY KEY (history_id),

    KEY idx_po_history (
        purchase_order_id,
        changed_at
    ),

    CONSTRAINT fk_po_history_order
        FOREIGN KEY (purchase_order_id)
        REFERENCES purchase_orders (purchase_order_id)
        ON DELETE CASCADE,

    CONSTRAINT fk_po_history_status
        FOREIGN KEY (status_id)
        REFERENCES statuses (status_id)

) ENGINE = InnoDB
DEFAULT CHARSET = utf8mb4
COLLATE = utf8mb4_0900_ai_ci;


-- 2.2 Populate Existing Draft Purchase Order History
-- Purpose: Preserve the original creation timestamps
-- of existing Draft Purchase Orders.
-- Historical Completed Purchase Order transition dates
-- are not artificially generated.

SET @previous_timezone = @@session.time_zone;

SET SESSION time_zone = '+00:00';

INSERT INTO purchase_order_status_history (

    history_id,
    purchase_order_id,
    status_id,
    changed_at

)
SELECT

    UUID(),
    po.purchase_order_id,
    po.status_id,
    po.created_at

FROM purchase_orders po

JOIN statuses s
    ON po.status_id = s.status_id

WHERE s.status_type = 'Purchase Order'
    AND s.status_name = 'Draft'
    AND po.created_at IS NOT NULL

    AND NOT EXISTS (

        SELECT 1

        FROM purchase_order_status_history h

        WHERE h.purchase_order_id = po.purchase_order_id
          AND h.status_id = po.status_id

    );

SET SESSION time_zone = @previous_timezone;


-- Step 3 - Automatic Purchase Order History Recording


-- 3.1 Create Automatic Draft History Trigger
-- Purpose: Automatically record the initial Draft
-- status when a Purchase Order is created.

DELIMITER $$

CREATE TRIGGER trg_po_history_after_insert

AFTER INSERT ON purchase_orders

FOR EACH ROW

BEGIN

    IF EXISTS (

        SELECT 1

        FROM statuses

        WHERE status_id = NEW.status_id
          AND status_type = 'Purchase Order'
          AND status_name = 'Draft'

    ) THEN

        INSERT INTO purchase_order_status_history (

            history_id,
            purchase_order_id,
            status_id,
            changed_at

        )
        VALUES (

            UUID(),
            NEW.purchase_order_id,
            NEW.status_id,
            UTC_TIMESTAMP(6)

        );

    END IF;

END$$

DELIMITER ;


-- 3.2 Create Automatic Status Change History Trigger
-- Purpose: Automatically record every subsequent
-- Purchase Order status change.

DELIMITER $$

CREATE TRIGGER trg_po_history_after_update

AFTER UPDATE ON purchase_orders

FOR EACH ROW

BEGIN

    IF OLD.status_id <> NEW.status_id THEN

        INSERT INTO purchase_order_status_history (

            history_id,
            purchase_order_id,
            status_id,
            changed_at

        )
        VALUES (

            UUID(),
            NEW.purchase_order_id,
            NEW.status_id,
            UTC_TIMESTAMP(6)

        );

    END IF;

END$$

DELIMITER ;


-- Step 4 - Database Verification


-- 4.1 Verify Existing Purchase Order Statuses

SELECT
    status_id,
    status_type,
    status_name
FROM statuses
WHERE status_type = 'Purchase Order'
ORDER BY FIELD(
    status_name,
    'Draft',
    'Issued',
    'Confirmed',
    'Completed',
    'Cancelled'
);


-- 4.2 Verify Purchase Order Sequence Table

SHOW CREATE TABLE purchase_order_sequence;


-- 4.3 Verify Purchase Order Status History Table

SHOW CREATE TABLE purchase_order_status_history;


-- 4.4 Verify Automatic Purchase Order History Triggers

SHOW TRIGGERS
WHERE `Table` = 'purchase_orders';


-- 4.5 Verify Purchase Order Numbering Sequences

SELECT
    c.company_code,
    p.project_code,
    p.project_name,
    pos.po_year,
    pos.last_number

FROM purchase_order_sequence pos

JOIN projects p
    ON pos.project_id = p.project_id

JOIN companies c
    ON p.company_id = c.company_id

ORDER BY
    c.company_code,
    p.project_code,
    pos.po_year;


-- 4.6 Verify Purchase Order Status History

SELECT
    h.history_id,
    po.po_number,
    s.status_name,
    h.changed_at AS changed_at_utc

FROM purchase_order_status_history h

JOIN purchase_orders po
    ON h.purchase_order_id = po.purchase_order_id

JOIN statuses s
    ON h.status_id = s.status_id

ORDER BY
    h.changed_at,
    h.history_id;


-- 4.7 Verify Purchase Order Number Uniqueness

SELECT
    COUNT(*) AS total_purchase_orders,
    COUNT(DISTINCT po_number) AS unique_po_numbers
FROM purchase_orders;


-- 4.8 Verify Purchase Order Required Dates

SELECT
    po.po_number,
    MIN(pmr.required_date) AS required_date,
    po.order_date,
    po.expected_delivery_date

FROM purchase_orders po

JOIN purchase_order_items poi
    ON po.purchase_order_id = poi.purchase_order_id

JOIN project_materials_requirements pmr
    ON poi.requirement_id = pmr.requirement_id

WHERE REGEXP_LIKE(
    po.po_number,
    '^PO-[0-9]{4}-C[0-9]{4}-P[0-9]{4}-[0-9]{5}$'
)

GROUP BY
    po.purchase_order_id,
    po.po_number,
    po.order_date,
    po.expected_delivery_date

ORDER BY po.po_number;