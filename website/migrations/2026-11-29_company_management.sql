-- Company Management Database Migration
-- Date: 29 November 2026
-- Purpose: Implement sequential and unique company codes.
USE disupplier_db;

-- Step 1: Add company code column
ALTER TABLE companies
ADD COLUMN company_code CHAR(5) NULL AFTER company_id;

-- Step 2: Assign codes to existing companies
UPDATE companies AS c
JOIN (
    SELECT
        company_id,
        ROW_NUMBER() OVER (
            ORDER BY
                created_at,
                company_id
        ) AS sequence_number
    FROM
        companies
) AS ranked ON c.company_id = ranked.company_id
SET
    c.company_code = CONCAT ('C', LPAD (ranked.sequence_number, 4, '0')),
    c.updated_at = c.updated_at;

-- Step 3: Enforce mandatory and unique company codes
ALTER TABLE companies MODIFY COLUMN company_code CHAR(5) NOT NULL,
ADD CONSTRAINT uq_company_code UNIQUE (company_code);

-- Step 4: Create company code sequence table
CREATE TABLE company_code_sequence (
    sequence_id TINYINT UNSIGNED NOT NULL,
    last_number INT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY (sequence_id),
    CONSTRAINT chk_company_sequence_id CHECK (sequence_id = 1),
    CONSTRAINT chk_company_sequence_limit CHECK (last_number <= 9999)
) ENGINE = InnoDB;

-- Step 5: Initialize company code sequence
INSERT INTO
    company_code_sequence (sequence_id, last_number)
SELECT
    1,
    COALESCE(
        MAX(CAST(SUBSTRING(company_code, 2) AS UNSIGNED)),
        0
    )
FROM
    companies;

-- Step 6: Verify migration results
SELECT
    company_code,
    company_id,
    company_name,
    is_active
FROM
    companies
ORDER BY
    company_code;

SELECT
    *
FROM
    company_code_sequence;