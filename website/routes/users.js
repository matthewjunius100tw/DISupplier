const express = require('express');
const { randomUUID } = require('node:crypto');
const { hashPassword } = require('../utils/passwords');
const permissions = require('../utils/permissions');

const router = express.Router();

const PAGE_SIZE_OPTIONS = [25, 50, 100];
const DEFAULT_PAGE_SIZE = 25;

const ROLE_BADGES = {
    'Platform Admin': 'bg-dark',
    'Company Admin': 'bg-danger',
    'Project Manager': 'bg-primary',
    'Procurement Officer': 'bg-success',
    'Site Engineer': 'bg-warning text-dark'
};


// ==========================================
// COMPANY DATA ISOLATION
// ==========================================

function isPlatformAdmin(user) {
    return user &&
        user.is_platform_admin === true &&
        user.role_name === permissions.PLATFORM_ADMIN;
}


function companyScope(user) {

    if (isPlatformAdmin(user)) {
        return {
            sql: 'u.supplier_id IS NULL',
            params: []
        };
    }

    if (!user || !user.company_id ||
        !permissions.isCompanyRole(user.role_name)) {

        return {
            sql: '1 = 0',
            params: []
        };
    }

    const roles = permissions.COMPANY_ROLES;

    return {
        sql: `
            u.company_id = ?
            AND u.role_id IN (
                SELECT role_id
                FROM roles
                WHERE role_name IN (${roles.map(() => '?').join(', ')})
            )
        `,
        params: [user.company_id, ...roles]
    };
}


// ==========================================
// USER QUERIES
// ==========================================

function selectUsers(actor) {

    // Company users must not see statistics
    // belonging to another company.

    const scoped = !isPlatformAdmin(actor);

    const projectScope = scoped
        ? `AND EXISTS (
                SELECT 1
                FROM projects p
                WHERE p.project_id = pm.project_id
                  AND p.company_id = u.company_id
            )`
        : '';

    const activityScope = scoped
        ? `AND EXISTS (
                SELECT 1
                FROM projects p
                WHERE p.project_id = pa.project_id
                  AND p.company_id = u.company_id
            )`
        : '';

    const orderScope = scoped
        ? `AND EXISTS (
                SELECT 1
                FROM projects p
                WHERE p.project_id = po.project_id
                  AND p.company_id = u.company_id
            )`
        : '';

    return `
        SELECT
            u.user_id,
            u.first_name,
            u.last_name,
            u.email,
            u.phone,
            u.is_active,
            u.company_id,

            c.company_code,
            c.company_name,

            u.role_id,
            r.role_name,

            DATE_FORMAT(
                u.created_at,
                '%d/%m/%Y %H:%i'
            ) AS created_at,

            DATE_FORMAT(
                u.updated_at,
                '%d/%m/%Y %H:%i'
            ) AS updated_at,

            (
                SELECT COUNT(*)
                FROM project_members pm
                WHERE pm.user_id = u.user_id
                ${projectScope}
            ) AS project_count,

            (
                SELECT COUNT(*)
                FROM project_activities pa
                WHERE pa.assigned_to = u.user_id
                ${activityScope}
            ) AS activity_count,

            (
                SELECT COUNT(*)
                FROM purchase_orders po
                WHERE po.created_by = u.user_id
                ${orderScope}
            ) AS order_count

        FROM users u

        LEFT JOIN companies c
            ON u.company_id = c.company_id

        JOIN roles r
            ON u.role_id = r.role_id
    `;
}


async function queryUsers(actor, extraSQL, params) {

    const [rows] = await router.connection.promise().execute(
        selectUsers(actor) + extraSQL,
        params
    );

    rows.forEach((row) => {

        row.project_count = Number(row.project_count);
        row.activity_count = Number(row.activity_count);
        row.order_count = Number(row.order_count);

        row.usage_count =
            row.project_count +
            row.activity_count +
            row.order_count;

        row.full_name =
            row.first_name + ' ' + row.last_name;

        row.role_badge =
            ROLE_BADGES[row.role_name] || 'bg-secondary';

        row.is_platform_account =
            row.role_name === permissions.PLATFORM_ADMIN;

        row.is_self =
            row.user_id === actor.user_id;

        row.can_change_role =
            !row.is_self && !row.is_platform_account;

    });

    return rows;
}


async function findUser(actor, userId) {

    const scope = companyScope(actor);

    const rows = await queryUsers(
        actor,
        ` WHERE u.user_id = ? AND (${scope.sql})`,
        [userId, ...scope.params]
    );

    return rows[0] || null;
}


