-- DISupplier H2: material request history and approval.
-- Apply once, after the supplier-account migration. Back up first.
CREATE TABLE material_requests (
  request_id CHAR(36) NOT NULL,
  supplier_id VARCHAR(8) NOT NULL,
  category_id CHAR(36) NOT NULL,
  material_name VARCHAR(150) NOT NULL,
  unit VARCHAR(30) NOT NULL,
  specification VARCHAR(255) NULL,
  status ENUM ('Pending', 'Approved', 'Rejected', 'Withdrawn') NOT NULL DEFAULT 'Pending',
  approved_material_id VARCHAR(8) NULL,
  review_note VARCHAR(500) NULL,
  reviewed_by CHAR(36) NULL,
  submitted_at DATETIME NOT NULL,
  resolved_at DATETIME NULL,
  PRIMARY KEY (request_id),
  KEY idx_mr_supplier_status (supplier_id, status, submitted_at),
  KEY idx_mr_status_date (status, submitted_at),
  CONSTRAINT fk_mr_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers (supplier_id),
  CONSTRAINT fk_mr_category FOREIGN KEY (category_id) REFERENCES material_categories (category_id),
  CONSTRAINT fk_mr_material FOREIGN KEY (approved_material_id) REFERENCES materials (material_id),
  CONSTRAINT chk_mr_resolution CHECK (
    (
      status = 'Pending'
      AND resolved_at IS NULL
      AND reviewed_by IS NULL
      AND approved_material_id IS NULL
    )
    OR (
      status = 'Withdrawn'
      AND resolved_at IS NOT NULL
      AND reviewed_by IS NULL
      AND approved_material_id IS NULL
    )
    OR (
      status = 'Rejected'
      AND resolved_at IS NOT NULL
      AND reviewed_by IS NOT NULL
      AND approved_material_id IS NULL
      AND review_note IS NOT NULL
    )
    OR (
      status = 'Approved'
      AND resolved_at IS NOT NULL
      AND reviewed_by IS NOT NULL
      AND approved_material_id IS NOT NULL
    )
  )
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;