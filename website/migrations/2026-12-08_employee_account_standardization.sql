USE disupplier_db;


/* ==========================================
   EMPLOYEE ACCOUNT STANDARDIZATION

   Purpose:
   Synchronize generated employee names and
   email addresses with actual company codes.

   Preserve:
   - User ID
   - Company ID
   - Role ID
   - Password
   - Account status
   - Historical transaction relationships
========================================== */


DELIMITER $$

CREATE PROCEDURE migrate_employee_account_names()
BEGIN

    DECLARE affected_users INT DEFAULT 0;
    DECLARE temporary_updates INT DEFAULT 0;
    DECLARE final_updates INT DEFAULT 0;
    DECLARE invalid_users INT DEFAULT 0;


    /* Roll back all account changes if an error occurs */

    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN

        ROLLBACK;

        DROP TEMPORARY TABLE IF EXISTS
            tmp_employee_account_mapping;

        RESIGNAL;

    END;


    START TRANSACTION;


    /* ==========================================
       1. PREPARE ACCOUNT MAPPING
    ========================================== */

    CREATE TEMPORARY TABLE tmp_employee_account_mapping (

        user_id CHAR(36) NOT NULL PRIMARY KEY,

        old_email VARCHAR(255) NOT NULL,

        temporary_email VARCHAR(255) NOT NULL UNIQUE,

        new_email VARCHAR(255) NOT NULL UNIQUE,

        new_last_name VARCHAR(100) NOT NULL

    ) ENGINE = InnoDB
      DEFAULT CHARSET = utf8mb4
      COLLATE = utf8mb4_0900_ai_ci;


    INSERT INTO tmp_employee_account_mapping (
        user_id,
        old_email,
        temporary_email,
        new_email,
        new_last_name
    )

    SELECT

        u.user_id,

        u.email,

        CONCAT(
            'rbac-rename-',
            u.user_id,
            '@example.invalid'
        ),

        CONCAT(
            LOWER(u.first_name),
            '.company',
            CAST(
                SUBSTRING(c.company_code, 2)
                AS UNSIGNED
            ),
            '@example.com'
        ),

        CONCAT(
            'Company',
            CAST(
                SUBSTRING(c.company_code, 2)
                AS UNSIGNED
            )
        )

    FROM users u

    JOIN companies c
        ON u.company_id = c.company_id

    WHERE u.email REGEXP
        '^employee[0-9]+[.]company[0-9]+@example[.]com$'

      AND u.first_name REGEXP
        '^Employee[0-9]+$'

      AND c.company_code REGEXP
        '^C[0-9]+$'

      AND (
          u.email <> CONCAT(
              LOWER(u.first_name),
              '.company',
              CAST(
                  SUBSTRING(c.company_code, 2)
                  AS UNSIGNED
              ),
              '@example.com'
          )

          OR u.last_name <> CONCAT(
              'Company',
              CAST(
                  SUBSTRING(c.company_code, 2)
                  AS UNSIGNED
              )
          )
      );


    SELECT COUNT(*)
    INTO affected_users
    FROM tmp_employee_account_mapping;


    /* ==========================================
       2. ASSIGN TEMPORARY UNIQUE EMAILS

       Prevent conflicts caused by existing
       UNIQUE email constraints.
    ========================================== */

    UPDATE users u

    JOIN tmp_employee_account_mapping m
        ON u.user_id = m.user_id

    SET u.email = m.temporary_email

    WHERE u.email = m.old_email;


    SET temporary_updates = ROW_COUNT();


    IF temporary_updates <> affected_users THEN

        SIGNAL SQLSTATE '45000'

        SET MESSAGE_TEXT =
            'Temporary email update count mismatch.';

    END IF;


    /* ==========================================
       3. APPLY STANDARDIZED ACCOUNT NAMES
    ========================================== */

    UPDATE users u

    JOIN tmp_employee_account_mapping m
        ON u.user_id = m.user_id

    SET

        u.email = m.new_email,

        u.last_name = m.new_last_name

    WHERE u.email = m.temporary_email;


    SET final_updates = ROW_COUNT();


    IF final_updates <> affected_users THEN

        SIGNAL SQLSTATE '45000'

        SET MESSAGE_TEXT =
            'Final account update count mismatch.';

    END IF;


    /* ==========================================
       4. VALIDATE ACCOUNT STANDARDIZATION
    ========================================== */

    SELECT COUNT(*)

    INTO invalid_users

    FROM tmp_employee_account_mapping m

    LEFT JOIN users u
        ON m.user_id = u.user_id

    WHERE u.user_id IS NULL

       OR NOT (u.email <=> m.new_email)

       OR NOT (u.last_name <=> m.new_last_name);


    IF invalid_users > 0 THEN

        SIGNAL SQLSTATE '45000'

        SET MESSAGE_TEXT =
            'Account standardization validation failed.';

    END IF;


    /* ==========================================
       5. COMMIT SUCCESSFUL MIGRATION
    ========================================== */

    COMMIT;


    SELECT

        affected_users AS affected_accounts,

        temporary_updates AS temporary_email_updates,

        final_updates AS standardized_accounts,

        invalid_users AS remaining_invalid_accounts;


    DROP TEMPORARY TABLE
        tmp_employee_account_mapping;

END$$

DELIMITER ;


/* ==========================================
   EXECUTE MIGRATION
========================================== */

CALL migrate_employee_account_names();


/* ==========================================
   REMOVE TEMPORARY PROCEDURE
========================================== */

DROP PROCEDURE migrate_employee_account_names;