// ==========================================
// RESPONSE HELPERS
// ==========================================

function sendError(res, status, message) {

    res.set('HX-Retarget', '#user-message');
    res.set('HX-Reswap', 'innerHTML');

    return res.status(status).send(`
        <div class="alert alert-danger d-flex align-items-center py-2"
            role="alert"
            hx-on:load="setTimeout(() => this.remove(), 5000);">

            <i class="bi bi-exclamation-triangle me-2"></i>

            <span class="flex-grow-1">${message}</span>

            <button type="button"
                class="btn-close ms-3 flex-shrink-0"
                data-bs-dismiss="alert"
                aria-label="Close">
            </button>

        </div>
    `);
}


function sendSuccess(res, message) {

    res.set('HX-Retarget', '#user-message');
    res.set('HX-Reswap', 'innerHTML');
    res.set('HX-Trigger', 'user-changed');

    return res.send(`
        <div class="alert alert-success d-flex align-items-center py-2"
            role="status"
            hx-on:load="setTimeout(() => this.remove(), 5000);">

            <i class="bi bi-check-circle me-2"></i>

            <span class="flex-grow-1">${message}</span>

            <button type="button"
                class="btn-close ms-3 flex-shrink-0"
                data-bs-dismiss="alert"
                aria-label="Close">
            </button>

        </div>
    `);
}


function sendDatabaseError(res, err, action) {

    if (err.code === 'ER_DUP_ENTRY') {
        return sendError(
            res,
            409,
            'This email address is already used by another user.'
        );
    }

    if (err.code === 'ER_NO_REFERENCED_ROW_2') {
        return sendError(
            res,
            400,
            'The selected company or role does not exist.'
        );
    }

    if (
        err.code === 'ER_ROW_IS_REFERENCED_2' ||
        err.code === 'ER_ROW_IS_REFERENCED'
    ) {
        return sendError(
            res,
            409,
            'This user is referenced by other records. Please deactivate the user instead.'
        );
    }

    console.error('Error ' + action + ' user:', err);

    return sendError(
        res,
        500,
        'Unable to ' + action + ' user.'
    );
}


// ==========================================
// COMPANY AND ROLE OPTIONS
// ==========================================

async function loadOptions(actor) {

    const platform = isPlatformAdmin(actor);

    const companySQL = `
        SELECT
            company_id,
            company_code,
            company_name,
            is_active
        FROM companies
        ${platform ? '' : 'WHERE company_id = ?'}
        ORDER BY company_code
    `;

    const [companies] =
        await router.connection.promise().execute(
            companySQL,
            platform ? [] : [actor.company_id]
        );

    const allowedRoles = platform
        ? permissions.EVERYONE
        : permissions.COMPANY_ROLES;

    const [roles] =
        await router.connection.promise().execute(`
            SELECT role_id, role_name
            FROM roles
            WHERE role_name IN (
                ${allowedRoles.map(() => '?').join(', ')}
            )
            ORDER BY FIELD(
                role_name,
                'Platform Admin',
                'Company Admin',
                'Project Manager',
                'Procurement Officer',
                'Site Engineer'
            )
        `, allowedRoles);

    return { companies, roles };
}


async function findRole(roleId) {

    const [rows] =
        await router.connection.promise().execute(`
            SELECT role_id, role_name
            FROM roles
            WHERE role_id = ?
        `, [roleId]);

    return rows[0] || null;
}


async function findCompany(companyId) {

    const [rows] =
        await router.connection.promise().execute(`
            SELECT company_id, is_active
            FROM companies
            WHERE company_id = ?
        `, [companyId]);

    return rows[0] || null;
}


// ==========================================
// SEARCH, FILTER AND PAGINATION
// ==========================================

