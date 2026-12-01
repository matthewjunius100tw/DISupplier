const express = require('express');
const { randomUUID } = require('node:crypto');
const { hashPassword } = require('../utils/passwords');

const router = express.Router();

// User pagination settings
const PAGE_SIZE_OPTIONS = [25, 50, 100];
const DEFAULT_PAGE_SIZE = 25;

// Bootstrap badge colour for each role
const ROLE_BADGES = {
    'Administrator': 'bg-danger',
    'Project Manager': 'bg-primary',
    'Procurement Officer': 'bg-success',
    'Site Engineer': 'bg-warning text-dark'
};

// Shared SELECT: user with company and role, and how many records use the user
const SELECT_USERS = `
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

        DATE_FORMAT(u.created_at, '%d/%m/%Y %H:%i') AS created_at,
        DATE_FORMAT(u.updated_at, '%d/%m/%Y %H:%i') AS updated_at,

        (
            SELECT COUNT(*)
            FROM project_members pm
            WHERE pm.user_id = u.user_id
        ) AS project_count,

        (
            SELECT COUNT(*)
            FROM project_activities pa
            WHERE pa.assigned_to = u.user_id
        ) AS activity_count,

        (
            SELECT COUNT(*)
            FROM purchase_orders po
            WHERE po.created_by = u.user_id
        ) AS order_count

    FROM users u
    JOIN companies c
        ON u.company_id = c.company_id
    JOIN roles r
        ON u.role_id = r.role_id
`;


// Helper: display an error message above the table
function sendError(res, status, message) {

    res.set('HX-Retarget', '#user-message');
    res.set('HX-Reswap', 'innerHTML');

    return res.status(status).send(`
        <div class="alert alert-danger d-flex align-items-center py-2" role="alert"
            hx-on:load="setTimeout(() => this.remove(), 5000);">
            <i class="bi bi-exclamation-triangle me-2"></i>
            <span class="flex-grow-1">${message}</span>
            <button type="button" class="btn-close ms-3 flex-shrink-0"
                data-bs-dismiss="alert" aria-label="Close"></button>
        </div>
    `);
}


// Helper: retrieve users and prepare values for the templates
async function queryUsers(extraSQL, params) {

    const [rows] = await router.connection.promise().execute(
        SELECT_USERS + extraSQL,
        params
    );

    rows.forEach((row) => {

        row.project_count = Number(row.project_count);
        row.activity_count = Number(row.activity_count);
        row.order_count = Number(row.order_count);

        // Records that use this user (used to protect deletion)
        row.usage_count =
            row.project_count + row.activity_count + row.order_count;

        row.full_name = row.first_name + ' ' + row.last_name;
        row.role_badge = ROLE_BADGES[row.role_name] || 'bg-secondary';
    });

    return rows;
}


// Helper: retrieve companies and roles for the dropdown menus
async function loadOptions() {

    const [companies] = await router.connection.promise().query(`
        SELECT company_id, company_code, company_name, is_active
        FROM companies
        ORDER BY company_code
    `);

    const [roles] = await router.connection.promise().query(`
        SELECT role_id, role_name
        FROM roles
        ORDER BY FIELD(role_name, 'Administrator', 'Project Manager',
                       'Procurement Officer', 'Site Engineer'), role_name
    `);

    return { companies: companies, roles: roles };
}


