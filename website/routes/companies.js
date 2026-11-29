const express = require('express');
const mysql = require('mysql2/promise');
const { randomUUID } = require('node:crypto');
const config = require('../config');

const router = express.Router();

// Company pagination settings
const PAGE_SIZE_OPTIONS = [25, 50, 100];
const DEFAULT_PAGE_SIZE = 25;

// Shared SELECT: company details and relationship counts
const SELECT_COMPANIES = `
    SELECT
        c.company_id,
        c.company_code,
        c.company_name,
        c.email,
        c.phone,
        c.address,
        c.is_active,

        DATE_FORMAT(
            c.created_at,
            '%d/%m/%Y %H:%i'
        ) AS created_at,

        DATE_FORMAT(
            c.updated_at,
            '%d/%m/%Y %H:%i'
        ) AS updated_at,

        (
            SELECT COUNT(*)
            FROM projects p
            WHERE p.company_id = c.company_id
        ) AS project_count,

        (
            SELECT COUNT(*)
            FROM users u
            WHERE u.company_id = c.company_id
        ) AS user_count

    FROM companies c
`;

// Helper: display an error message
function sendError(res, status, message) {

    res.set('HX-Retarget', '#company-message');
    res.set('HX-Reswap', 'innerHTML');

    return res.status(status).send(`
        <div
            class="alert alert-danger d-flex align-items-center py-2"
            role="alert"
            hx-on:load="
                setTimeout(() => this.remove(), 5000);
            ">

            <i class="bi bi-exclamation-triangle me-2"></i>

            <span class="flex-grow-1">
                ${message}
            </span>

            <button
                type="button"
                class="btn-close ms-3 flex-shrink-0"
                data-bs-dismiss="alert"
                aria-label="Close">
            </button>

        </div>
    `);
}

// Helper: retrieve companies and relationship counts
function queryCompanies(extraSQL, params, callback) {

    router.connection.execute(
        SELECT_COMPANIES + extraSQL,
        params,
        (err, rows) => {

            if (err) {
                return callback(err);
            }

            rows.forEach((row) => {

                row.project_count =
                    Number(row.project_count);

                row.user_count =
                    Number(row.user_count);

                row.usage_count =
                    row.project_count + row.user_count;

            });

            callback(null, rows);
        }
    );
}

