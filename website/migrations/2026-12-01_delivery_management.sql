USE disupplier_db;

-- ==========================================
-- DELIVERY MANAGEMENT MIGRATION
-- Date: 2026-12-01
--
-- Purpose:
-- Create the missing delivery_items table
-- and populate historical delivery records
-- from completed Purchase Orders.
-- ==========================================


-- Step 1 - Create Delivery Items Table

-- Purpose:
-- Store delivered, accepted, and rejected
-- quantities for each Purchase Order item.

CREATE TABLE IF NOT EXISTS delivery_items (

    delivery_item_id CHAR(36) PRIMARY KEY,

    delivery_id CHAR(36) NOT NULL,

    po_item_id CHAR(36) NOT NULL,

    delivered_quantity DECIMAL(15,3) NOT NULL,

    accepted_quantity DECIMAL(15,3) NOT NULL,

    rejected_quantity DECIMAL(15,3) NOT NULL,

    notes TEXT,

    CONSTRAINT uq_delivery_po_item
        UNIQUE (delivery_id, po_item_id),

    FOREIGN KEY (delivery_id)
        REFERENCES deliveries(delivery_id),

    FOREIGN KEY (po_item_id)
        REFERENCES purchase_order_items(po_item_id),

    CONSTRAINT chk_delivery_quantities
        CHECK (
            delivered_quantity > 0
            AND accepted_quantity >= 0
            AND rejected_quantity >= 0
            AND accepted_quantity + rejected_quantity
                <= delivered_quantity
        )

) ENGINE=InnoDB
DEFAULT CHARSET=utf8mb4
COLLATE=utf8mb4_0900_ai_ci;


-- Step 2 - Prepare Historical Delivery Migration

-- Purpose:
-- Execute historical delivery population
-- within a transaction and automatically
-- roll back if an error occurs.

DROP PROCEDURE IF EXISTS migrate_historical_deliveries_20261201;

DELIMITER $$

CREATE PROCEDURE migrate_historical_deliveries_20261201()