// Helper: search, filter and paginate users
async function findUsers(query) {

    const text = (value) =>
        typeof value === 'string' ? value.trim() : '';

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

    const requestedPage = Math.max(parseInt(query.page, 10) || 1, 1);

    const conditions = [];
    const params = [];

    // Search by name or email
    if (keyword) {
        conditions.push(`
            (
                CONCAT(u.first_name, ' ', u.last_name) LIKE ?
                OR u.email LIKE ?
            )
        `);
        params.push('%' + keyword + '%', '%' + keyword + '%');
    }

    // Filter by company
    if (company_id) {
        conditions.push('u.company_id = ?');
        params.push(company_id);
    }

    // Filter by role
    if (role_id) {
        conditions.push('u.role_id = ?');
        params.push(role_id);
    }

    // Filter by status
    if (status !== 'all') {
        conditions.push('u.is_active = ?');
        params.push(status === 'active' ? 1 : 0);
    }

    const whereSQL =
        conditions.length > 0
            ? ' WHERE ' + conditions.join(' AND ')
            : '';

    // Count users matching the search and filters
    const [countRows] = await router.connection.promise().execute(
        'SELECT COUNT(*) AS total FROM users u' + whereSQL,
        params
    );

    const total = Number(countRows[0].total);
    const totalPages = Math.max(Math.ceil(total / pageSize), 1);
    const page = Math.min(requestedPage, totalPages);
    const offset = (page - 1) * pageSize;

    // LIMIT and OFFSET are numbers calculated by us, so they are safe in the SQL
    const rows = await queryUsers(
        whereSQL +
        ' ORDER BY c.company_code, r.role_name, u.last_name, u.first_name' +
        ' LIMIT ' + pageSize + ' OFFSET ' + offset,
        params
    );

    // Display up to five consecutive page numbers
    const visibleCount = Math.min(5, totalPages);
    const startPage = Math.max(1, Math.min(page - 2, totalPages - visibleCount + 1));
    const pages = [];

    for (let number = startPage; number < startPage + visibleCount; number++) {
        pages.push({ number: number, active: number === page });
    }

    return {
        data: rows,
        keyword: keyword,

        statusOptions: [
            { value: 'all', label: 'All Statuses', selected: status === 'all' },
            { value: 'active', label: 'Active', selected: status === 'active' },
            { value: 'inactive', label: 'Inactive', selected: status === 'inactive' }
        ],

        selectedCompany: company_id,
        selectedRole: role_id,

        total: total,
        page: page,
        totalPages: totalPages,
        pageSize: pageSize,

        pageSizeOptions: PAGE_SIZE_OPTIONS.map((size) => ({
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
    };
}


// Helper: read the user form fields (used by CREATE and UPDATE)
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

        // Passwords are not trimmed: spaces are allowed
        password: typeof body.password === 'string' ? body.password : ''
    };
}


// Helper: validate the user form, returns an error message or null
function validateUser(user, requirePassword) {

    if (!user.first_name || user.first_name.length > 100) {
        return 'First name is required (maximum 100 characters).';
    }

    if (!user.last_name || user.last_name.length > 100) {
        return 'Last name is required (maximum 100 characters).';
    }

    if (!user.email || user.email.length > 255 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user.email)) {
        return 'Please enter a valid email address (maximum 255 characters).';
    }

    if (user.phone.length > 30) {
        return 'Phone number can be at most 30 characters.';
    }

    if (!user.company_id) {
        return 'Please select a company.';
    }

    if (!user.role_id) {
        return 'Please select a role.';
    }

    if (requirePassword &&
        (user.password.length < 8 || user.password.length > 72)) {
        return 'Password must be 8 to 72 characters.';
    }

    return null;
}


// Helper: show a success message and refresh the user table
function sendSuccess(res, message) {

    res.set('HX-Retarget', '#user-message');
    res.set('HX-Reswap', 'innerHTML');

    // Tells #user-results to reload itself (hx-trigger="user-changed from:body")
    res.set('HX-Trigger', 'user-changed');

    return res.send(`
        <div class="alert alert-success d-flex align-items-center py-2" role="status"
            hx-on:load="setTimeout(() => this.remove(), 5000);">
            <i class="bi bi-check-circle me-2"></i>
            <span class="flex-grow-1">${message}</span>
            <button type="button" class="btn-close ms-3 flex-shrink-0"
                data-bs-dismiss="alert" aria-label="Close"></button>
        </div>
    `);
}


// Helper: friendly messages for database errors on CREATE / UPDATE
function sendDatabaseError(res, err, action) {

    if (err.code === 'ER_DUP_ENTRY') {
        return sendError(res, 409, 'This email address is already used by another user.');
    }

    if (err.code === 'ER_NO_REFERENCED_ROW_2') {
        return sendError(res, 400, 'The selected company or role does not exist.');
    }

    console.error('Error ' + action + ' user:', err);
    return sendError(res, 500, 'Unable to ' + action + ' user.');
}


// READ: User Management main page
router.get('/', async (req, res) => {

    try {
        const options = await loadOptions();
        const result = await findUsers(req.query);

        // Only active companies can receive new users
        result.activeCompanies = options.companies.filter((c) => c.is_active);
        result.companies = options.companies;
        result.roles = options.roles;

        res.render('users/index', result);

    } catch (err) {
        console.error('Error fetching users:', err);
        res.status(500).send('Unable to retrieve users.');
    }
});


// READ: User table for search, filters and pagination
router.get('/list', async (req, res) => {

    try {
        const result = await findUsers(req.query);
        res.render('users/results', result);

    } catch (err) {
        console.error('Error fetching users:', err);
        sendError(res, 500, 'Unable to retrieve users.');
    }
});


