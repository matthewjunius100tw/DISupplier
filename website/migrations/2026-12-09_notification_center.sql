-- DISupplier Notification Center (additive; apply once after the 13 earlier migrations).
-- Local/academic demo: stop application traffic and back up before applying.
USE disupplier_db;
CREATE TABLE notifications (
    notification_id CHAR(36) NOT NULL PRIMARY KEY,
    recipient_user_id CHAR(36) NOT NULL,
    recipient_role VARCHAR(50) NOT NULL,
    recipient_company_id CHAR(36) NULL,
    recipient_supplier_id VARCHAR(8) NULL,
    project_id CHAR(36) NULL,
    po_id CHAR(36) NULL,
    request_id CHAR(36) NULL,
    event_type VARCHAR(40) NOT NULL,
    title VARCHAR(100) NOT NULL,
    message VARCHAR(500) NOT NULL,
    link_path VARCHAR(100) NOT NULL,
    created_at DATETIME(6) NOT NULL,
    read_at DATETIME(6) NULL,
    INDEX idx_notice_recipient_date (recipient_user_id, created_at, notification_id),
    INDEX idx_notice_recipient_unread (recipient_user_id, read_at),
    CONSTRAINT chk_notice_tenant CHECK (recipient_company_id IS NULL OR recipient_supplier_id IS NULL)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='DISupplier Notification Center v1';
