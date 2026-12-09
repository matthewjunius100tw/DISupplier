const express = require('express');
const { randomUUID } = require('node:crypto');
const mysqlPromise = require('mysql2/promise');
const config = require('../config');
const auth = require('../utils/auth');
const permissions = require('../utils/permissions');
const planning = require('../services/supplier-delivery-planning');

function companyScope(user) {

    if (user?.is_platform_admin === true &&
        user.role_name === permissions.PLATFORM_ADMIN &&
        user.company_id === null) {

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

const router = express.Router();

// Dedicated database connections for the delivery transaction
// (the same approach as the purchase order routes)
const receivingPool = mysqlPromise.createPool({
    ...config.db,
    waitForConnections: true,
    connectionLimit: 3
});

// Purchase order pagination settings
const PAGE_SIZE_OPTIONS = [25, 50, 100];
const DEFAULT_PAGE_SIZE = 25;

// Purchase order statuses shown on this page
//   Issued    = sent to the supplier, waiting for the supplier to confirm
//   Confirmed = confirmed by the supplier, waiting for the delivery
//   Completed = everything has been received
const STATUS_FILTERS = {
    open: { label: 'Awaiting Delivery', statuses: ['Issued', 'Confirmed'] },
    Issued: { label: 'Waiting for Confirmation', statuses: ['Issued'] },
    Confirmed: { label: 'Confirmed (All)', statuses: ['Confirmed'] },
    Completed: { label: 'Completed', statuses: ['Completed'] }
};

const STATUS_BADGES = {
    Issued: 'bg-primary',
    Confirmed: 'bg-info text-dark',
    Completed: 'bg-success'
};

// Purchase orders with their project and supplier
const SELECT_ORDERS = `
    SELECT
        po.purchase_order_id,
        po.po_number,
        DATE_FORMAT(po.order_date, '%Y-%m-%d') AS order_date,
        DATE_FORMAT(po.expected_delivery_date, '%Y-%m-%d') AS expected_delivery_date,
        po.expected_delivery_date < CURDATE() AS is_past_due,
        s.status_name,
        p.project_name,
        CONCAT(c.company_code, '-', p.project_code) AS project_reference,
        sp.supplier_name,
        EXISTS (
            SELECT 1 FROM supplier_evaluations e
            WHERE e.purchase_order_id = po.purchase_order_id
        ) AS is_evaluated

    FROM purchase_orders po
    JOIN statuses s
        ON po.status_id = s.status_id
    JOIN projects p
        ON po.project_id = p.project_id
    JOIN companies c
        ON p.company_id = c.company_id
    LEFT JOIN suppliers sp
        ON po.supplier_id = sp.supplier_id
`;


// Helper: 1200.5 -> "1,200.5"
function formatQuantity(value) {
    return Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: 3 });
}