async function findUsers(actor, query = {}) {

    const text = (value) =>
        typeof value === 'string' ? value.trim() : '';

    const platform = isPlatformAdmin(actor);

    const keyword = text(query.q);
    const company_id = text(query.company_id);
    const role_id = text(query.role_id);

    const status =
        ['active', 'inactive'].includes(query.status)
            ? query.status
            : 'all';

    const requestedSize = Number(query.page_size);

    const pageSize =
        PAGE_SIZE_OPTIONS.includes(requestedSize)
            ? requestedSize
            : DEFAULT_PAGE_SIZE;

    const requestedPage =
        Math.max(parseInt(query.page, 10) || 1, 1);


    // Mandatory company scope

    const scope = companyScope(actor);

    const conditions = [`(${scope.sql})`];
    const params = [...scope.params];


    // Search

    if (keyword) {

        conditions.push(`
            (
                CONCAT(u.first_name, ' ', u.last_name) LIKE ?
                OR u.email LIKE ?
            )
        `);

        params.push(
            '%' + keyword + '%',
            '%' + keyword + '%'
        );
    }


    // Only Platform Admin can filter across companies

    if (platform && company_id) {

        conditions.push('u.company_id = ?');
        params.push(company_id);

    }


    if (role_id) {

        conditions.push('u.role_id = ?');
        params.push(role_id);

    }


    if (status !== 'all') {

        conditions.push('u.is_active = ?');
        params.push(status === 'active' ? 1 : 0);

    }


    const whereSQL =
        ' WHERE ' + conditions.join(' AND ');


    // Count matching records

    const [countRows] =
        await router.connection.promise().execute(
            'SELECT COUNT(*) AS total FROM users u' +
            whereSQL,
            params
        );

    const total = Number(countRows[0].total);

    const totalPages =
        Math.max(Math.ceil(total / pageSize), 1);

    const page =
        Math.min(requestedPage, totalPages);

    const offset =
        (page - 1) * pageSize;


    // Retrieve matching records

    const rows = await queryUsers(
        actor,

        whereSQL + `
            ORDER BY
                CASE
                    WHEN u.company_id IS NULL THEN 0
                    ELSE 1
                END,
                c.company_code,
                r.role_name,
                u.last_name,
                u.first_name

            LIMIT ${pageSize}
            OFFSET ${offset}
        `,

        params
    );


    // Five-page pagination window

    const visibleCount =
        Math.min(5, totalPages);

    const startPage =
        Math.max(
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


    return {

        data: rows,

        keyword: keyword,

        isPlatformAdmin: platform,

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

        selectedCompany: platform ? company_id : '',
        selectedRole: role_id,

        total: total,
        page: page,
        totalPages: totalPages,
        pageSize: pageSize,

        pageSizeOptions: PAGE_SIZE_OPTIONS.map(
            (size) => ({
                value: size,
                selected: size === pageSize
            })
        ),

        pages: pages,

        hasPrevious: page > 1,
        hasNext: page < totalPages,

        previousPage: page - 1,
        nextPage: page + 1,
        firstPage: 1,
        lastPage: totalPages,

        startRecord: total === 0 ? 0 : offset + 1,
        endRecord: Math.min(offset + pageSize, total)

    };
}


// ==========================================
// FORM VALIDATION
// ==========================================

function readUserForm(body = {}) {

    const text = (value) =>
        typeof value === 'string' ? value.trim() : '';

    return {

        first_name: text(body.first_name),
        last_name: text(body.last_name),
        email: text(body.email).toLowerCase(),
        phone: text(body.phone),
        company_id: text(body.company_id),
        role_id: text(body.role_id),

        password:
            typeof body.password === 'string'
                ? body.password
                : ''

    };
}


function validateUser(user, requirePassword) {

    if (!user.first_name || user.first_name.length > 100) {
        return 'First name is required (maximum 100 characters).';
    }

    if (!user.last_name || user.last_name.length > 100) {
        return 'Last name is required (maximum 100 characters).';
    }

    if (
        !user.email ||
        user.email.length > 255 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user.email)
    ) {
        return 'Please enter a valid email address.';
    }

    if (user.phone.length > 30) {
        return 'Phone number can be at most 30 characters.';
    }

    if (!user.role_id) {
        return 'Please select a role.';
    }

    if (
        requirePassword &&
        (
            user.password.length < 8 ||
            user.password.length > 72
        )
    ) {
        return 'Password must be 8 to 72 characters.';
    }

    return null;
}


// ==========================================
// READ: USER MANAGEMENT PAGE
// ==========================================

router.get('/', async (req, res) => {

    try {

        const options = await loadOptions(req.user);
        const result = await findUsers(req.user, req.query);

        result.activeCompanies =
            options.companies.filter(
                (c) => Number(c.is_active) === 1
            );

        result.companies = options.companies.map(
            (company) => ({
                ...company,
                selected:
                    company.company_id === result.selectedCompany
            })
        );

        result.roles = options.roles;

        result.filterRoles = options.roles.map(
            (role) => ({
                ...role,
                selected:
                    role.role_id === result.selectedRole
            })
        );

        result.companyName = req.user.company_name;

        res.render('users/index', result);

    } catch (err) {

        console.error('Error fetching users:', err);

        res.status(500).send('Unable to retrieve users.');

    }

});


// ==========================================
// READ: USER TABLE
// ==========================================