// Helper: search, filter and paginate companies
function findCompanies(query, callback) {

    const keyword =
        typeof query.q === 'string'
            ? query.q.trim()
            : '';

    const status =
        ['active', 'inactive'].includes(query.status)
            ? query.status
            : 'all';

    const requestedSize =
        Number(query.page_size);

    const pageSize =
        PAGE_SIZE_OPTIONS.includes(requestedSize)
            ? requestedSize
            : DEFAULT_PAGE_SIZE;

    const requestedPage = Math.max(
        parseInt(query.page, 10) || 1,
        1
    );

    const conditions = [];
    const params = [];

    // Search by company name or company code
    if (keyword) {

        conditions.push(`
            (
                c.company_name LIKE ?
                OR c.company_code LIKE ?
            )
        `);

        params.push(
            '%' + keyword + '%',
            '%' + keyword + '%'
        );
    }

    // Filter by company status
    if (status === 'active') {

        conditions.push('c.is_active = ?');
        params.push(1);

    } else if (status === 'inactive') {

        conditions.push('c.is_active = ?');
        params.push(0);

    }

    const whereSQL =
        conditions.length > 0
            ? ' WHERE ' + conditions.join(' AND ')
            : '';

    // Count companies matching search and filters
    const countSQL = `
        SELECT COUNT(*) AS total
        FROM companies c
        ${whereSQL}
    `;

    router.connection.execute(
        countSQL,
        params,
        (err, countRows) => {

            if (err) {
                return callback(err);
            }

            const total =
                Number(countRows[0].total);

            const totalPages = Math.max(
                Math.ceil(total / pageSize),
                1
            );

            const page = Math.min(
                requestedPage,
                totalPages
            );

            const offset =
                (page - 1) * pageSize;

            const extraSQL =
                whereSQL +
                ' ORDER BY c.company_code' +
                ' LIMIT ' + pageSize +
                ' OFFSET ' + offset;

            queryCompanies(
                extraSQL,
                params,
                (err, rows) => {

                    if (err) {
                        return callback(err);
                    }

                    // Display up to five consecutive pages
                    const visibleCount =
                        Math.min(5, totalPages);

                    const startPage = Math.max(
                        1,
                        Math.min(
                            page - 2,
                            totalPages - visibleCount + 1
                        )
                    );

                    const pages = [];

                    for (
                        let number = startPage;
                        number < startPage + visibleCount;
                        number++
                    ) {

                        pages.push({
                            number: number,
                            active: number === page
                        });

                    }

                    callback(null, {

                        data: rows,

                        keyword: keyword,

                        statusOptions: [
                            {
                                value: 'all',
                                label: 'All Statuses',
                                selected: status === 'all'
                            },
                            {
                                value: 'active',
                                label: 'Active',
                                selected: status === 'active'
                            },
                            {
                                value: 'inactive',
                                label: 'Inactive',
                                selected: status === 'inactive'
                            }
                        ],

                        total: total,
                        page: page,
                        totalPages: totalPages,
                        pageSize: pageSize,

                        pageSizeOptions:
                            PAGE_SIZE_OPTIONS.map(size => ({
                                value: size,
                                selected: size === pageSize
                            })),

                        pages: pages,

                        hasPrevious: page > 1,
                        hasNext: page < totalPages,

                        previousPage: page - 1,
                        nextPage: page + 1,

                        firstPage: 1,
                        lastPage: totalPages,

                        startRecord:
                            total === 0
                                ? 0
                                : offset + 1,

                        endRecord:
                            Math.min(offset + pageSize, total)

                    });

                }
            );

        }
    );
}

// READ: Company Management main page
router.get('/', (req, res) => {

    findCompanies(req.query, (err, result) => {

        if (err) {

            console.error(
                'Error fetching companies:',
                err
            );

            return res.status(500).send(
                'Unable to retrieve companies.'
            );
        }

        res.render('companies/index', result);

    });

});

// READ: Company list for search, filtering and pagination
router.get('/list', (req, res) => {

    findCompanies(req.query, (err, result) => {

        if (err) {

            console.error(
                'Error fetching companies:',
                err
            );

            return sendError(
                res,
                500,
                'Unable to retrieve companies.'
            );
        }

        res.render('companies/results', result);

    });

});

// Helper: read company form fields
function readCompanyForm(body = {}) {

    const text = (value) =>
        typeof value === 'string' ? value.trim() : '';

    return {
        company_name: text(body.company_name),
        email: text(body.email),
        phone: text(body.phone),
        address: text(body.address)
    };
}

// Helper: validate company information
function validateCompany(company) {

    if (!company.company_name ||
        company.company_name.length > 150) {

        return 'Company name is required (maximum 150 characters).';
    }

    if (!company.email ||
        company.email.length > 255 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(company.email)) {

        return 'Please enter a valid email address (maximum 255 characters).';
    }

    if (!company.phone ||
        company.phone.length > 30) {

        return 'Phone number is required (maximum 30 characters).';
    }

    if (!company.address) {

        return 'Company address is required.';
    }

    if (Buffer.byteLength(company.address, 'utf8') > 65535) {

        return 'Company address is too long.';
    }

    return null;
}

// Helper: display success message and refresh company results
function sendSuccess(res, message) {

    res.set('HX-Retarget', '#company-message');
    res.set('HX-Reswap', 'innerHTML');
    res.set('HX-Trigger', 'company-changed');

    return res.send(`
        <div
            class="alert alert-success d-flex align-items-center py-2"
            role="status"
            hx-on:load="
                setTimeout(() => this.remove(), 5000);
            ">

            <i class="bi bi-check-circle me-2"></i>

            <span class="flex-grow-1">
                ${message}
            </span>

            <button
                type="button"
                class="btn-close ms-3 flex-shrink-0"
                data-bs-dismiss="alert"
                aria-label="Close">
            </button>

        </div>
    `);
}