BEGIN

    DECLARE v_delivered_status_id CHAR(36);

    DECLARE v_status_count INT DEFAULT 0;

    DECLARE v_inserted_deliveries INT DEFAULT 0;

    DECLARE v_inserted_items INT DEFAULT 0;

    DECLARE v_historical_note VARCHAR(255) DEFAULT
        'Simulated historical delivery from completed purchase order';

    DECLARE v_item_note VARCHAR(255) DEFAULT
        'Assumed fully delivered and accepted from historical transaction';


    -- Automatically roll back data changes
    -- if any SQL operation fails.

    DECLARE EXIT HANDLER FOR SQLEXCEPTION

    BEGIN

        ROLLBACK;

        RESIGNAL;

    END;


    START TRANSACTION;


    -- Step 2.1 - Validate Delivery Status

    -- Purpose:
    -- Ensure that exactly one Delivered
    -- status exists in the statuses table.

    SELECT
        COUNT(*),
        MIN(status_id)

    INTO
        v_status_count,
        v_delivered_status_id

    FROM statuses

    WHERE status_type = 'Delivery'

        AND status_name = 'Delivered';


    IF v_status_count <> 1 THEN

        SIGNAL SQLSTATE '45000'

        SET MESSAGE_TEXT =
            'Migration failed: Delivered status is missing or duplicated.';

    END IF;


    -- Step 2.2 - Validate Historical Purchase Orders

    -- Purpose:
    -- Ensure each historical Completed PO
    -- has exactly one Purchase Order item,
    -- a valid PO number, and positive quantity.
    --
    -- Restrict the migration to the original
    -- historical transaction period:
    -- 1950-01-06 to 2025-07-31.

    IF EXISTS (

        SELECT
            po.purchase_order_id

        FROM purchase_orders po

        JOIN statuses ps
            ON po.status_id = ps.status_id

        LEFT JOIN purchase_order_items poi
            ON po.purchase_order_id =
               poi.purchase_order_id

        WHERE ps.status_type = 'Purchase Order'

            AND ps.status_name = 'Completed'

            AND po.order_date BETWEEN
                '1950-01-06' AND '2025-07-31'

        GROUP BY

            po.purchase_order_id,

            po.po_number

        HAVING

            COUNT(poi.po_item_id) <> 1

            OR po.po_number IS NULL

            OR po.po_number NOT LIKE 'PO-%'

            OR CHAR_LENGTH(po.po_number) <= 3

            OR CHAR_LENGTH(po.po_number) > 30

            OR MIN(poi.ordered_quantity) IS NULL

            OR MIN(poi.ordered_quantity) <= 0

    ) THEN

        SIGNAL SQLSTATE '45000'

        SET MESSAGE_TEXT =
            'Migration failed: Invalid historical Purchase Order records.';

    END IF;


    -- Step 3 - Populate Historical Deliveries

    -- Purpose:
    -- Generate one delivery for each historical
    -- Completed Purchase Order that does not
    -- already have a delivery.
    --
    -- Historical data assumptions:
    -- 1. All Completed POs have been delivered.
    -- 2. Delivery number follows the PO number.
    -- 3. Scheduled date uses expected delivery
    --    date or original order date.
    -- 4. Actual arrival and receipt information
    --    remain NULL because they are unknown.

    INSERT INTO deliveries (

        delivery_id,

        purchase_order_id,

        status_id,

        received_by,

        delivery_number,

        scheduled_date,

        actual_arrival_at,

        received_at,

        notes

    )

    SELECT

        UUID(),

        po.purchase_order_id,

        v_delivered_status_id,

        NULL,

        CONCAT(
            'DL-',
            SUBSTRING(po.po_number, 4)
        ),

        COALESCE(
            po.expected_delivery_date,
            po.order_date
        ),

        NULL,

        NULL,

        v_historical_note

    FROM purchase_orders po

    JOIN statuses ps
        ON po.status_id = ps.status_id

    WHERE ps.status_type = 'Purchase Order'

        AND ps.status_name = 'Completed'

        AND po.order_date BETWEEN
            '1950-01-06' AND '2025-07-31'

        AND NOT EXISTS (

            SELECT 1

            FROM deliveries d

            WHERE d.purchase_order_id =
                  po.purchase_order_id

        );


    SET v_inserted_deliveries = ROW_COUNT();


    -- Step 4 - Populate Historical Delivery Items

    -- Purpose:
    -- Transfer ordered quantities into the
    -- delivery_items table.
    --
    -- Assume all historical materials were
    -- fully delivered and accepted without
    -- any rejected quantities.

    INSERT INTO delivery_items (

        delivery_item_id,

        delivery_id,

        po_item_id,

        delivered_quantity,

        accepted_quantity,

        rejected_quantity,

        notes

    )

    SELECT

        UUID(),

        d.delivery_id,

        poi.po_item_id,

        poi.ordered_quantity,

        poi.ordered_quantity,

        0,

        v_item_note

    FROM deliveries d

    JOIN purchase_orders po
        ON d.purchase_order_id =
           po.purchase_order_id

    JOIN purchase_order_items poi
        ON d.purchase_order_id =
           poi.purchase_order_id

    JOIN statuses ps
        ON po.status_id = ps.status_id

    WHERE ps.status_type = 'Purchase Order'

        AND ps.status_name = 'Completed'

        AND po.order_date BETWEEN
            '1950-01-06' AND '2025-07-31'

        AND d.status_id = v_delivered_status_id

        AND d.notes = v_historical_note

        AND d.delivery_number = CONCAT(
            'DL-',
            SUBSTRING(po.po_number, 4)
        )

        AND NOT EXISTS (

            SELECT 1

            FROM delivery_items di

            WHERE di.delivery_id = d.delivery_id

                AND di.po_item_id = poi.po_item_id

        );


    SET v_inserted_items = ROW_COUNT();


    -- Step 5 - Database Integrity Verification


    -- Step 5.1 - Verify Historical Delivery Coverage

    -- Purpose:
    -- Ensure every historical Completed PO
    -- has at least one associated delivery.

    IF EXISTS (

        SELECT 1

        FROM purchase_orders po

        JOIN statuses ps
            ON po.status_id = ps.status_id

        WHERE ps.status_type = 'Purchase Order'

            AND ps.status_name = 'Completed'

            AND po.order_date BETWEEN
                '1950-01-06' AND '2025-07-31'

            AND NOT EXISTS (

                SELECT 1

                FROM deliveries d

                WHERE d.purchase_order_id =
                      po.purchase_order_id

            )

    ) THEN

        SIGNAL SQLSTATE '45000'

        SET MESSAGE_TEXT =
            'Migration failed: Missing historical delivery records.';

    END IF;


    -- Step 5.2 - Verify Delivery Item Completeness

    -- Purpose:
    -- Ensure every simulated historical
    -- delivery has exactly one delivery item.

    IF EXISTS (

        SELECT
            d.delivery_id

        FROM deliveries d

        JOIN purchase_orders po
            ON d.purchase_order_id =
               po.purchase_order_id

        LEFT JOIN delivery_items di
            ON d.delivery_id =
               di.delivery_id

        WHERE d.notes = v_historical_note

            AND po.order_date BETWEEN
                '1950-01-06' AND '2025-07-31'

        GROUP BY d.delivery_id

        HAVING COUNT(di.delivery_item_id) <> 1

    ) THEN

        SIGNAL SQLSTATE '45000'

        SET MESSAGE_TEXT =
            'Migration failed: Incomplete historical delivery items.';

    END IF;


    -- Step 5.3 - Verify Delivery Quantities

    -- Purpose:
    -- Ensure historical delivered and accepted
    -- quantities match the ordered quantity.

    IF EXISTS (

        SELECT 1

        FROM delivery_items di

        JOIN deliveries d
            ON di.delivery_id =
               d.delivery_id

        JOIN purchase_orders po
            ON d.purchase_order_id =
               po.purchase_order_id

        JOIN purchase_order_items poi
            ON di.po_item_id =
               poi.po_item_id

        WHERE d.notes = v_historical_note

            AND po.order_date BETWEEN
                '1950-01-06' AND '2025-07-31'

            AND (

                di.delivered_quantity <>
                    poi.ordered_quantity

                OR di.accepted_quantity <>
                    di.delivered_quantity

                OR di.rejected_quantity <> 0

            )

    ) THEN

        SIGNAL SQLSTATE '45000'

        SET MESSAGE_TEXT =
            'Migration failed: Incorrect historical delivery quantities.';

    END IF;


    -- Step 5.4 - Verify Delivery Relationships

    -- Purpose:
    -- Ensure each delivery item references
    -- an item from the correct Purchase Order.

    IF EXISTS (

        SELECT 1

        FROM delivery_items di

        JOIN deliveries d
            ON di.delivery_id =
               d.delivery_id

        JOIN purchase_order_items poi
            ON di.po_item_id =
               poi.po_item_id

        WHERE d.purchase_order_id <>
              poi.purchase_order_id

    ) THEN

        SIGNAL SQLSTATE '45000'

        SET MESSAGE_TEXT =
            'Migration failed: Incorrect delivery and PO relationships.';

    END IF;


    -- Step 5.5 - Verify Historical Delivery Status

    -- Purpose:
    -- Ensure all simulated historical
    -- deliveries retain Delivered status.

    IF EXISTS (

        SELECT 1

        FROM deliveries d

        JOIN purchase_orders po
            ON d.purchase_order_id =
               po.purchase_order_id

        WHERE d.notes = v_historical_note

            AND po.order_date BETWEEN
                '1950-01-06' AND '2025-07-31'

            AND d.status_id <>
                v_delivered_status_id

    ) THEN

        SIGNAL SQLSTATE '45000'

        SET MESSAGE_TEXT =
            'Migration failed: Incorrect historical delivery status.';

    END IF;


    -- Step 5.6 - Verify Duplicate Historical Deliveries

    -- Purpose:
    -- Ensure no historical Purchase Order
    -- has multiple simulated delivery records.

    IF EXISTS (

        SELECT
            d.purchase_order_id

        FROM deliveries d

        JOIN purchase_orders po
            ON d.purchase_order_id =
               po.purchase_order_id

        WHERE d.notes = v_historical_note

            AND po.order_date BETWEEN
                '1950-01-06' AND '2025-07-31'

        GROUP BY d.purchase_order_id

        HAVING COUNT(*) > 1

    ) THEN

        SIGNAL SQLSTATE '45000'

        SET MESSAGE_TEXT =
            'Migration failed: Duplicate historical deliveries.';

    END IF;


    -- Step 6 - Commit Database Changes

    -- Purpose:
    -- Permanently save the inserted records
    -- after all integrity checks have passed.

    COMMIT;


    -- Display migration results.

    SELECT

        'Delivery migration completed successfully'
            AS migration_status,

        v_inserted_deliveries
            AS inserted_deliveries,

        v_inserted_items
            AS inserted_delivery_items;