router.get('/list', async (req, res) => {

    try {

        const result =
            await findUsers(req.user, req.query);

        res.render('users/results', result);

    } catch (err) {

        console.error('Error fetching users:', err);

        sendError(res, 500, 'Unable to retrieve users.');

    }

});


// ==========================================
// CREATE: NEW USER
// ==========================================

router.post('/', async (req, res) => {

    const user = readUserForm(req.body);

    const error = validateUser(user, true) ||

        require('../utils/account-security')
            .validatePassword(user.password);

    if (error) {
        return sendError(res, 400, error);
    }

    try {

        const role = await findRole(user.role_id);

        if (
            !role ||
            !permissions.EVERYONE.includes(role.role_name)
        ) {
            return sendError(res, 400, 'Invalid role.');
        }


        const platform = isPlatformAdmin(req.user);


        // Company Admin cannot create Platform Admin

        if (
            !platform &&
            role.role_name === permissions.PLATFORM_ADMIN
        ) {
            return sendError(
                res,
                403,
                'You cannot assign the Platform Admin role.'
            );
        }


        // Determine the correct company assignment

        let companyId = null;


        if (role.role_name === permissions.PLATFORM_ADMIN) {

            if (user.company_id) {
                return sendError(
                    res,
                    400,
                    'Platform Admin must not belong to a company.'
                );
            }

        } else if (platform) {

            companyId = user.company_id;

        } else {

            // Never trust a submitted foreign company ID

            if (
                user.company_id &&
                user.company_id !== req.user.company_id
            ) {
                return sendError(
                    res,
                    403,
                    'You cannot create users for another company.'
                );
            }

            companyId = req.user.company_id;

        }


        // Company roles must belong to an active company

        if (permissions.isCompanyRole(role.role_name)) {

            if (!companyId) {
                return sendError(
                    res,
                    400,
                    'Please select a company.'
                );
            }

            const company = await findCompany(companyId);

            if (!company || Number(company.is_active) !== 1) {
                return sendError(
                    res,
                    400,
                    'The selected company does not exist or is inactive.'
                );
            }

        }


        await router.connection.promise().execute(`
            INSERT INTO users (
                user_id,
                company_id,
                role_id,
                first_name,
                last_name,
                email,
                password,
                phone,
                is_active
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
        `, [
            randomUUID(),
            companyId,
            user.role_id,
            user.first_name,
            user.last_name,
            user.email,
            hashPassword(user.password),
            user.phone || null
        ]);

        sendSuccess(res, 'User added successfully!');

    } catch (err) {

        sendDatabaseError(res, err, 'add');

    }

});


// ==========================================
// READ: USER ROW OR EDIT FORM
// ==========================================

router.get('/:id/:view', async (req, res) => {

    const view = req.params.view;

    if (!['row', 'edit'].includes(view)) {
        return res.status(404).send('Page not found.');
    }

    try {

        const user =
            await findUser(req.user, req.params.id);

        if (!user) {
            return sendError(res, 404, 'User not found.');
        }


        if (view === 'edit') {

            const options =
                await loadOptions(req.user);

            user.roles = options.roles
                .filter((role) => {

                    if (!user.can_change_role) {
                        return role.role_id === user.role_id;
                    }

                    return permissions.isCompanyRole(
                        role.role_name
                    );

                })
                .map((role) => ({
                    ...role,
                    selected: role.role_id === user.role_id
                }));

        }

        res.render('users/' + view, user);

    } catch (err) {

        console.error('Error retrieving user:', err);

        sendError(res, 500, 'Unable to retrieve user.');

    }

});


// ==========================================
// UPDATE: USER DETAILS AND ROLE
// ==========================================