// CREATE: Add new company
router.post('/', async (req, res) => {

    const company = readCompanyForm(req.body);

    const validationError = validateCompany(company);

    if (validationError) {

        return sendError(
            res, 400, validationError
        );
    }

    // Dedicated connection for company creation transaction
    let transactionConnection;
    let transactionStarted = false;

    try {

        transactionConnection =
            await mysql.createConnection(config.db);

        await transactionConnection.beginTransaction();

        transactionStarted = true;

        // Lock company sequence to prevent duplicate allocation
        const [sequenceRows] =
            await transactionConnection.execute(`
                SELECT last_number
                FROM company_code_sequence
                WHERE sequence_id = 1
                FOR UPDATE
            `);

        if (sequenceRows.length === 0) {

            await transactionConnection.rollback();

            transactionStarted = false;

            return sendError(
                res,
                500,
                'Company code sequence is not available.'
            );
        }

        const lastNumber =
            Number(sequenceRows[0].last_number);

        const nextNumber = lastNumber + 1;

        // Prevent company code overflow
        if (nextNumber > 9999) {

            await transactionConnection.rollback();

            transactionStarted = false;

            return sendError(
                res,
                409,
                'Company code numbering has reached its maximum capacity.'
            );
        }

        // Generate internal UUID and company code
        const company_id = randomUUID();

        const company_code =
            'C' + String(nextNumber).padStart(4, '0');

        // Insert new company
        await transactionConnection.execute(`
            INSERT INTO companies (
                company_id,
                company_code,
                company_name,
                email,
                phone,
                address,
                is_active
            )
            VALUES (?, ?, ?, ?, ?, ?, 1)
        `, [
            company_id,
            company_code,
            company.company_name,
            company.email,
            company.phone,
            company.address
        ]);

        // Update company sequence
        await transactionConnection.execute(`
            UPDATE company_code_sequence
            SET last_number = ?
            WHERE sequence_id = 1
        `, [
            nextNumber
        ]);

        // Save both operations together
        await transactionConnection.commit();

        transactionStarted = false;

        return sendSuccess(
            res,
            'Company added successfully! Company Code: ' +
            company_code
        );

    } catch (err) {

        // Roll back unsuccessful company creation
        if (transactionConnection && transactionStarted) {

            try {

                await transactionConnection.rollback();

            } catch (rollbackError) {

                console.error(
                    'Company rollback error:',
                    rollbackError
                );
            }
        }

        if (err.code === 'ER_DUP_ENTRY') {

            if (String(err.sqlMessage || '')
                .includes('uq_company_code')) {

                return sendError(
                    res,
                    409,
                    'Company code conflict. Please contact the administrator.'
                );
            }

            return sendError(
                res,
                409,
                'A company with this email address or identifier already exists.'
            );
        }

        console.error(
            'Error adding company:',
            err
        );

        return sendError(
            res,
            500,
            'Unable to add company.'
        );

    } finally {

        // Close dedicated connection
        if (transactionConnection) {

            try {

                await transactionConnection.end();

            } catch (closeError) {

                console.error(
                    'Error closing company transaction connection:',
                    closeError
                );
            }
        }
    }
});

// READ: Display a company row or edit form
router.get('/:id/:view', (req, res) => {

    const view = req.params.view;

    if (!['row', 'edit'].includes(view)) {

        return res.status(404).send(
            'Page not found.'
        );
    }

    queryCompanies(
        ' WHERE c.company_id = ?',
        [req.params.id],
        (err, data) => {

            if (err) {

                console.error(
                    'Error retrieving company:',
                    err
                );

                return sendError(
                    res,
                    500,
                    'Unable to retrieve company.'
                );
            }

            if (data.length === 0) {

                return sendError(
                    res,
                    404,
                    'Company not found.'
                );
            }

            return res.render(
                'companies/' + view,
                data[0]
            );
        }
    );
});

