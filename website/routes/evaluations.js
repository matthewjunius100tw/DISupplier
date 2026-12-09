const express = require('express');
const { randomUUID } = require('node:crypto');

const router = express.Router();
const permissions = require('../utils/permissions');
const mysqlPromise = require('mysql2/promise');
const config = require('../config');
const { attachOrderItems } = require('../utils/evaluation-order-items');

const evaluationPool = mysqlPromise.createPool({
    ...config.db,
    waitForConnections: true,
    connectionLimit: 3
});

function isPlatformAdmin(user) {

    return user?.is_platform_admin === true &&
        user.role_name === permissions.PLATFORM_ADMIN &&
        user.company_id === null;

}

function companyScope(user) {

    if (isPlatformAdmin(user)) {

        return {
            sql: '1 = 1',
            params: []
        };

    }

    if (!user?.company_id ||
        !permissions.isCompanyRole(user.role_name)) {

        return {
            sql: '1 = 0',
            params: []
        };

    }

    return {
        sql: 'p.company_id = ?',
        params: [user.company_id]
    };

}

function canManage(user) {

    return Boolean(
        user &&
        permissions.forRole(user.role_name).evaluations.manage
    );

}

function isAdmin(user) {

    return isPlatformAdmin(user) ||
        Boolean(
            user?.company_id &&
            user.role_name === permissions.COMPANY_ADMIN
        );

}

function editableScope(user) {

    const scope = companyScope(user);

    if (!canManage(user)) {

        return {
            sql: '1 = 0',
            params: []
        };

    }

    if (isAdmin(user)) {

        return scope;

    }

    return {
        sql: '(' + scope.sql + ') AND e.evaluated_by = ?',
        params: [...scope.params, user.user_id]
    };

}

// Purchase order pagination settings
const PAGE_SIZE_OPTIONS = [25, 50, 100];
const DEFAULT_PAGE_SIZE = 25;

// Completed purchase orders, with their value and evaluation (if any)
const SELECT_ORDERS = `
    SELECT
        po.purchase_order_id,
        po.po_number,
        DATE_FORMAT(po.order_date, '%d-%m-%Y') AS order_date,
        p.project_name,
        c.company_code,
        sp.supplier_name,

        (
            SELECT COALESCE(SUM(i.ordered_quantity * i.agreed_unit_price), 0)
            FROM purchase_order_items i
            WHERE i.purchase_order_id = po.purchase_order_id
        ) AS order_value,

        e.evaluation_id,
        e.quality_score,
        e.delivery_score,
        e.service_score,
        e.comments,
        e.evaluated_by,
        DATE_FORMAT(e.evaluated_at, '%d-%m-%Y') AS evaluated_at,
        CONCAT(u.first_name, ' ', u.last_name) AS evaluator_name,
        u.company_id AS evaluator_company_id,
        p.company_id AS project_company_id

    FROM purchase_orders po
    JOIN statuses s
        ON po.status_id = s.status_id
    JOIN projects p
        ON po.project_id = p.project_id
    JOIN companies c
        ON p.company_id = c.company_id
    LEFT JOIN suppliers sp
        ON po.supplier_id = sp.supplier_id
    LEFT JOIN supplier_evaluations e
        ON e.purchase_order_id = po.purchase_order_id
    LEFT JOIN users u
        ON e.evaluated_by = u.user_id
`;

// Only completed purchase orders can be evaluated
const COMPLETED_ONLY = "s.status_type = 'Purchase Order' AND s.status_name = 'Completed'";


// Helper: 85.5 -> "85.5", "90.00" -> "90"
function formatScore(value) {
    return String(Math.round(Number(value) * 10) / 10);
}


// Helper: rating label and colour for an overall score (0-100)
function rating(score) {

    if (score >= 85) {
        return { label: 'Excellent', badge: 'bg-success' };
    }

    if (score >= 70) {
        return { label: 'Good', badge: 'bg-primary' };
    }

    if (score >= 50) {
        return { label: 'Fair', badge: 'bg-warning text-dark' };
    }

    return { label: 'Poor', badge: 'bg-danger' };
}