// Helper: display an error message above the table (or inside a form)
function sendError(res, status, message, target = '#receiving-message') {

    res.set('HX-Retarget', target);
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


// Helper: show a success message and refresh the summary and the order table
function sendSuccess(res, message) {

    res.set('HX-Retarget', '#receiving-message');
    res.set('HX-Reswap', 'innerHTML');

    // Tells #receiving-summary and #receiving-results to reload themselves
    res.set('HX-Trigger', 'receiving-changed');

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


// Helper: items (with quantities received so far) and delivery history
// for the purchase orders shown on the page
async function addDetails(orders, user) {

    if (orders.length === 0) {
        return orders;
    }

    const db = router.connection.promise();
    const ids = orders.map((order) => order.purchase_order_id);
    const placeholders = ids.map(() => '?').join(', ');
    const scope = companyScope(user);

    // Items: ordered quantity, and accepted / rejected quantity from all deliveries
    const [items] = await db.execute(`
        SELECT
            i.po_item_id,
            i.purchase_order_id,
            m.material_name,
            m.unit,
            i.ordered_quantity,
            COALESCE(SUM(di.accepted_quantity), 0) AS accepted_quantity,
            COALESCE(SUM(di.rejected_quantity), 0) AS rejected_quantity
        FROM purchase_order_items i
        JOIN purchase_orders po
            ON i.purchase_order_id = po.purchase_order_id
        JOIN projects p
            ON po.project_id = p.project_id
        JOIN project_materials_requirements r
            ON i.requirement_id = r.requirement_id
        JOIN project_activities pa
            ON r.activity_id = pa.activity_id
           AND pa.project_id = po.project_id
        JOIN materials m
            ON r.material_id = m.material_id
        LEFT JOIN delivery_items di
            ON di.po_item_id = i.po_item_id
           AND EXISTS (
               SELECT 1
               FROM deliveries dd
               WHERE dd.delivery_id = di.delivery_id
                 AND dd.purchase_order_id = i.purchase_order_id
           )
        WHERE i.purchase_order_id IN (${placeholders})
          AND (${scope.sql})
        GROUP BY i.po_item_id, i.purchase_order_id, m.material_name, m.unit, i.ordered_quantity
        ORDER BY m.material_name
    `, [...ids, ...scope.params]);

    // Delivery history, oldest first
    const [deliveries] = await db.execute(`
        SELECT
            d.delivery_id,
            d.purchase_order_id,
            d.delivery_number,
            d.received_by,
            DATE_FORMAT(d.actual_arrival_at, '%d/%m/%Y') AS arrival_date,
            DATE_FORMAT(d.scheduled_date, '%d/%m/%Y') AS planned_date,
            DATE_FORMAT(sp.dispatched_on, '%d/%m/%Y') AS dispatched_date,
            DATE_FORMAT(sp.dispatched_on, '%Y-%m-%d') AS dispatch_iso,
            sp.supplier_note,
            sp.po_item_id AS planned_item_id,
            sp.planned_quantity,
            ds.status_name,
            CONCAT(u.first_name, ' ', u.last_name) AS received_by_name,
            d.notes,
            COUNT(di.delivery_item_id) AS actual_item_count,
            COALESCE(SUM(di.delivered_quantity), 0) AS delivered_quantity,
            COALESCE(SUM(di.accepted_quantity), 0) AS accepted_quantity,
            COALESCE(SUM(di.rejected_quantity), 0) AS rejected_quantity
        FROM deliveries d
        JOIN purchase_orders po
            ON d.purchase_order_id = po.purchase_order_id
        JOIN projects p
            ON po.project_id = p.project_id
        JOIN statuses ds
            ON d.status_id = ds.status_id
        LEFT JOIN supplier_delivery_plans sp ON sp.delivery_id = d.delivery_id
        LEFT JOIN users u
            ON d.received_by = u.user_id
           AND (${user?.is_platform_admin === true && user.role_name === permissions.PLATFORM_ADMIN && user.company_id === null ? '1 = 1' : 'u.company_id = p.company_id OR u.company_id IS NULL'})
        LEFT JOIN delivery_items di
            ON di.delivery_id = d.delivery_id
           AND EXISTS (
               SELECT 1
               FROM purchase_order_items ii
               WHERE ii.po_item_id = di.po_item_id
                 AND ii.purchase_order_id = d.purchase_order_id
           )
        WHERE d.purchase_order_id IN (${placeholders})
          AND (${scope.sql})
        GROUP BY d.delivery_id, d.purchase_order_id, d.delivery_number, d.received_by, arrival_date,
            ds.status_name, received_by_name, d.notes, d.created_at, planned_date, dispatched_date, dispatch_iso, sp.supplier_note, sp.po_item_id, sp.planned_quantity
        ORDER BY d.created_at, d.delivery_number
    `, [...ids, ...scope.params]);

    orders.forEach((order) => {

        order.items = items
            .filter((item) => item.purchase_order_id === order.purchase_order_id)
            .map((item) => {

                const ordered = Number(item.ordered_quantity);
                const accepted = Number(item.accepted_quantity);

                return {
                    po_item_id: item.po_item_id,
                    material_name: item.material_name,
                    unit: item.unit,
                    ordered: ordered,
                    accepted: accepted,
                    remaining: Math.max(ordered - accepted, 0),
                    ordered_text: formatQuantity(ordered),
                    accepted_text: formatQuantity(accepted),
                    rejected_text: formatQuantity(item.rejected_quantity),
                    remaining_text: formatQuantity(Math.max(ordered - accepted, 0)),
                    remaining_input: String(Number(Math.max(ordered - accepted, 0).toFixed(3))),
                    is_open: ordered - accepted > 0,
                    has_rejected: Number(item.rejected_quantity) > 0
                };
            });

        const orderDeliveries = deliveries
            .filter((delivery) => delivery.purchase_order_id === order.purchase_order_id);

        order.deliveries = orderDeliveries
            .map((delivery, index) => ({
                delivery_id: delivery.delivery_id,
                delivery_number: delivery.delivery_number,
                arrival_date: delivery.arrival_date,
                planned_date: delivery.planned_date,
                dispatched_date: delivery.dispatched_date,
                supplier_note: delivery.supplier_note,
                has_actual_items: Number(delivery.actual_item_count) > 0,
                delivered_text: formatQuantity(delivery.delivered_quantity),
                planned_text: delivery.planned_quantity == null ? null : formatQuantity(delivery.planned_quantity),
                status_name: delivery.status_name,
                received_by_name: delivery.received_by_name || '-',
                notes: delivery.notes,
                accepted_text: formatQuantity(delivery.accepted_quantity),
                rejected_text: formatQuantity(delivery.rejected_quantity),
                has_rejected: Number(delivery.rejected_quantity) > 0,

                // Only the latest delivery can be undone, by the person who recorded it or an
                // Administrator, and not after the supplier has been evaluated.
                // Historical deliveries (no "received by") cannot be undone.
                can_undo: permissions.forRole(user?.role_name).receiving.undoDelivery &&
                    index === orderDeliveries.length - 1 &&
                    Boolean(delivery.received_by) &&
                    !order.is_evaluated &&
                    Boolean(user) &&
                    (user.is_admin || delivery.received_by === user.user_id)
            }));

        // Progress = accepted quantity / ordered quantity (all items)
        const ordered = order.items.reduce((sum, item) => sum + item.ordered, 0);
        const accepted = order.items.reduce((sum, item) => sum + Math.min(item.accepted, item.ordered), 0);

        order.progress = ordered > 0 ? Math.round((accepted / ordered) * 100) : 0;
        order.expected_delivery_display = order.expected_delivery_date ? order.expected_delivery_date.split('-').reverse().join('/') : null;
        order.status_badge = STATUS_BADGES[order.status_name] || 'bg-secondary';
        order.is_issued = order.status_name === 'Issued';
        order.is_confirmed = order.status_name === 'Confirmed';
        order.is_completed = order.status_name === 'Completed';
        order.is_late = Boolean(order.is_past_due) && order.status_name !== 'Completed';
        order.delivery_count = order.deliveries.length;
        const openShipments = orderDeliveries.filter(d => ['Scheduled','In Transit'].includes(d.status_name));
        const shipment = openShipments.length === 1 && openShipments[0].status_name === 'In Transit' && openShipments[0].planned_item_id ? openShipments[0] : null;
        order.ready_to_receive = order.items.length === 1 ? Boolean(shipment && shipment.planned_item_id === order.items[0].po_item_id) : openShipments.length === 0;
        order.shipment_id = order.ready_to_receive && shipment ? shipment.delivery_id : null;
        order.shipment_number = shipment ? shipment.delivery_number : null;
        order.shipment_quantity = shipment ? formatQuantity(shipment.planned_quantity) : null;
        order.shipment_arrival = shipment ? shipment.planned_date : null;
        order.shipment_dispatch = shipment ? shipment.dispatched_date : null;
        order.shipment_note = shipment ? shipment.supplier_note : null;
        order.shipment_min_date = shipment ? shipment.dispatch_iso : order.order_date;
        order.receiving_state = order.ready_to_receive ? (shipment ? 'In Transit — ready to receive' : 'Ready to receive (legacy order)') :
            openShipments.length === 1 && openShipments[0].status_name === 'Scheduled' ? 'Scheduled — awaiting dispatch' :
            openShipments.length ? 'Shipment requires review' : 'Awaiting shipment scheduling';
        order.items.forEach(item => {
            item.delivery_input = order.shipment_id ? String(Number(shipment.planned_quantity)) : item.remaining_input;
            item.delivery_max = order.shipment_id ? String(Number(shipment.planned_quantity)) : null;
        });
    });

    return orders;
}


// Helper: one purchase order with its items and deliveries
async function findOrder(purchase_order_id, user) {

    const scope = companyScope(user);

    const [rows] = await router.connection.promise().execute(
        SELECT_ORDERS + ' WHERE po.purchase_order_id = ? AND (' + scope.sql + ')',
        [purchase_order_id, ...scope.params]
    );

    await addDetails(rows, user);

    return rows[0] || null;
}


// Helper: today's date as YYYY-MM-DD (server time)
function today() {
    return new Date().toLocaleDateString('en-CA');
}


// Helper: read a quantity from the form ("" -> 0, invalid -> NaN)
function readQuantity(value) {

    const textValue = typeof value === 'string' ? value.trim() : '';

    if (textValue === '') {
        return 0;
    }

    if (!/^\d+(\.\d{1,3})?$/.test(textValue)) {
        return NaN;
    }

    return Number(textValue);
}


// Helper: projects for the filter dropdown
async function loadProjects(user) {
    const scope = companyScope(user);

    const [rows] = await router.connection.promise().execute(`
        SELECT p.project_id, p.project_name, CONCAT(c.company_code, '-', p.project_code) AS project_reference
        FROM projects p
        JOIN companies c ON p.company_id = c.company_id
        WHERE ${scope.sql}
        ORDER BY c.company_code, p.project_code
    `, scope.params);

    return rows;
}


// Helper: number of purchase orders waiting for confirmation / delivery
async function loadCounts(user) {
    const scope = companyScope(user);

    const [rows] = await router.connection.promise().execute(`
        SELECT
            SUM(s.status_name = 'Issued') AS issued,
            SUM(s.status_name = 'Confirmed') AS confirmed,
            SUM(s.status_name IN ('Issued', 'Confirmed') AND po.expected_delivery_date < CURDATE()) AS late
        FROM purchase_orders po
        JOIN statuses s ON po.status_id = s.status_id
        JOIN projects p ON po.project_id = p.project_id
        WHERE s.status_type = 'Purchase Order'
          AND (${scope.sql})
    `, scope.params);

    return {
        issued: Number(rows[0].issued || 0),
        confirmed: Number(rows[0].confirmed || 0),
        late: Number(rows[0].late || 0)
    };
}


// Helper: search, filter and paginate purchase orders
async function findOrders(query, user) {

    const text = (value) =>
        typeof value === 'string' ? value.trim() : '';

    const keyword = text(query.q);
    const project_id = text(query.project_id);
    const status = Object.hasOwn(STATUS_FILTERS, query.status) ? query.status : 'open';

    const requestedSize = Number(query.page_size);

    const pageSize =
        PAGE_SIZE_OPTIONS.includes(requestedSize)
            ? requestedSize
            : DEFAULT_PAGE_SIZE;

    const requestedPage = Math.max(parseInt(query.page, 10) || 1, 1);

    const statuses = STATUS_FILTERS[status].statuses;

    const conditions = [
        "s.status_type = 'Purchase Order'",
        's.status_name IN (' + statuses.map(() => '?').join(', ') + ')'
    ];
    const scope = companyScope(user);

    conditions.push('(' + scope.sql + ')');

    const params = [...statuses, ...scope.params];

    // Search by PO number, supplier or project
    if (keyword) {
        conditions.push('(po.po_number LIKE ? OR sp.supplier_name LIKE ? OR p.project_name LIKE ?)');
        params.push('%' + keyword + '%', '%' + keyword + '%', '%' + keyword + '%');
    }

    // Filter by project
    if (project_id) {
        conditions.push('po.project_id = ?');
        params.push(project_id);
    }

    const whereSQL = ' WHERE ' + conditions.join(' AND ');

    // Count purchase orders matching the search and filters
    const [countRows] = await router.connection.promise().execute(`
        SELECT COUNT(*) AS total
        FROM purchase_orders po
        JOIN statuses s ON po.status_id = s.status_id
        JOIN projects p ON po.project_id = p.project_id
        LEFT JOIN suppliers sp ON po.supplier_id = sp.supplier_id
        ${whereSQL}
    `, params);

    const total = Number(countRows[0].total);
    const totalPages = Math.max(Math.ceil(total / pageSize), 1);
    const page = Math.min(requestedPage, totalPages);
    const offset = (page - 1) * pageSize;

    // Open orders: the earliest expected delivery first. Completed: the newest first.
    const orderSQL = status === 'Completed'
        ? ' ORDER BY po.order_date DESC, po.po_number DESC'
        : ' ORDER BY po.expected_delivery_date IS NULL, po.expected_delivery_date, po.po_number';

    // LIMIT and OFFSET are numbers calculated by us, so they are safe in the SQL
    const [rows] = await router.connection.promise().execute(
        SELECT_ORDERS + whereSQL + orderSQL + ' LIMIT ' + pageSize + ' OFFSET ' + offset,
        params
    );

    await addDetails(rows, user);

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
        project_id: project_id,

        statusOptions: Object.keys(STATUS_FILTERS).map((value) => ({
            value: value,
            label: STATUS_FILTERS[value].label,
            selected: value === status
        })),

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


// READ: Goods Receiving main page
router.get('/', async (req, res) => {

    try {
        const result = await findOrders(req.query, req.user);

        result.counts = await loadCounts(req.user);
        result.projects = await loadProjects(req.user);

        result.projects.forEach((project) => {
            project.selected = project.project_id === result.project_id;
        });

        res.render('receiving/index', result);

    } catch (err) {
        console.error('Error loading goods receiving:', err);
        res.status(500).send('Unable to retrieve purchase orders for receiving.');
    }
});


// READ: Purchase order table for search, filters and pagination
router.get('/list', async (req, res) => {

    try {
        res.render('receiving/results', await findOrders(req.query, req.user));

    } catch (err) {
        console.error('Error loading purchase orders for receiving:', err);
        sendError(res, 500, 'Unable to retrieve purchase orders.');
    }
});


// READ: Summary cards (reloaded after every change)
router.get('/summary', async (req, res) => {

    try {
        res.render('receiving/summary', { counts: await loadCounts(req.user) });

    } catch (err) {
        console.error('Error loading receiving summary:', err);
        sendError(res, 500, 'Unable to retrieve the summary.');
    }
});


// UPDATE: The supplier confirmed the order (Issued -> Confirmed)
router.put('/:id/confirm', async (req, res) => {

    // Recording the supplier's confirmation is a purchase order change,
    // so only roles that manage purchase orders may do it
    if (!res.locals.can.receiving.confirmOrder) {
        return auth.deny(req, res,
            'Only Administrators and Procurement Officers can confirm purchase orders.');
    }

    try {
        const db = router.connection.promise();

        const scope = companyScope(req.user);

        // Only an Issued purchase order can be confirmed
        // (the status history is recorded by the database trigger)
        const [result] = await db.execute(`
            UPDATE purchase_orders po
            JOIN projects p
                ON po.project_id = p.project_id
            JOIN statuses current_status
                ON po.status_id = current_status.status_id
            JOIN statuses confirmed
                ON confirmed.status_type = 'Purchase Order'
               AND confirmed.status_name = 'Confirmed'
            SET po.status_id = confirmed.status_id
            WHERE po.purchase_order_id = ?
              AND current_status.status_type = 'Purchase Order'
              AND current_status.status_name = 'Issued'
              AND (${scope.sql})
        `, [req.params.id, ...scope.params]);

        if (result.affectedRows === 0) {
            return sendError(res, 409,
                'Purchase order not found or no longer waiting for confirmation. Please refresh the page.');
        }

        const [rows] = await db.execute(
            'SELECT po.po_number FROM purchase_orders po JOIN projects p ON po.project_id = p.project_id WHERE po.purchase_order_id = ? AND (' + scope.sql + ')',
            [req.params.id, ...scope.params]
        );

        if (!rows.length) return sendError(res, 404, 'Purchase order not found.');

        sendSuccess(res,
            `${rows[0].po_number} has been confirmed by the supplier and is ready to receive.`);

    } catch (err) {
        console.error('Error confirming purchase order:', err);
        sendError(res, 500, 'Unable to confirm the purchase order.');
    }
});


// READ: One purchase order as a table row, or with the delivery form (new)
router.get('/:id/:view', async (req, res) => {

    const view = req.params.view;

    if (!['row', 'new'].includes(view)) {
        return res.status(404).send('Page not found.');
    }

    try {
        const order = await findOrder(req.params.id, req.user);

        if (!order) {
            return sendError(res, 404, 'Purchase order not found.');
        }

        if (
            view === 'new' &&
            !res.locals.can.receiving.recordDelivery
        ) {

            return auth.deny(
                req,
                res,
                'You cannot record deliveries.'
            );

        }

        if (view === 'new' && !order.is_confirmed) {
            return sendError(res, 409, 'Only confirmed purchase orders can be received.');
        }

        if (view === 'new' && !order.ready_to_receive) {
            return sendError(res, 409, 'Waiting for the supplier to dispatch a shipment.');
        }
        order.today = today();

        res.render(view === 'row' ? 'receiving/row' : 'receiving/form', order);

    } catch (err) {
        console.error('Error loading purchase order:', err);
        sendError(res, 500, 'Unable to retrieve the purchase order.');
    }
});


// CREATE: Record a delivery for a confirmed purchase order.
// When every item has been fully accepted, the purchase order becomes Completed.
router.post('/:id/deliveries', auth.allow('receiving', 'recordDelivery'), async (req, res) => {

    const purchase_order_id = req.params.id;
    const formMessage = '#receiving-form-message-' + purchase_order_id;

    const body = req.body || {};
    const arrival_date = typeof body.arrival_date === 'string' ? body.arrival_date.trim() : '';
    const notes = typeof body.notes === 'string' ? body.notes.trim() : '';

    if (!planning.validDate(arrival_date)) {
        return sendError(res, 400, 'Please enter a valid arrival date.', formMessage);
    }

    if (arrival_date > today()) {
        return sendError(res, 400, 'The arrival date cannot be in the future.', formMessage);
    }

    if (notes.length > 1000) {
        return sendError(res, 400, 'Notes can be at most 1000 characters.', formMessage);
    }

    let connection;

    try {
        connection = await receivingPool.getConnection();
        await connection.beginTransaction();

        const scope = companyScope(req.user);

        // 1. Lock the purchase order so two people cannot receive it at the same time
        const [orders] = await connection.execute(`
            SELECT
                po.po_number,
                DATE_FORMAT(po.order_date, '%Y-%m-%d') AS order_date,
                DATE_FORMAT(COALESCE(po.expected_delivery_date, po.order_date), '%Y-%m-%d') AS scheduled_date,
                s.status_name
            FROM purchase_orders po
            JOIN projects p
                ON po.project_id = p.project_id
            JOIN statuses s
                ON po.status_id = s.status_id
            WHERE po.purchase_order_id = ?
              AND s.status_type = 'Purchase Order'
              AND (${scope.sql})
            FOR UPDATE
        `, [purchase_order_id, ...scope.params]);

        if (orders.length === 0) {
            await connection.rollback();
            return sendError(res, 404, 'Purchase order not found.', formMessage);
        }

        const order = orders[0];

        if (order.status_name !== 'Confirmed') {
            await connection.rollback();
            return sendError(res, 409,
                'Only confirmed purchase orders can be received. Please refresh the page.', formMessage);
        }

        if (arrival_date < order.order_date) {
            await connection.rollback();
            return sendError(res, 400,
                'The arrival date cannot be before the order date (' + order.order_date + ').', formMessage);
        }

        const [invalidItems] = await connection.execute(`
            SELECT i.po_item_id
            FROM purchase_order_items i
            JOIN purchase_orders po
                ON i.purchase_order_id = po.purchase_order_id
            LEFT JOIN project_materials_requirements r
                ON i.requirement_id = r.requirement_id
            LEFT JOIN project_activities pa
                ON r.activity_id = pa.activity_id
            WHERE i.purchase_order_id = ?
              AND NOT (pa.project_id <=> po.project_id)
            LIMIT 1
        `, [purchase_order_id]);

        if (invalidItems.length) {

            await connection.rollback();

            return sendError(
                res,
                409,
                'Purchase order has an inconsistent material requirement. Contact an administrator.',
                formMessage
            );

        }

        // 2. Items, and the quantity accepted so far
        const [items] = await connection.execute(`
            SELECT
                i.po_item_id,
                i.ordered_quantity,
                m.material_name,
                COALESCE(SUM(di.accepted_quantity), 0) AS accepted_quantity
            FROM purchase_order_items i
            JOIN project_materials_requirements r ON i.requirement_id = r.requirement_id
            JOIN materials m ON r.material_id = m.material_id
            LEFT JOIN delivery_items di
                ON di.po_item_id = i.po_item_id
               AND EXISTS (
                   SELECT 1
                   FROM deliveries dd
                   WHERE dd.delivery_id = di.delivery_id
                     AND dd.purchase_order_id = i.purchase_order_id
               )
            WHERE i.purchase_order_id = ?
            GROUP BY i.po_item_id, i.ordered_quantity, m.material_name
        `, [purchase_order_id]);

        // J: one open shipment, locked under the same PO lock as supplier dispatch.
        const openShipments = await planning.openShipments(connection, purchase_order_id);
        let shipment = null;
        if (items.length === 1) {
            shipment = openShipments.length === 1 ? openShipments[0] : null;
            if (!shipment || shipment.status_name !== 'In Transit' || shipment.po_item_id !== items[0].po_item_id || body.shipment_id !== shipment.delivery_id || !shipment.dispatch_date || planning.milli(shipment.planned_quantity) === null) {
                await connection.rollback();
                return sendError(res, 409, 'A dispatched shipment is required. Refresh Goods Receiving.', formMessage);
            }
            if (arrival_date < shipment.dispatch_date) {
                await connection.rollback();
                return sendError(res, 400, 'Arrival cannot be before the dispatch date.', formMessage);
            }
        } else if (openShipments.length || body.shipment_id) {
            await connection.rollback();
            return sendError(res, 409, 'Inconsistent shipment planning for this order.', formMessage);
        }

        // 3. Read and check the quantities entered for each item
        //    delivered = accepted + rejected, and accepted cannot exceed what is still missing
        const lines = [];
        let fullyReceived = true;

        for (const item of items) {

            const remaining = Number(item.ordered_quantity) - Number(item.accepted_quantity);

            if (remaining <= 0) {
                continue;
            }

            const delivered = readQuantity(body['delivered_' + item.po_item_id]);
            const rejected = readQuantity(body['rejected_' + item.po_item_id]);

            if (Number.isNaN(delivered) || Number.isNaN(rejected)) {
                await connection.rollback();
                return sendError(res, 400,
                    item.material_name + ': quantities must be numbers with at most 3 decimals.', formMessage);
            }

            if (rejected > delivered) {
                await connection.rollback();
                return sendError(res, 400,
                    item.material_name + ': the rejected quantity cannot be more than the delivered quantity.', formMessage);
            }

            const accepted = delivered - rejected;

            if (accepted > remaining + 0.0005) {
                await connection.rollback();
                return sendError(res, 400,
                    item.material_name + ': only ' + formatQuantity(remaining) +
                    ' can still be accepted.', formMessage);
            }

            if (delivered > 0) {
                lines.push({ po_item_id: item.po_item_id, delivered, accepted, rejected });
            }

            if (remaining - accepted > 0.0005) {
                fullyReceived = false;
            }
        }

        if (lines.length === 0) {
            await connection.rollback();
            return sendError(res, 400,
                'Enter the delivered quantity for at least one item.', formMessage);
        }

        if (shipment && (lines.length !== 1 || planning.milli(body['delivered_' + shipment.po_item_id]) === null || planning.milli(body['delivered_' + shipment.po_item_id]) > planning.milli(shipment.planned_quantity))) {
            await connection.rollback();
            return sendError(res, 400, 'Delivered quantity cannot exceed the dispatched quantity.', formMessage);
        }
        if (shipment && lines.some(line => line.rejected > 0) && !notes) {
            await connection.rollback();
            return sendError(res, 400, 'Enter the rejection reason in Notes.', formMessage);
        }

        // 4. Delivery number: DL-<PO number without "PO-">, then -02, -03 ... for later deliveries
        const base = 'DL-' + order.po_number.replace(/^PO-/, '');

        const [existing] = await connection.execute(
            'SELECT delivery_number FROM deliveries WHERE purchase_order_id = ? OR delivery_number LIKE ?',
            [purchase_order_id, base + '%']
        );

        const used = new Set(existing.map((row) => row.delivery_number));
        let sequence = 1;
        let delivery_number = base;

        while (used.has(delivery_number)) {
            sequence++;
            delivery_number = base + '-' + String(sequence).padStart(2, '0');
        }

        // 5. Record the receipt against the dispatched shipment, without a duplicate delivery row.
        const delivery_id = shipment ? shipment.delivery_id : randomUUID();
        if (shipment) {
            delivery_number = shipment.delivery_number;
            const target = await planning.statusId(connection, fullyReceived ? 'Delivered' : 'Partially Delivered');
            await connection.execute('UPDATE deliveries SET status_id=?, received_by=?, actual_arrival_at=?, received_at=NOW(), notes=? WHERE delivery_id=? AND purchase_order_id=?', [target, req.user.user_id, arrival_date, notes || null, delivery_id, purchase_order_id]);
        } else await connection.execute(`
            INSERT INTO deliveries (
                delivery_id, purchase_order_id, status_id, received_by, delivery_number,
                scheduled_date, actual_arrival_at, received_at, notes
            )
            VALUES (
                ?, ?,
                (SELECT status_id FROM statuses WHERE status_type = 'Delivery' AND status_name = ?),
                ?, ?, ?, ?, NOW(), ?
            )
        `, [
            delivery_id,
            purchase_order_id,
            fullyReceived ? 'Delivered' : 'Partially Delivered',
            req.user.user_id,
            delivery_number,
            order.scheduled_date,
            arrival_date,
            notes || null
        ]);

        for (const line of lines) {
            await connection.execute(`
                INSERT INTO delivery_items (
                    delivery_item_id, delivery_id, po_item_id,
                    delivered_quantity, accepted_quantity, rejected_quantity
                )
                VALUES (?, ?, ?, ?, ?, ?)
            `, [randomUUID(), delivery_id, line.po_item_id, line.delivered, line.accepted, line.rejected]);
        }

        // 6. Everything received: the purchase order is Completed
        //    (the status history is recorded by the database trigger)
        if (fullyReceived) {
            await connection.execute(`
                UPDATE purchase_orders
                SET status_id = (
                    SELECT status_id FROM statuses
                    WHERE status_type = 'Purchase Order' AND status_name = 'Completed'
                )
                WHERE purchase_order_id = ?
            `, [purchase_order_id]);
        }

        const notifications = require('../services/notifications');
        await notifications.purchaseOrder(connection, 'delivery_received', purchase_order_id, delivery_number);
        if (fullyReceived) {
            await notifications.purchaseOrder(connection, 'po_completed_supplier', purchase_order_id);
            await notifications.purchaseOrder(connection, 'po_completed_company', purchase_order_id);
        }
        await connection.commit();

        sendSuccess(res, fullyReceived
            ? `Delivery ${delivery_number} recorded. ${order.po_number} is fully received and now Completed &mdash; ` +
              'the supplier can be evaluated in Supplier Evaluation.'
            : `Delivery ${delivery_number} recorded for ${order.po_number}. The remaining quantity is still expected.`);

    } catch (err) {
        if (connection) {
            await connection.rollback().catch(() => {});
        }
        console.error('Error recording delivery:', err);
        sendError(res, 500, 'Unable to record the delivery.', formMessage);

    } finally {
        if (connection) {
            connection.release();
        }
    }
});


// DELETE: Undo the latest delivery of a purchase order (e.g. recorded by mistake).
// A Completed purchase order goes back to Confirmed.
router.delete('/deliveries/:deliveryId', auth.allow('receiving', 'undoDelivery'), async (req, res) => {

    let connection;

    try {
        connection = await receivingPool.getConnection();
        await connection.beginTransaction();

        const scope = companyScope(req.user);

        // 1. The delivery and its purchase order (locked)
        const [rows] = await connection.execute(`
            SELECT
                d.delivery_id,
                d.purchase_order_id,
                d.delivery_number,
                d.received_by,
                po.po_number,
                s.status_name,
                EXISTS (
                    SELECT 1 FROM supplier_evaluations e
                    WHERE e.purchase_order_id = po.purchase_order_id
                ) AS is_evaluated
            FROM deliveries d
            JOIN purchase_orders po
                ON d.purchase_order_id = po.purchase_order_id
            JOIN projects p
                ON po.project_id = p.project_id
            JOIN statuses s
                ON po.status_id = s.status_id
            WHERE d.delivery_id = ?
              AND (${scope.sql})
            FOR UPDATE
        `, [req.params.deliveryId, ...scope.params]);

        if (rows.length === 0) {
            await connection.rollback();
            return sendError(res, 404, 'Delivery not found. Please refresh the page.');
        }

        const delivery = rows[0];

        // 2. Check the rules (the same rules that show the Undo button)
        if (!delivery.received_by) {
            await connection.rollback();
            return sendError(res, 409, 'Historical deliveries cannot be undone.');
        }

        if (!req.user.is_admin && delivery.received_by !== req.user.user_id) {
            await connection.rollback();
            return sendError(res, 403,
                'Only the person who recorded this delivery, or an Administrator, can undo it.');
        }

        if (delivery.is_evaluated) {
            await connection.rollback();
            return sendError(res, 409,
                'The supplier of this purchase order has already been evaluated. ' +
                'Delete the evaluation first if the delivery must be undone.');
        }

        const [latest] = await connection.execute(`
            SELECT delivery_id
            FROM deliveries
            WHERE purchase_order_id = ?
            ORDER BY created_at DESC, delivery_number DESC
            LIMIT 1
        `, [delivery.purchase_order_id]);

        if (latest[0].delivery_id !== delivery.delivery_id) {
            await connection.rollback();
            return sendError(res, 409, 'Only the latest delivery of a purchase order can be undone.');
        }

        // 3. Remove the delivery and its quantities
        await connection.execute('DELETE FROM delivery_items WHERE delivery_id = ?', [delivery.delivery_id]);
        const [linkedPlans] = await connection.execute('SELECT delivery_id FROM supplier_delivery_plans WHERE delivery_id=? FOR UPDATE',[delivery.delivery_id]);
        if (linkedPlans.length) {
            const active = await planning.openShipments(connection, delivery.purchase_order_id);
            if (active.length) {
                await connection.rollback();
                return sendError(res, 409, 'An open shipment already exists. Cannot reopen this receipt.');
            }
            const target = await planning.statusId(connection, 'In Transit');
            await connection.execute('UPDATE deliveries SET status_id=?,received_by=NULL,actual_arrival_at=NULL,received_at=NULL,notes=NULL WHERE delivery_id=?',[target,delivery.delivery_id]);
        } else await connection.execute('DELETE FROM deliveries WHERE delivery_id = ?', [delivery.delivery_id]);

        // 4. Not everything is received any more: Completed -> Confirmed
        //    (the status history is recorded by the database trigger)
        if (delivery.status_name === 'Completed') {
            await connection.execute(`
                UPDATE purchase_orders
                SET status_id = (
                    SELECT status_id FROM statuses
                    WHERE status_type = 'Purchase Order' AND status_name = 'Confirmed'
                )
                WHERE purchase_order_id = ?
            `, [delivery.purchase_order_id]);
        }

        await connection.commit();

        sendSuccess(res, `Delivery ${delivery.delivery_number} has been undone.` +
            (delivery.status_name === 'Completed'
                ? ` ${delivery.po_number} is back to Confirmed.`
                : ''));

    } catch (err) {
        if (connection) {
            await connection.rollback().catch(() => {});
        }
        console.error('Error undoing delivery:', err);
        sendError(res, 500, 'Unable to undo the delivery.');

    } finally {
        if (connection) {
            connection.release();
        }
    }
});


module.exports = router;