// CREATE: Add a new user (the password is stored hashed)
router.post('/', async (req, res) => {

    const user = readUserForm(req.body);

    const error = validateUser(user, true);
    if (error) {
        return sendError(res, 400, error);
    }

    try {
        await router.connection.promise().execute(`
            INSERT INTO users
                (user_id, company_id, role_id, first_name, last_name,
                 email, password, phone, is_active)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
        `, [
            randomUUID(),
            user.company_id,
            user.role_id,
            user.first_name,
            user.last_name,
            user.email,
            hashPassword(user.password),
            user.phone || null
        ]);

        sendSuccess(res, 'User ' + user.first_name + ' ' + user.last_name + ' added successfully!');

    } catch (err) {
        sendDatabaseError(res, err, 'add');
    }
});


// READ: One user as a normal row or as an edit form
router.get('/:id/:view', async (req, res) => {

    const view = req.params.view;

    if (!['row', 'edit'].includes(view)) {
        return res.status(404).send('Page not found.');
    }

    try {
        const data = await queryUsers(' WHERE u.user_id = ?', [req.params.id]);

        if (data.length === 0) {
            return sendError(res, 404, 'User not found.');
        }

        const user = data[0];

        if (view === 'edit') {

            const options = await loadOptions();

            // Active companies (plus the user's current one) and all roles,
            // with the current values selected
            user.companies = options.companies
                .filter((c) => c.is_active || c.company_id === user.company_id)
                .map((c) => ({ ...c, selected: c.company_id === user.company_id }));

            user.roles = options.roles.map((r) => ({
                ...r,
                selected: r.role_id === user.role_id
            }));
        }

        res.render('users/' + view, user);

    } catch (err) {
        console.error('Error retrieving user:', err);
        sendError(res, 500, 'Unable to retrieve user.');
    }
});


// UPDATE: Edit user details, company and role (assign role / change permissions)
router.put('/:id', async (req, res) => {

    const user = readUserForm(req.body);

    const error = validateUser(user, false);
    if (error) {
        return sendError(res, 400, error);
    }

    try {
        const [result] = await router.connection.promise().execute(`
            UPDATE users
            SET first_name = ?,
                last_name = ?,
                email = ?,
                phone = ?,
                company_id = ?,
                role_id = ?
            WHERE user_id = ?
        `, [
            user.first_name,
            user.last_name,
            user.email,
            user.phone || null,
            user.company_id,
            user.role_id,
            req.params.id
        ]);

        if (result.affectedRows === 0) {
            return sendError(res, 404, 'User not found.');
        }

        sendSuccess(res, 'User updated successfully!');

    } catch (err) {
        sendDatabaseError(res, err, 'update');
    }
});


// UPDATE: Activate or deactivate a user
router.put('/:id/status', async (req, res) => {

    const requested = req.body && String(req.body.is_active);

    if (!['0', '1'].includes(requested)) {
        return sendError(res, 400, 'Invalid user status.');
    }

    const isActive = Number(requested);

    try {
        const [result] = await router.connection.promise().execute(
            'UPDATE users SET is_active = ? WHERE user_id = ?',
            [isActive, req.params.id]
        );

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
        console.error('Error updating user status:', err);
        sendError(res, 500, 'Unable to update user status.');
    }
});


// DELETE: Only remove users who are not used by projects, activities or orders
router.delete('/:id', async (req, res) => {

    try {
        // Step 1: Check what uses this user
        const data = await queryUsers(' WHERE u.user_id = ?', [req.params.id]);

        if (data.length === 0) {
            return sendError(res, 404, 'User not found.');
        }

        // Step 2: Reject deletion if the user is already in use
        if (data[0].usage_count > 0) {
            return sendError(
                res,
                409,
                'This user belongs to ' + data[0].project_count + ' projects, has ' +
                data[0].activity_count + ' activities and ' + data[0].order_count +
                ' purchase orders. Please deactivate the user instead.'
            );
        }

        // Step 3: Delete the user
        await router.connection.promise().execute(
            'DELETE FROM users WHERE user_id = ?',
            [req.params.id]
        );

        sendSuccess(res, 'User deleted successfully!');

    } catch (err) {

        // Additional database foreign key protection
        // (e.g. deliveries, evaluations or "updated_by" columns)
        if (err.code === 'ER_ROW_IS_REFERENCED_2' || err.code === 'ER_ROW_IS_REFERENCED') {
            return sendError(
                res,
                409,
                'This user is referenced by other records. Please deactivate the user instead.'
            );
        }

        console.error('Error deleting user:', err);
        sendError(res, 500, 'Unable to delete user.');
    }
});


module.exports = router;