// Helper: display an error message above the tables
function sendError(res, status, message) {

    res.set('HX-Retarget', '#evaluation-message');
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


// Helper: retrieve purchase orders and prepare values for the templates
async function queryOrders(extraSQL, params, user) {

    const [rows] = await router.connection.promise().execute(
        SELECT_ORDERS + extraSQL,
        params
    );

    const scope = companyScope(user);
    await attachOrderItems(router.connection.promise(), rows, scope.sql, scope.params);

    rows.forEach((row) => {

        row.order_value = row.ordered_items.length ? row.ordered_total : '—';

        if (row.evaluation_id) {

            const overall =
                (Number(row.quality_score) + Number(row.delivery_score) +
                 Number(row.service_score)) / 3;

            row.overall_score = formatScore(overall);
            row.rating = rating(overall);

            row.quality_score = formatScore(row.quality_score);
            row.delivery_score = formatScore(row.delivery_score);
            row.service_score = formatScore(row.service_score);

            // Only the person who evaluated, or an Administrator, may change it
            row.can_change = canManage(user) &&
                (isAdmin(user) || row.evaluated_by === user.user_id);

            if (!isPlatformAdmin(user) &&
                row.evaluator_company_id !== null &&
                row.evaluator_company_id !== row.project_company_id) {

                row.evaluator_name = 'Restricted (historical record)';

            }

            delete row.evaluator_company_id;
            delete row.project_company_id;
        }
    });

    return rows;
}


// Helper: projects for the filter dropdown
async function loadProjects(user) {
    const scope = companyScope(user);

    const [rows] = await router.connection.promise().execute(`
        SELECT p.project_id, p.project_name, c.company_code
        FROM projects p
        JOIN companies c ON p.company_id = c.company_id
        WHERE ${scope.sql}
        ORDER BY c.company_code, p.start_date DESC, p.project_name
    `, scope.params);

    return rows;
}


// Helper: supplier performance report (suppliers with at least one evaluation)
async function loadReport(user) {
    const scope = companyScope(user);

    const [rows] = await router.connection.promise().execute(`
        SELECT
            sp.supplier_id,
            sp.supplier_name,
            COUNT(e.evaluation_id) AS evaluation_count,
            AVG(e.quality_score) AS avg_quality,
            AVG(e.delivery_score) AS avg_delivery,
            AVG(e.service_score) AS avg_service,
            AVG((e.quality_score + e.delivery_score + e.service_score) / 3) AS avg_overall
        FROM supplier_evaluations e
        JOIN purchase_orders po
            ON e.purchase_order_id = po.purchase_order_id
        JOIN suppliers sp
            ON po.supplier_id = sp.supplier_id
        JOIN projects p ON po.project_id = p.project_id
        WHERE ${scope.sql}
        GROUP BY sp.supplier_id, sp.supplier_name
        ORDER BY avg_overall DESC, evaluation_count DESC, sp.supplier_name
        LIMIT 10
    `, scope.params);

    return rows.map((row, index) => ({
        rank: index + 1,
        supplier_name: row.supplier_name,
        evaluation_count: Number(row.evaluation_count),
        avg_quality: formatScore(row.avg_quality),
        avg_delivery: formatScore(row.avg_delivery),
        avg_service: formatScore(row.avg_service),
        avg_overall: formatScore(row.avg_overall),
        rating: rating(Number(row.avg_overall))
    }));
}


// Helper: search, filter and paginate completed purchase orders
async function findOrders(query, user) {

    const text = (value) =>
        typeof value === 'string' ? value.trim() : '';

    const keyword = text(query.q);
    const project_id = text(query.project_id);

    const evaluated =
        ['yes', 'no'].includes(query.evaluated) ? query.evaluated : 'all';

    const requestedSize = Number(query.page_size);

    const pageSize =
        PAGE_SIZE_OPTIONS.includes(requestedSize)
            ? requestedSize
            : DEFAULT_PAGE_SIZE;

    const requestedPage = Math.max(parseInt(query.page, 10) || 1, 1);

    const scope = companyScope(user);

    const conditions = [
        COMPLETED_ONLY,
        '(' + scope.sql + ')'
    ];

    const params = [...scope.params];

    // Search by PO number or supplier name
    if (keyword) {
        conditions.push('(po.po_number LIKE ? OR sp.supplier_name LIKE ?)');
        params.push('%' + keyword + '%', '%' + keyword + '%');
    }

    // Filter by project
    if (project_id) {
        conditions.push('po.project_id = ?');
        params.push(project_id);
    }

    // Filter by evaluation status
    if (evaluated === 'yes') {
        conditions.push('e.evaluation_id IS NOT NULL');
    } else if (evaluated === 'no') {
        conditions.push('e.evaluation_id IS NULL');
    }

    const whereSQL = ' WHERE ' + conditions.join(' AND ');

    // Count purchase orders matching the search and filters
    const [countRows] = await router.connection.promise().execute(`
        SELECT COUNT(*) AS total
        FROM purchase_orders po
        JOIN statuses s ON po.status_id = s.status_id
        JOIN projects p ON po.project_id = p.project_id
        LEFT JOIN suppliers sp ON po.supplier_id = sp.supplier_id
        LEFT JOIN supplier_evaluations e ON e.purchase_order_id = po.purchase_order_id
        ${whereSQL}
    `, params);

    const total = Number(countRows[0].total);
    const totalPages = Math.max(Math.ceil(total / pageSize), 1);
    const page = Math.min(requestedPage, totalPages);
    const offset = (page - 1) * pageSize;

    // LIMIT and OFFSET are numbers calculated by us, so they are safe in the SQL
    const rows = await queryOrders(
        whereSQL +
        ' ORDER BY po.order_date DESC, po.po_number' +
        ' LIMIT ' + pageSize + ' OFFSET ' + offset,
        params,
        user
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

        evaluatedOptions: [
            { value: 'all', label: 'All Purchase Orders', selected: evaluated === 'all' },
            { value: 'no', label: 'Not Evaluated', selected: evaluated === 'no' },
            { value: 'yes', label: 'Evaluated', selected: evaluated === 'yes' }
        ],

        total: total.toLocaleString('en-US'),
        page: page,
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


// Helper: read the evaluation form fields (used by CREATE and UPDATE)
function readEvaluationForm(body = {}) {

    const score = (value) =>
        typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;

    return {
        purchase_order_id:
            typeof body.purchase_order_id === 'string' ? body.purchase_order_id.trim() : '',
        quality_score: score(body.quality_score),
        delivery_score: score(body.delivery_score),
        service_score: score(body.service_score),
        comments: typeof body.comments === 'string' ? body.comments.trim() : ''
    };
}


// Helper: validate the evaluation form, returns an error message or null
function validateEvaluation(evaluation) {

    const scores = [
        evaluation.quality_score,
        evaluation.delivery_score,
        evaluation.service_score
    ];

    if (scores.some((s) => !Number.isFinite(s) || s < 0 || s > 100)) {
        return 'Quality, delivery and service scores must be numbers from 0 to 100.';
    }

    if (evaluation.comments.length > 1000) {
        return 'Comments can be at most 1000 characters.';
    }

    return null;
}


// Helper: show a success message and refresh the report and the order table
function sendSuccess(res, message) {

    res.set('HX-Retarget', '#evaluation-message');
    res.set('HX-Reswap', 'innerHTML');

    // Tells #evaluation-report and #evaluation-results to reload themselves
    res.set('HX-Trigger', 'evaluation-changed');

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


// Helper: find one completed purchase order (with its evaluation, if any)
async function findOrder(purchase_order_id, user) {

    const scope = companyScope(user);

    const rows = await queryOrders(
        ' WHERE ' + COMPLETED_ONLY + ' AND po.purchase_order_id = ? AND (' + scope.sql + ')',
        [purchase_order_id, ...scope.params],
        user
    );

    return rows[0] || null;
}


// READ: Supplier Evaluation main page
router.get('/', async (req, res) => {

    try {
        const result = await findOrders(req.query, req.user);

        result.report = await loadReport(req.user);
        result.projects = await loadProjects(req.user);
        result.isPlatformAdmin = isPlatformAdmin(req.user);

        res.render('evaluations/index', result);

    } catch (err) {
        console.error('Error loading supplier evaluations:', err);
        res.status(500).send('Unable to retrieve supplier evaluations.');
    }
});


// READ: Purchase order table for search, filters and pagination
router.get('/list', async (req, res) => {

    try {
        const result = await findOrders(req.query, req.user);
        res.render('evaluations/results', result);

    } catch (err) {
        console.error('Error loading purchase orders:', err);
        sendError(res, 500, 'Unable to retrieve purchase orders.');
    }
});


// READ: Supplier performance report (reloaded after every change)
router.get('/report', async (req, res) => {

    try {
        res.render('evaluations/report', {
            report: await loadReport(req.user),
            isPlatformAdmin: isPlatformAdmin(req.user)
        });

    } catch (err) {
        console.error('Error loading supplier report:', err);
        sendError(res, 500, 'Unable to retrieve the supplier report.');
    }
});


// READ: One purchase order as a row, or as the evaluation form (new / edit)
router.get('/orders/:id/:view', async (req, res) => {

    const view = req.params.view;

    if (!['row', 'new', 'edit'].includes(view)) {
        return res.status(404).send('Page not found.');
    }

    try {
        const order = await findOrder(req.params.id, req.user);

        if (!order) {
            return sendError(res, 404, 'Completed purchase order not found.');
        }

        if (view === 'row') {
            return res.render('evaluations/row', order);
        }

        if (!canManage(req.user)) {

            return sendError(
                res,
                403,
                'You have view-only access to evaluations.'
            );

        }

        if (view === 'new' && order.evaluation_id) {
            return sendError(res, 409, 'This purchase order has already been evaluated.');
        }

        if (view === 'edit' && (!order.evaluation_id || !order.can_change)) {
            return sendError(res, 403, 'Only the evaluator or an Administrator can edit this evaluation.');
        }

        res.render('evaluations/form', order);

    } catch (err) {
        console.error('Error loading purchase order:', err);
        sendError(res, 500, 'Unable to retrieve the purchase order.');
    }
});


// CREATE: Evaluate the supplier of a completed purchase order
router.post('/', async (req, res) => {
    if (!canManage(req.user)) {

        return sendError(
            res,
            403,
            'You have view-only access to evaluations.'
        );

    }

    const evaluation = readEvaluationForm(req.body);

    const error = validateEvaluation(evaluation);
    if (error) {
        return sendError(res, 400, error);
    }

    let connection;

    try {

        const scope = companyScope(req.user);

        connection = await evaluationPool.getConnection();

        await connection.beginTransaction();

        const [orders] = await connection.execute(`
            SELECT po.po_number

            FROM purchase_orders po

            JOIN projects p
                ON po.project_id = p.project_id

            JOIN statuses s
                ON po.status_id = s.status_id

            WHERE po.purchase_order_id = ?
              AND ${COMPLETED_ONLY}
              AND (${scope.sql})

            FOR UPDATE

        `, [
            evaluation.purchase_order_id,
            ...scope.params
        ]);

        if (!orders.length) {

            await connection.rollback();

            return sendError(
                res,
                404,
                'Completed purchase order not found.'
            );

        }

        const order = orders[0];

        await connection.execute(`
            INSERT INTO supplier_evaluations
                (evaluation_id, purchase_order_id, evaluated_by,
                 quality_score, delivery_score, service_score, comments)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `, [
            randomUUID(),
            evaluation.purchase_order_id,
            req.user.user_id,
            evaluation.quality_score,
            evaluation.delivery_score,
            evaluation.service_score,
            evaluation.comments || null
        ]);

        await require('../services/notifications').purchaseOrder(connection, 'evaluation_created', evaluation.purchase_order_id);
        await connection.commit();

        sendSuccess(res, 'Supplier evaluation for ' + order.po_number + ' saved!');

    } catch (err) {

        if (connection) {

            await connection.rollback().catch(() => {});

        }

        // One evaluation per purchase order (UNIQUE purchase_order_id)
        if (err.code === 'ER_DUP_ENTRY') {
            return sendError(res, 409, 'This purchase order has already been evaluated.');
        }

        console.error('Error saving evaluation:', err);
        sendError(res, 500, 'Unable to save the evaluation.');

    } finally {

        if (connection) {

            connection.release();

        }

    }
});


// Helper: find an evaluation and check whether the signed-in user may change it
async function findEditableEvaluation(evaluation_id, user) {
    const scope = companyScope(user);

    const [rows] = await router.connection.promise().execute(`
        SELECT e.evaluation_id, e.evaluated_by, po.po_number
        FROM supplier_evaluations e
        JOIN purchase_orders po ON e.purchase_order_id = po.purchase_order_id
        JOIN projects p
            ON po.project_id = p.project_id

        WHERE e.evaluation_id = ?
          AND (${scope.sql})

    `, [evaluation_id, ...scope.params]);

    if (rows.length === 0) {
        return { error: [404, 'Evaluation not found.'] };
    }

    if (!canManage(user) || (!isAdmin(user) && rows[0].evaluated_by !== user.user_id)) {
        return { error: [403, 'Only the evaluator or an Administrator can change this evaluation.'] };
    }

    return { evaluation: rows[0] };
}


// UPDATE: Change the scores or comments of an evaluation
router.put('/:id', async (req, res) => {
    if (!canManage(req.user)) {

        return sendError(
            res,
            403,
            'You have view-only access to evaluations.'
        );

    }

    const evaluation = readEvaluationForm(req.body);

    const error = validateEvaluation(evaluation);
    if (error) {
        return sendError(res, 400, error);
    }

    try {
        const found = await findEditableEvaluation(req.params.id, req.user);

        if (found.error) {
            return sendError(res, found.error[0], found.error[1]);
        }

        const scope = editableScope(req.user);

        const [result] = await router.connection.promise().execute(`

            UPDATE supplier_evaluations e

            JOIN purchase_orders po
                ON e.purchase_order_id = po.purchase_order_id

            JOIN projects p
                ON po.project_id = p.project_id

            SET e.quality_score = ?,
                e.delivery_score = ?,
                e.service_score = ?,
                e.comments = ?

            WHERE e.evaluation_id = ?
              AND (${scope.sql})
        `, [
            evaluation.quality_score,
            evaluation.delivery_score,
            evaluation.service_score,
            evaluation.comments || null,
            req.params.id,
            ...scope.params
        ]);

        if (!result.affectedRows) {

            return sendError(
                res,
                409,
                'Evaluation not found or changed. Please refresh.'
            );

        }

        sendSuccess(res, 'Evaluation for ' + found.evaluation.po_number + ' updated!');

    } catch (err) {
        console.error('Error updating evaluation:', err);
        sendError(res, 500, 'Unable to update the evaluation.');
    }
});


// DELETE: Remove an evaluation (the purchase order can then be evaluated again)
router.delete('/:id', async (req, res) => {
    if (!canManage(req.user)) {

        return sendError(
            res,
            403,
            'You have view-only access to evaluations.'
        );

    }

    try {
        const found = await findEditableEvaluation(req.params.id, req.user);

        if (found.error) {
            return sendError(res, found.error[0], found.error[1]);
        }

        const scope = editableScope(req.user);

        const [result] = await router.connection.promise().execute(`

            DELETE e

            FROM supplier_evaluations e

            JOIN purchase_orders po
                ON e.purchase_order_id = po.purchase_order_id

            JOIN projects p
                ON po.project_id = p.project_id

            WHERE e.evaluation_id = ?
              AND (${scope.sql})

        `, [
            req.params.id,
            ...scope.params
        ]);

        if (!result.affectedRows) {

            return sendError(
                res,
                404,
                'Evaluation not found.'
            );

        }

        sendSuccess(res, 'Evaluation for ' + found.evaluation.po_number + ' deleted.');

    } catch (err) {
        console.error('Error deleting evaluation:', err);
        sendError(res, 500, 'Unable to delete the evaluation.');
    }
});


module.exports = router;