router.put('/:id', async (req, res) => {

    const user = readUserForm(req.body);

    const error = validateUser(user, false);

    if (error) {
        return sendError(res, 400, error);
    }

    try {

        const existing =
            await findUser(req.user, req.params.id);

        if (!existing) {
            return sendError(res, 404, 'User not found.');
        }


        // Company assignments are immutable in this form

        if (
            Object.prototype.hasOwnProperty.call(
                req.body || {},
                'company_id'
            ) &&
            (user.company_id || null) !== existing.company_id
        ) {
            return sendError(
                res,
                403,
                'A user cannot be transferred to another company.'
            );
        }


        const role = await findRole(user.role_id);

        if (
            !role ||
            !permissions.EVERYONE.includes(role.role_name)
        ) {
            return sendError(res, 400, 'Invalid role.');
        }


        // Prevent users from changing their own role

        if (
            existing.is_self &&
            user.role_id !== existing.role_id
        ) {
            return sendError(
                res,
                403,
                'You cannot change your own role.'
            );
        }


        // Platform accounts must remain platform accounts

        if (
            existing.is_platform_account &&
            role.role_name !== permissions.PLATFORM_ADMIN
        ) {
            return sendError(
                res,
                403,
                'The role of a Platform Admin account cannot be changed.'
            );
        }


        // Company accounts cannot become platform accounts

        if (
            !existing.is_platform_account &&
            role.role_name === permissions.PLATFORM_ADMIN
        ) {
            return sendError(
                res,
                403,
                'A company account cannot be promoted to Platform Admin.'
            );
        }


        // Apply ownership protection directly to UPDATE

        const scope = companyScope(req.user);

        const [result] =
            await router.connection.promise().execute(`
                UPDATE users u
                SET
                    first_name = ?,
                    last_name = ?,
                    email = ?,
                    phone = ?,
                    role_id = ?
                WHERE u.user_id = ?
                  AND (${scope.sql})
                  AND u.role_id = ?
                  AND (u.company_id <=> ?)
            `, [
                user.first_name,
                user.last_name,
                user.email,
                user.phone || null,
                user.role_id,
                req.params.id,
                ...scope.params,
                existing.role_id,
                existing.company_id
            ]);

        if (result.affectedRows === 0) {
            return sendError(
                res,
                409,
                'User not found or the account has changed. Please refresh.'
            );
        }

        sendSuccess(res, 'User updated successfully!');

    } catch (err) {

        sendDatabaseError(res, err, 'update');

    }

});


// ==========================================
// UPDATE: ACTIVATE OR DEACTIVATE
// ==========================================

router.put('/:id/status', async (req, res) => {

    const requested =
        req.body && String(req.body.is_active);

    if (!['0', '1'].includes(requested)) {
        return sendError(
            res,
            400,
            'Invalid user status.'
        );
    }

    const isActive = Number(requested);


    // Prevent administrators from deactivating themselves

    if (req.params.id === req.user.user_id) {
        return sendError(
            res,
            403,
            'You cannot change your own account status.'
        );
    }

    try {

        const existing =
            await findUser(req.user, req.params.id);

        if (!existing) {
            return sendError(res, 404, 'User not found.');
        }


        if (isActive === 1 && existing.company_id) {

            const company =
                await findCompany(existing.company_id);

            if (!company || Number(company.is_active) !== 1) {
                return sendError(
                    res,
                    400,
                    'Cannot activate a user belonging to an inactive company.'
                );
            }

        }


        const scope = companyScope(req.user);

        const [result] =
            await router.connection.promise().execute(`
                UPDATE users u
                SET is_active = ?
                WHERE u.user_id = ?
                  AND (${scope.sql})
                  AND u.user_id <> ?
            `, [
                isActive,
                req.params.id,
                ...scope.params,
                req.user.user_id
            ]);

        if (result.affectedRows === 0) {
            return sendError(res, 404, 'User not found.');
        }

        sendSuccess(
            res,

            isActive === 1
                ? 'User activated successfully!'
                : 'User deactivated successfully! The user can no longer sign in.'
        );

    } catch (err) {

        sendDatabaseError(res, err, 'update');

    }

});


// ==========================================
// DELETE: USER
// ==========================================

router.delete('/:id', async (req, res) => {

    // Prevent administrators from deleting themselves

    if (req.params.id === req.user.user_id) {
        return sendError(
            res,
            403,
            'You cannot delete your own account.'
        );
    }

    try {

        const existing =
            await findUser(req.user, req.params.id);

        if (!existing) {
            return sendError(res, 404, 'User not found.');
        }


        // Preserve users already referenced by records

        if (existing.usage_count > 0) {

            return sendError(
                res,
                409,
                'This user is used by projects, activities or purchase orders. Please deactivate the user instead.'
            );

        }


        // Enforce ownership again at deletion time

        const scope = companyScope(req.user);

        const [result] =
            await router.connection.promise().execute(`
                DELETE u
                FROM users u
                WHERE u.user_id = ?
                  AND (${scope.sql})
                  AND u.user_id <> ?
            `, [
                req.params.id,
                ...scope.params,
                req.user.user_id
            ]);

        if (result.affectedRows === 0) {
            return sendError(res, 404, 'User not found.');
        }

        sendSuccess(res, 'User deleted successfully!');

    } catch (err) {

        sendDatabaseError(res, err, 'delete');

    }

});


module.exports = router;