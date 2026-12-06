const express = require('express');
const auth = require('../utils/auth');

const router = express.Router();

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
    Confirmed: { label: 'Confirmed (Ready to Receive)', statuses: ['Confirmed'] },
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
        sp.supplier_name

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


// Helper: display an error message above the table
function sendError(res, status, message) {

    res.set('HX-Retarget', '#receiving-message');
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
async function addDetails(orders) {

    if (orders.length === 0) {
        return orders;
    }

    const db = router.connection.promise();
    const ids = orders.map((order) => order.purchase_order_id);
    const placeholders = ids.map(() => '?').join(', ');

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
        JOIN project_materials_requirements r
            ON i.requirement_id = r.requirement_id
        JOIN materials m
            ON r.material_id = m.material_id
        LEFT JOIN delivery_items di
            ON di.po_item_id = i.po_item_id
        WHERE i.purchase_order_id IN (${placeholders})
        GROUP BY i.po_item_id, i.purchase_order_id, m.material_name, m.unit, i.ordered_quantity
        ORDER BY m.material_name
    `, ids);

    // Delivery history, oldest first
    const [deliveries] = await db.execute(`
        SELECT
            d.delivery_id,
            d.purchase_order_id,
            d.delivery_number,
            DATE_FORMAT(COALESCE(d.actual_arrival_at, d.received_at, d.scheduled_date), '%Y-%m-%d') AS arrival_date,
            ds.status_name,
            CONCAT(u.first_name, ' ', u.last_name) AS received_by_name,
            d.notes,
            COALESCE(SUM(di.accepted_quantity), 0) AS accepted_quantity,
            COALESCE(SUM(di.rejected_quantity), 0) AS rejected_quantity
        FROM deliveries d
        JOIN statuses ds
            ON d.status_id = ds.status_id
        LEFT JOIN users u
            ON d.received_by = u.user_id
        LEFT JOIN delivery_items di
            ON di.delivery_id = d.delivery_id
        WHERE d.purchase_order_id IN (${placeholders})
        GROUP BY d.delivery_id, d.purchase_order_id, d.delivery_number, arrival_date,
            ds.status_name, received_by_name, d.notes, d.created_at
        ORDER BY d.created_at, d.delivery_number
    `, ids);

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
                    has_rejected: Number(item.rejected_quantity) > 0
                };
            });

        order.deliveries = deliveries
            .filter((delivery) => delivery.purchase_order_id === order.purchase_order_id)
            .map((delivery) => ({
                delivery_id: delivery.delivery_id,
                delivery_number: delivery.delivery_number,
                arrival_date: delivery.arrival_date,
                status_name: delivery.status_name,
                received_by_name: delivery.received_by_name || '-',
                notes: delivery.notes,
                accepted_text: formatQuantity(delivery.accepted_quantity),
                rejected_text: formatQuantity(delivery.rejected_quantity),
                has_rejected: Number(delivery.rejected_quantity) > 0
            }));

        // Progress = accepted quantity / ordered quantity (all items)
        const ordered = order.items.reduce((sum, item) => sum + item.ordered, 0);
        const accepted = order.items.reduce((sum, item) => sum + Math.min(item.accepted, item.ordered), 0);

        order.progress = ordered > 0 ? Math.round((accepted / ordered) * 100) : 0;
        order.status_badge = STATUS_BADGES[order.status_name] || 'bg-secondary';
        order.is_issued = order.status_name === 'Issued';
        order.is_confirmed = order.status_name === 'Confirmed';
        order.is_completed = order.status_name === 'Completed';
        order.is_late = Boolean(order.is_past_due) && order.status_name !== 'Completed';
        order.delivery_count = order.deliveries.length;
    });

    return orders;
}


// Helper: projects for the filter dropdown
async function loadProjects() {

    const [rows] = await router.connection.promise().query(`
        SELECT p.project_id, p.project_name, CONCAT(c.company_code, '-', p.project_code) AS project_reference
        FROM projects p
        JOIN companies c ON p.company_id = c.company_id
        ORDER BY c.company_code, p.project_code
    `);

    return rows;
}


// Helper: number of purchase orders waiting for confirmation / delivery
async function loadCounts() {

    const [rows] = await router.connection.promise().query(`
        SELECT
            SUM(s.status_name = 'Issued') AS issued,
            SUM(s.status_name = 'Confirmed') AS confirmed,
            SUM(s.status_name IN ('Issued', 'Confirmed') AND po.expected_delivery_date < CURDATE()) AS late
        FROM purchase_orders po
        JOIN statuses s ON po.status_id = s.status_id
        WHERE s.status_type = 'Purchase Order'
    `);

    return {
        issued: Number(rows[0].issued || 0),
        confirmed: Number(rows[0].confirmed || 0),
        late: Number(rows[0].late || 0)
    };
}


// Helper: search, filter and paginate purchase orders
async function findOrders(query) {

    const text = (value) =>
        typeof value === 'string' ? value.trim() : '';

    const keyword = text(query.q);
    const project_id = text(query.project_id);
    const status = STATUS_FILTERS[query.status] ? query.status : 'open';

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
    const params = [...statuses];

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

    await addDetails(rows);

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
        const result = await findOrders(req.query);

        result.counts = await loadCounts();
        result.projects = await loadProjects();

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
        res.render('receiving/results', await findOrders(req.query));

    } catch (err) {
        console.error('Error loading purchase orders for receiving:', err);
        sendError(res, 500, 'Unable to retrieve purchase orders.');
    }
});


// READ: Summary cards (reloaded after every change)
router.get('/summary', async (req, res) => {

    try {
        res.render('receiving/summary', { counts: await loadCounts() });

    } catch (err) {
        console.error('Error loading receiving summary:', err);
        sendError(res, 500, 'Unable to retrieve the summary.');
    }
});


// UPDATE: The supplier confirmed the order (Issued -> Confirmed)
router.put('/:id/confirm', async (req, res) => {

    // Recording the supplier's confirmation is a purchase order change,
    // so only roles that manage purchase orders may do it
    if (!res.locals.can.purchaseOrders.manage) {
        return auth.deny(req, res,
            'Only Administrators and Procurement Officers can confirm purchase orders.');
    }

    try {
        const db = router.connection.promise();

        // Only an Issued purchase order can be confirmed
        // (the status history is recorded by the database trigger)
        const [result] = await db.execute(`
            UPDATE purchase_orders po
            JOIN statuses current_status
                ON po.status_id = current_status.status_id
            JOIN statuses confirmed
                ON confirmed.status_type = 'Purchase Order'
               AND confirmed.status_name = 'Confirmed'
            SET po.status_id = confirmed.status_id
            WHERE po.purchase_order_id = ?
              AND current_status.status_name = 'Issued'
        `, [req.params.id]);

        if (result.affectedRows === 0) {
            return sendError(res, 409,
                'This purchase order is no longer waiting for confirmation. Please refresh the page.');
        }

        const [rows] = await db.execute(
            'SELECT po_number FROM purchase_orders WHERE purchase_order_id = ?',
            [req.params.id]
        );

        sendSuccess(res,
            `${rows[0].po_number} has been confirmed by the supplier and is ready to receive.`);

    } catch (err) {
        console.error('Error confirming purchase order:', err);
        sendError(res, 500, 'Unable to confirm the purchase order.');
    }
});


module.exports = router;
