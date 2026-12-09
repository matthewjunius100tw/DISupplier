
const express = require('express');
const { randomInt, randomUUID } = require('node:crypto');
const security = require('../utils/account-security');
const { hashPassword } = require('../utils/passwords');

const router = express.Router();
const permissions = require('../utils/permissions');

router.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (!security.isPlatformAdmin(req.user)) {
        return res.status(403).send('Only Platform Admin can manage suppliers.');
    }
    return security.requireSameOrigin(req, res, next);
});

function catalogScope(user, companyPredicate) {

    if (user?.is_platform_admin === true &&
        user.role_name === permissions.PLATFORM_ADMIN &&
        user.company_id === null) {

        return { sql: '1 = 1', params: [] };

    }

    if (!user?.company_id ||
        !permissions.isCompanyRole(user.role_name)) {

        return { sql: '1 = 0', params: [] };

    }

    return {
        sql: companyPredicate,
        params: [user.company_id]
    };

}

// Supplier pagination settings
const PAGE_SIZE_OPTIONS = [25, 50, 100];
const DEFAULT_PAGE_SIZE = 25;

// Shared SELECT: supplier details and relationship counts
const SELECT_SUPPLIERS = (scope, admin) => `
    SELECT
        s.supplier_id,
        s.supplier_name,
        s.email,
        s.phone,
        s.address,
        s.website,
        s.is_active,
        s.created_at,
        s.updated_at,
        ${admin ? `su.user_id AS account_user_id,
        su.email AS login_email,
        su.is_active AS account_active,` : ''}
        (SELECT COUNT(*) FROM supplier_materials sm
            WHERE sm.supplier_id = s.supplier_id) AS material_count,
        (SELECT COUNT(*) FROM purchase_orders po
            WHERE po.supplier_id = s.supplier_id
              AND (${scope.sql})) AS order_count
    FROM suppliers s
    ${admin ? `LEFT JOIN users su ON su.supplier_id = s.supplier_id
        AND su.role_id = (SELECT role_id FROM roles WHERE role_name = 'Supplier')` : ''}
`;

// Helper: display an error message above the supplier table
function sendError(res, status, message) {
    res.set('HX-Retarget', '#supplier-message');
    res.set('HX-Reswap', 'innerHTML');

    return res.status(status).send(`
        <div class="alert alert-danger alert-dismissible fade show" role="alert">
            <i class="bi bi-exclamation-triangle me-2"></i>
            ${message}
            <button type="button" class="btn-close"
                data-bs-dismiss="alert"></button>
        </div>
    `);
}

// Helper: retrieve suppliers and calculate usage counts
function querySuppliers(user, extraSQL, params, callback) {
    const scope = catalogScope(user, `
        EXISTS (
            SELECT 1
            FROM projects p
            WHERE p.project_id = po.project_id
              AND p.company_id = ?
        )
    `);
    router.connection.execute(
        SELECT_SUPPLIERS(scope, security.isPlatformAdmin(user)) + extraSQL,
        [...scope.params, ...params],
        (err, rows) => {
            if (err) {
                return callback(err);
            }

            rows.forEach((row) => {
                row.material_count = Number(row.material_count);
                row.order_count = Number(row.order_count);
                row.usage_count =
                    row.material_count + row.order_count;
            });

            callback(null, rows);
        }
    );
}