// Helper: check whether a company exists
async function companyExists(company_id) {

    const [rows] =
        await router.connection.promise().execute(`
            SELECT company_id
            FROM companies
            WHERE company_id = ?
        `, [
            company_id
        ]);

    return rows.length > 0;
}

// UPDATE: Edit company information
router.put('/:id', async (req, res) => {

    const company = readCompanyForm(req.body);

    const validationError = validateCompany(company);

    if (validationError) {

        return sendError(
            res,
            400,
            validationError
        );
    }

    try {

        const [result] =
            await router.connection.promise().execute(`
                UPDATE companies
                SET company_name = ?,
                    email = ?,
                    phone = ?,
                    address = ?
                WHERE company_id = ?
            `, [
                company.company_name,
                company.email,
                company.phone,
                company.address,
                req.params.id
            ]);

        if (result.affectedRows === 0 &&
            !(await companyExists(req.params.id))) {

            return sendError(
                res,
                404,
                'Company not found.'
            );
        }

        return sendSuccess(
            res,
            'Company updated successfully!'
        );

    } catch (err) {

        if (err.code === 'ER_DUP_ENTRY') {

            return sendError(
                res,
                409,
                'This email address is already used by another company.'
            );
        }

        console.error(
            'Error updating company:',
            err
        );

        return sendError(
            res,
            500,
            'Unable to update company.'
        );
    }
});

// UPDATE: Change company Active/Inactive status
router.put('/:id/status', async (req, res) => {

    const requestedStatus =
        req.body && req.body.is_active;

    if (!['0', '1'].includes(String(requestedStatus))) {

        return sendError(
            res,
            400,
            'Invalid company status.'
        );
    }

    const isActive = Number(requestedStatus);

    try {

        const [result] =
            await router.connection.promise().execute(`
                UPDATE companies
                SET is_active = ?
                WHERE company_id = ?
            `, [
                isActive,
                req.params.id
            ]);

        if (result.affectedRows === 0 &&
            !(await companyExists(req.params.id))) {

            return sendError(
                res,
                404,
                'Company not found.'
            );
        }

        return sendSuccess(
            res,
            isActive === 1
                ? 'Company activated successfully!'
                : 'Company deactivated successfully!'
        );

    } catch (err) {

        console.error(
            'Error updating company status:',
            err
        );

        return sendError(
            res,
            500,
            'Unable to update company status.'
        );
    }
});

// DELETE: Only companies without related records
router.delete('/:id', async (req, res) => {

    const company_id = req.params.id;

    try {

        // Check related projects and users
        const [rows] =
            await router.connection.promise().execute(`
                SELECT
                    (
                        SELECT COUNT(*)
                        FROM projects
                        WHERE company_id = ?
                    ) AS project_count,

                    (
                        SELECT COUNT(*)
                        FROM users
                        WHERE company_id = ?
                    ) AS user_count
            `, [
                company_id,
                company_id
            ]);

        const projectCount =
            Number(rows[0].project_count);

        const userCount =
            Number(rows[0].user_count);

        const usageCount =
            projectCount + userCount;

        // Prevent deletion when related records exist
        if (usageCount > 0) {

            return sendError(
                res,
                409,
                'This company has related projects or users. ' +
                'Please deactivate it instead.'
            );
        }

        // Delete company
        const [result] =
            await router.connection.promise().execute(`
                DELETE FROM companies
                WHERE company_id = ?
            `, [
                company_id
            ]);

        if (result.affectedRows === 0) {

            return sendError(
                res,
                404,
                'Company not found.'
            );
        }

        return sendSuccess(
            res,
            'Company deleted successfully!'
        );

    } catch (err) {

        // Additional database foreign key protection
        if (
            err.code === 'ER_ROW_IS_REFERENCED_2' ||
            err.code === 'ER_ROW_IS_REFERENCED'
        ) {

            return sendError(
                res,
                409,
                'This company is referenced by other records. ' +
                'Please deactivate it instead.'
            );
        }

        console.error(
            'Error deleting company:',
            err
        );

        return sendError(
            res,
            500,
            'Unable to delete company.'
        );
    }
});

module.exports = router;