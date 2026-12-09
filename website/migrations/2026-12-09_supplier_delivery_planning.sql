-- DISupplier J: planned shipment details separate from actual delivery_items.
-- Apply after I2, with server stopped and database backed up.
CREATE TABLE supplier_delivery_plans (
    delivery_id CHAR(36) NOT NULL PRIMARY KEY,
    po_item_id CHAR(36) NOT NULL,
    planned_quantity DECIMAL(15,3) NOT NULL,
    supplier_note VARCHAR(1000) NULL,
    created_by CHAR(36) NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    dispatched_at DATETIME NULL,
    dispatched_on DATE NULL,
    cancelled_at DATETIME NULL,
    CONSTRAINT fk_sdp_delivery FOREIGN KEY (delivery_id) REFERENCES deliveries(delivery_id),
    CONSTRAINT fk_sdp_po_item FOREIGN KEY (po_item_id) REFERENCES purchase_order_items(po_item_id),
    CONSTRAINT chk_sdp_quantity CHECK (planned_quantity > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