// Helper: search and paginate suppliers
function findSuppliers(query, user, callback) {

    const keyword =
        typeof query.q === 'string' ? query.q.trim() : '';

    const requestedSize = Number(query.page_size);

    const pageSize = PAGE_SIZE_OPTIONS.includes(requestedSize)
        ? requestedSize
        : DEFAULT_PAGE_SIZE;

    const requestedPage = Math.max(
        parseInt(query.page, 10) || 1,
        1
    );

    const conditions = [];
    const params = [];

    // Keyword search by supplier name or supplier ID
    if (keyword) {
        conditions.push(
            '(s.supplier_name LIKE ? OR s.supplier_id LIKE ?)'
        );

        params.push('%' + keyword + '%', '%' + keyword + '%');
    }

    const whereSQL = conditions.length > 0
        ? ' WHERE ' + conditions.join(' AND ')
        : '';

    // Count suppliers matching the current search
    const countSQL = `
        SELECT COUNT(*) AS total
        FROM suppliers s
        ${whereSQL}
    `;

    router.connection.execute(countSQL, params, (err, countRows) => {

        if (err) {
            return callback(err);
        }

        const total = Number(countRows[0].total);

        const totalPages = Math.max(
            Math.ceil(total / pageSize),
            1
        );

        const page = Math.min(requestedPage, totalPages);
        const offset = (page - 1) * pageSize;

        const extraSQL =
            whereSQL +
            ' ORDER BY s.supplier_name, s.supplier_id' +
            ' LIMIT ' + pageSize +
            ' OFFSET ' + offset;

        querySuppliers(user, extraSQL, params, (err, rows) => {

            if (err) {
                return callback(err);
            }

            // Display up to 5 consecutive page numbers
            const visibleCount = Math.min(5, totalPages);

            const startPage = Math.max(
                1,
                Math.min(
                    page - 2,
                    totalPages - visibleCount + 1
                )
            );

            const pages = [];

            for (let number = startPage; number < startPage + visibleCount; number++) {
                pages.push({
                    number: number,
                    active: number === page
                });
            }

            callback(null, {
                data: rows,
                total: total,
                page: page,
                totalPages: totalPages,
                pageSize: pageSize,
                pageSizeOptions: PAGE_SIZE_OPTIONS.map(size => ({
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
                startRecord: total === 0 ? 0 : offset + 1,
                endRecord: Math.min(offset + pageSize, total)
            });
        });
    });
}

// Helper: render a supplier row
function renderRow(res, supplier_id, user) {

    querySuppliers(
        user,
        ' WHERE s.supplier_id = ?',
        [supplier_id],
        (err, data) => {

            if (err) {
                console.error('Error fetching supplier:', err);
                return sendError(
                    res, 500, 'Unable to retrieve supplier.'
                );
            }

            if (data.length === 0) {
                return sendError(res, 404, 'Supplier not found.');
            }

            res.render('suppliers/row', data[0]);
        }
    );
}

// Helper: read supplier form fields
function readSupplierForm(body) {

    const text = (value) =>
        typeof value === 'string' ? value.trim() : '';

    return {
        supplier_name: text(body.supplier_name),
        email: text(body.email),
        phone: text(body.phone),
        address: text(body.address),
        website: text(body.website)
    };
}

// Helper: validate supplier information
function validateSupplier(supplier) {

    if (!supplier.supplier_name ||
        supplier.supplier_name.length > 150) {
        return 'Supplier name is required (maximum 150 characters).';
    }

    if (!supplier.email || supplier.email.length > 255 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supplier.email)) {
        return 'Please enter a valid email address (maximum 255 characters).';
    }

    if (!supplier.phone || supplier.phone.length > 30) {
        return 'Phone number is required (maximum 30 characters).';
    }

    if (!supplier.address) {
        return 'Supplier address is required.';
    }

    if (supplier.website) {
        if (supplier.website.length > 255) {
            return 'Website must not exceed 255 characters.';
        }

        try {
            const url = new URL(supplier.website);

            if (!['http:', 'https:'].includes(url.protocol) ||
                !url.hostname.includes('.')) {
                return 'Please enter a valid website URL.';
            }
        } catch {
            return 'Please enter a valid website URL, including https://.';
        }
    }

    return null;
}

// READ: Supplier Management main page
router.get('/', (req, res) => {

    findSuppliers(req.query, req.user, (err, result) => {

        if (err) {
            console.error('Error fetching suppliers:', err);
            return res.status(500).send(
                'Unable to retrieve suppliers.'
            );
        }

        res.render('suppliers/index', result);
    });
});

// READ: Supplier list for search and pagination
router.get('/list', (req, res) => {

    findSuppliers(req.query, req.user, (err, result) => {

        if (err) {
            console.error('Error fetching suppliers:', err);
            return sendError(
                res, 500, 'Unable to retrieve suppliers.'
            );
        }

        res.render('suppliers/results', result);
    });
});

// CREATE: Supplier and account are created together; no partial registration.
router.post('/', async (req, res) => {
    const body = req.body || {};
    const supplier = readSupplierForm(body);
    const error = validateSupplier(supplier);
    if (error) return sendError(res, 400, error);

    const loginEmail = typeof body.login_email === 'string'
        ? body.login_email.trim().toLowerCase() : '';
    if (!loginEmail || loginEmail.length > 255 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(loginEmail)) {
        return sendError(res, 400, 'Please enter a valid login email.');
    }
    if (typeof body.confirm_password !== 'string') {
        return sendError(res, 400, 'Please confirm the temporary password.');
    }
    const passwordError = security.validatePassword(body.temporary_password, body.confirm_password);
    if (passwordError) return sendError(res, 400, passwordError);

    try {
        const passwordHash = hashPassword(body.temporary_password);
        await security.withTransaction(async connection => {
            const actor = await security.lockAuthenticatedUser(connection, req);
            if (!security.isPlatformAdmin(actor) || Number(actor.must_change_password) === 1) {
                throw security.businessError(403, 'Only Platform Admin can register suppliers.');
            }
            const [roles] = await connection.execute(
                'SELECT role_id FROM roles WHERE role_name = ?', [permissions.SUPPLIER]);
            if (roles.length !== 1) throw security.businessError(503, 'Supplier role is not configured.');
            const [duplicate] = await connection.execute(
                'SELECT user_id FROM users WHERE email = ?', [loginEmail]);
            if (duplicate.length) throw security.businessError(409, 'This login email is already in use.');

            let supplierId;
            for (let attempt = 0; attempt < 5; attempt++) {
                const id = String(randomInt(0, 100000000)).padStart(8, '0');
                try {
                    await connection.execute(`INSERT INTO suppliers
                        (supplier_id, supplier_name, email, phone, address, website)
                        VALUES (?, ?, ?, ?, ?, ?)`,
                        [id, supplier.supplier_name, supplier.email, supplier.phone,
                            supplier.address, supplier.website || null]);
                    supplierId = id;
                    break;
                } catch (e) {
                    if (e.code !== 'ER_DUP_ENTRY') throw e;
                }
            }
            if (!supplierId) throw security.businessError(409, 'Unable to generate a unique supplier ID.');

            await connection.execute(`INSERT INTO users
                (user_id, company_id, supplier_id, role_id, first_name, last_name,
                 email, password, phone, is_active, must_change_password,
                 temporary_password_expires_at)
                VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, 1, 1,
                        DATE_ADD(UTC_TIMESTAMP(), INTERVAL 24 HOUR))`,
                [randomUUID(), supplierId, roles[0].role_id,
                    Array.from(supplier.supplier_name).slice(0, 100).join(''), 'Supplier',
                    loginEmail, passwordHash, supplier.phone]);
        });
        res.set('HX-Trigger', 'supplier-refresh');
        return res.send('<div class="alert alert-success py-2" role="status">Supplier and account added successfully!</div>');
    } catch (error) {
        if (error.httpStatus) return sendError(res, error.httpStatus, error.message);
        if (error.code === 'ER_DUP_ENTRY') return sendError(res, 409, 'Login email or supplier ID is already in use.');
        console.error('Supplier registration failed:', error.code || error.name);
        return sendError(res, 500, 'Unable to create supplier and account.');
    }
});

// READ: One supplier as an edit form or normal row
router.get('/:id/:view', (req, res) => {

    if (req.params.view === 'row') {
        return renderRow(res, req.params.id, req.user);
    }

    if (req.params.view !== 'edit') {
        return res.status(404).send('Page not found.');
    }

    querySuppliers(
        req.user,
        ' WHERE s.supplier_id = ?',
        [req.params.id],
        (err, data) => {

            if (err) {
                console.error('Error fetching supplier:', err);
                return sendError(
                    res, 500, 'Unable to retrieve supplier.'
                );
            }

            if (data.length === 0) {
                return sendError(res, 404, 'Supplier not found.');
            }

            res.render('suppliers/edit', data[0]);
        }
    );
});

// UPDATE: Edit supplier information
router.put('/:id', (req, res) => {

    const supplier = readSupplierForm(req.body);

    const error = validateSupplier(supplier);

    if (error) {
        return sendError(res, 400, error);
    }

    const SQL = `
        UPDATE suppliers
        SET supplier_name = ?,
            email = ?,
            phone = ?,
            address = ?,
            website = ?
        WHERE supplier_id = ?
    `;

    router.connection.execute(
        SQL,
        [
            supplier.supplier_name,
            supplier.email,
            supplier.phone,
            supplier.address,
            supplier.website || null,
            req.params.id
        ],
        (err, result) => {

            if (err) {
                console.error('Error updating supplier:', err);

                return sendError(
                    res, 500, 'Unable to update supplier.'
                );
            }

            if (result.affectedRows === 0) {
                return sendError(res, 404, 'Supplier not found.');
            }

            renderRow(res, req.params.id, req.user);
        }
    );
});

// UPDATE: Supplier status controls catalog availability and sign-in together.
router.put('/:id/status', async (req, res) => {
    try {
        await security.withTransaction(async connection => {
            const actor = await security.lockAuthenticatedUser(connection, req);
            if (!security.isPlatformAdmin(actor) || Number(actor.must_change_password) === 1) {
                throw security.businessError(403, 'Only Platform Admin can manage supplier status.');
            }
            const [rows] = await connection.execute(
                'SELECT is_active FROM suppliers WHERE supplier_id = ? FOR UPDATE', [req.params.id]);
            if (!rows.length) throw security.businessError(404, 'Supplier not found.');
            const active = Number(rows[0].is_active) === 1 ? 0 : 1;
            const [accounts] = await connection.execute(
                'SELECT user_id FROM users WHERE supplier_id = ? FOR UPDATE', [req.params.id]);
            await connection.execute('UPDATE suppliers SET is_active = ? WHERE supplier_id = ?',
                [active, req.params.id]);
            if (accounts.length) {
                await connection.execute('UPDATE users SET is_active = ? WHERE user_id = ?',
                    [active, accounts[0].user_id]);
                await security.revokeUserSessions(connection, accounts[0].user_id);
            }
        });
        return renderRow(res, req.params.id, req.user);
    } catch (error) {
        if (error.httpStatus) return sendError(res, error.httpStatus, error.message);
        console.error('Supplier status failed:', error.code || error.name);
        return sendError(res, 500, 'Unable to update supplier status.');
    }
});

// DELETE: Only suppliers without related records can be removed
router.delete('/:id', (req, res) => {

    const checkSQL = `
        SELECT
            (SELECT COUNT(*) FROM supplier_materials
                WHERE supplier_id = ?)
            +
            (SELECT COUNT(*) FROM purchase_orders
                WHERE supplier_id = ?)
            AS usage_count,
            (SELECT COUNT(*) FROM users WHERE supplier_id = ?) AS account_count
    `;

    router.connection.execute(
        checkSQL,
        [req.params.id, req.params.id, req.params.id],
        (err, data) => {

            if (err) {
                console.error('Error checking supplier relationships:', err);

                return sendError(
                    res, 500,
                    'Unable to check supplier relationships.'
                );
            }

            const usageCount = Number(data[0].usage_count);

            if (Number(data[0].account_count) > 0) {
                return sendError(res, 409, 'This supplier has a login account. Please deactivate it instead.');
            }

            if (usageCount > 0) {
                return sendError(
                    res,
                    409,
                    'This supplier has ' + usageCount +
                    ' related material/order records. Please deactivate it instead.'
                );
            }

            const deleteSQL = `
                DELETE FROM suppliers
                WHERE supplier_id = ?
            `;

            router.connection.execute(
                deleteSQL,
                [req.params.id],
                (err, result) => {

                    if (err) {
                        console.error('Error deleting supplier:', err);

                        if (
                            err.code === 'ER_ROW_IS_REFERENCED_2' ||
                            err.code === 'ER_ROW_IS_REFERENCED'
                        ) {
                            return sendError(
                                res,
                                409,
                                'This supplier is referenced by other records. Please deactivate it instead.'
                            );
                        }

                        return sendError(
                            res, 500, 'Unable to delete supplier.'
                        );
                    }

                    if (result.affectedRows === 0) {
                        return sendError(
                            res, 404, 'Supplier not found.'
                        );
                    }

                    // Notify HTMX to refresh supplier results after deletion
                    res.set('HX-Trigger', 'supplier-deleted');
                    res.send('');
                }
            );
        }
    );
});

module.exports = router;