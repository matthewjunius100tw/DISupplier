-- Project Code Database Migration
-- Date: 30 November 2026
-- Purpose: Implement company-specific project numbering.
USE disupplier_db;

-- Step 1: Add project code column
ALTER TABLE projects
ADD COLUMN project_code CHAR(5) NULL AFTER company_id;

-- Step 2: Assign codes to existing projects
UPDATE projects AS p
JOIN (
    SELECT
        project_id,
        ROW_NUMBER() OVER (
            PARTITION BY
                company_id
            ORDER BY
                created_at,
                project_id
        ) AS sequence_number
    FROM
        projects
) AS ranked ON p.project_id = ranked.project_id
SET
    p.project_code = CONCAT ('P', LPAD (ranked.sequence_number, 4, '0')),
    p.updated_at = p.updated_at;

-- Step 3: Enforce mandatory and company-specific unique codes
ALTER TABLE projects MODIFY COLUMN project_code CHAR(5) NOT NULL,
ADD CONSTRAINT uq_company_project_code UNIQUE (company_id, project_code);

-- Step 4: Create company-specific project sequence table
CREATE TABLE project_code_sequence (
    company_id CHAR(36) NOT NULL,
    last_number INT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY (company_id),
    CONSTRAINT fk_project_sequence_company FOREIGN KEY (company_id) REFERENCES companies (company_id) ON DELETE CASCADE,
    CONSTRAINT chk_project_sequence_limit CHECK (last_number <= 9999)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;

-- Step 5: Initialize company-specific project sequences
INSERT INTO
    project_code_sequence (company_id, last_number)
SELECT
    c.company_id,
    COALESCE(
        MAX(CAST(SUBSTRING(p.project_code, 2) AS UNSIGNED)),
        0
    )
FROM
    companies c
    LEFT JOIN projects p ON c.company_id = p.company_id
GROUP BY
    c.company_id;

-- Step 6: Verify existing project codes
SELECT
    c.company_code,
    p.project_code,
    CONCAT (c.company_code, '-', p.project_code) AS project_reference,
    p.project_name
FROM
    projects p
    JOIN companies c ON p.company_id = c.company_id
ORDER BY
    c.company_code,
    p.project_code;

-- Step 7: Verify company-specific project sequences
SELECT
    c.company_code,
    c.company_name,
    pcs.last_number
FROM
    project_code_sequence pcs
    JOIN companies c ON pcs.company_id = c.company_id
ORDER BY
    c.company_code;

-- Step 8: Verify project code uniqueness
SELECT
    company_id,
    project_code,
    COUNT(*) AS total
FROM
    projects
GROUP BY
    company_id,
    project_code
HAVING
    COUNT(*) > 1;