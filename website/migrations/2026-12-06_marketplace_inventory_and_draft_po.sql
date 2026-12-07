USE disupplier_db;

-- ==========================================
-- MARKETPLACE INVENTORY AND DRAFT PURCHASE ORDER MIGRATION
-- Date: 2026-12-06
--
-- Purpose:
-- The Marketplace, Draft Purchase Orders and Purchase Order
-- issuance need database changes that are not created by etl.sql:
--
--   1. supplier_materials.available_quantity (supplier stock,
--      reserved when a Purchase Order is issued)
--   2. listing prices and availability for supplier materials
--      (etl.sql leaves unit_price and is_available empty)
--   3. a Draft Purchase Order has no supplier or agreed price yet,
--      so these columns must allow NULL
--
-- Run after:
--   2026-12-01_delivery_management.sql
--
-- Safe to run more than once: an existing stock column, and
-- listings that already have a price, are left unchanged.
-- ==========================================


-- Step 1 - Add the Supplier Stock Column

-- Purpose:
-- MySQL has no "ADD COLUMN IF NOT EXISTS", so a temporary
-- procedure checks information_schema first.

DROP PROCEDURE IF EXISTS migrate_marketplace_inventory_20261206;

DELIMITER $$

CREATE PROCEDURE migrate_marketplace_inventory_20261206()
BEGIN

    IF NOT EXISTS (

        SELECT 1
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'supplier_materials'
          AND COLUMN_NAME = 'available_quantity'

    ) THEN

        ALTER TABLE supplier_materials
        ADD COLUMN available_quantity DECIMAL(15,3) NOT NULL DEFAULT 0
        AFTER unit_price;

    END IF;

END$$

DELIMITER ;

CALL migrate_marketplace_inventory_20261206();

DROP PROCEDURE IF EXISTS migrate_marketplace_inventory_20261206;


-- Step 2 - Allow Draft Purchase Orders Without a Supplier

-- Purpose:
-- "Proceed to PO" creates a Draft before a supplier is selected,
-- so the supplier, supplier listing and agreed price start empty.
-- They are filled when a supplier is selected in the Marketplace.

ALTER TABLE purchase_orders
MODIFY COLUMN supplier_id VARCHAR(8) NULL;

ALTER TABLE purchase_order_items
MODIFY COLUMN supplier_material_id CHAR(36) NULL,
MODIFY COLUMN agreed_unit_price DECIMAL(15,2) NULL;


-- Step 3 - Populate Listing Prices, Availability and Stock

-- Purpose:
-- Only listings that were never priced (unit_price IS NULL) are
-- filled, using the purchase order history of the same listing:
--
--   unit_price          average agreed unit price
--   is_available        available (1)
--   available_quantity  5 x the largest past order, at least 100

UPDATE supplier_materials sm
JOIN (

    SELECT
        supplier_material_id,
        ROUND(AVG(agreed_unit_price), 2) AS average_price,
        MAX(ordered_quantity) AS largest_order
    FROM purchase_order_items
    WHERE supplier_material_id IS NOT NULL
      AND agreed_unit_price IS NOT NULL
    GROUP BY supplier_material_id

) AS history
    ON history.supplier_material_id = sm.supplier_material_id

SET
    sm.unit_price = history.average_price,
    sm.is_available = COALESCE(sm.is_available, 1),
    sm.available_quantity = GREATEST(
        sm.available_quantity,
        CEIL(history.largest_order * 5),
        100
    )

WHERE sm.unit_price IS NULL;


-- Step 4 - Verification

-- Expected: listings_without_price = 0
--           available_listings = total_listings

SELECT
    COUNT(*) AS total_listings,
    SUM(unit_price IS NULL) AS listings_without_price,
    SUM(is_available = 1) AS available_listings,
    MIN(available_quantity) AS lowest_stock
FROM supplier_materials;

SELECT
    TABLE_NAME AS table_name,
    COLUMN_NAME AS column_name,
    IS_NULLABLE AS allows_null
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND (
        (TABLE_NAME = 'purchase_orders' AND COLUMN_NAME = 'supplier_id')
     OR (TABLE_NAME = 'purchase_order_items' AND COLUMN_NAME IN ('supplier_material_id', 'agreed_unit_price'))
     OR (TABLE_NAME = 'supplier_materials' AND COLUMN_NAME = 'available_quantity')
  )
ORDER BY TABLE_NAME, COLUMN_NAME;