END$$

DELIMITER ;


-- Step 7 - Execute Historical Delivery Migration

CALL migrate_historical_deliveries_20261201();


-- Step 8 - Remove Temporary Migration Procedure

-- Purpose:
-- Remove the migration procedure because
-- it is not required by the web application.

DROP PROCEDURE IF EXISTS migrate_historical_deliveries_20261201;


-- Step 9 - Final Database Verification


-- Step 9.1 - Verify Total Records

SELECT

    (SELECT COUNT(*) FROM deliveries)
        AS total_deliveries,

    (SELECT COUNT(*) FROM delivery_items)
        AS total_delivery_items;


-- Step 9.2 - Verify Delivery Status Distribution

SELECT

    s.status_name,

    COUNT(*) AS total_deliveries

FROM deliveries d

JOIN statuses s
    ON d.status_id = s.status_id

WHERE s.status_type = 'Delivery'

GROUP BY s.status_name

ORDER BY s.status_name;


-- Step 9.3 - Verify Simulated Historical Deliveries

SELECT

    COUNT(*) AS historical_deliveries

FROM deliveries

WHERE notes =
    'Simulated historical delivery from completed purchase order';


-- Step 9.4 - Verify Purchase Order Status Distribution

SELECT

    s.status_name,

    COUNT(*) AS total_purchase_orders

FROM purchase_orders po

JOIN statuses s
    ON po.status_id = s.status_id

WHERE s.status_type = 'Purchase Order'

GROUP BY s.status_name

ORDER BY s.status_name;


-- End of Delivery Management Migration