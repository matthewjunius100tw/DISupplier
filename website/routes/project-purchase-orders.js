const express = require('express');
const { randomUUID } = require('node:crypto');
const mysqlPromise = require('mysql2/promise');
const config = require('../config');

const router = express.Router();


// Dedicated connections for safe Purchase Order transactions
const draftPool = mysqlPromise.createPool({
    ...config.db,
    waitForConnections: true,
    connectionLimit: 5
});


const PAGE_SIZE_OPTIONS = [25, 50, 100];
const DEFAULT_PAGE_SIZE = 25;
const MAX_PO_SEQUENCE = 99999;


// Purchase Order status colors
const PO_STATUS_BADGES = {
    Draft: 'bg-secondary',
    Issued: 'bg-primary',
    Confirmed: 'bg-info text-dark',
    Completed: 'bg-success',
    Cancelled: 'bg-danger'
};


// Purchase Order history descriptions
const PO_HISTORY_DESCRIPTIONS = {
    Draft: 'Purchase Order created.',
    Issued: 'Purchase Order formally issued.',
    Confirmed: 'Purchase Order confirmed.',
    Completed: 'Purchase Order marked as completed.',
    Cancelled: 'Purchase Order cancelled.'
};


// Format monetary values
function formatMoney(value) {

    return Number(value || 0).toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    });

}


// Format quantities
function formatQuantity(value) {

    return Number(value || 0).toLocaleString('en-US', {
        maximumFractionDigits: 3
    });

}


// Preserve filters during pagination
function buildListUrl(
    projectId,
    keyword,
    statusId,
    pageSize,
    page
) {

    const params = new URLSearchParams({
        project_id: projectId,
        q: keyword,
        status_id: statusId,
        page_size: String(pageSize),
        page: String(page)
    });

    return '/project-purchase-orders/list?' +
        params.toString();

}


// Helper: create a business validation error
function businessError(message) {

    const error = new Error(message);

    error.isBusinessError = true;

    return error;

}


// Helper: retrieve and lock company and project codes
async function lockProjectReference(connection, projectId) {

    const [projects] = await connection.execute(`
        SELECT
            p.project_id,
            p.project_code,
            c.company_code

        FROM projects p

        INNER JOIN companies c
            ON p.company_id = c.company_id

        WHERE p.project_id = ?

        FOR UPDATE
    `, [projectId]);


    if (!projects.length) {

        throw businessError('Project not found.');

    }


    const project = projects[0];


    // Validate company and project code formats
    if (
        !/^C[0-9]{4}$/.test(project.company_code) ||
        !/^P[0-9]{4}$/.test(project.project_code) ||
        project.company_code === 'C0000' ||
        project.project_code === 'P0000'
    ) {

        throw businessError(
            'The company or project code is invalid. ' +
            'Please contact the administrator.'
        );

    }


    return project;

}


// Helper: allocate the next annual Purchase Order number
async function allocatePurchaseOrderNumber(connection, project) {

    // Retrieve one consistent UTC creation date
    const [dateRows] = await connection.execute(`
        SELECT
            DATE_FORMAT(
                UTC_DATE(),
                '%Y-%m-%d'
            ) AS order_date
    `);


    const orderDate = dateRows[0].order_date;

    const poYear = Number(orderDate.substring(0, 4));


    if (
        !Number.isInteger(poYear) ||
        poYear < 1000 ||
        poYear > 9999
    ) {

        throw new Error(
            'Invalid Purchase Order creation year.'
        );

    }


    // Initialize the sequence for a new project and year
    // Existing sequence values will not be reset
    await connection.execute(`
        INSERT INTO purchase_order_sequence (
            project_id,
            po_year,
            last_number
        )
        VALUES (?, ?, 0)

        ON DUPLICATE KEY UPDATE
            last_number = purchase_order_sequence.last_number
    `, [
        project.project_id,
        poYear
    ]);


    // Lock the annual sequence
    const [sequenceRows] = await connection.execute(`
        SELECT last_number

        FROM purchase_order_sequence

        WHERE project_id = ?
          AND po_year = ?

        FOR UPDATE
    `, [
        project.project_id,
        poYear
    ]);


    if (!sequenceRows.length) {

        throw new Error(
            'Purchase Order sequence could not be retrieved.'
        );

    }


    const lastNumber = Number(sequenceRows[0].last_number);

    const nextNumber = lastNumber + 1;


    // Prevent numbering overflow
    if (
        !Number.isInteger(lastNumber) ||
        lastNumber < 0 ||
        nextNumber > MAX_PO_SEQUENCE
    ) {

        throw businessError(
            'This project has reached its annual ' +
            'Purchase Order numbering limit.'
        );

    }


    // Generate permanent Purchase Order number
    const poNumber = [
        'PO',
        String(poYear),
        project.company_code,
        project.project_code,
        String(nextNumber).padStart(5, '0')
    ].join('-');


    // Update sequence within the existing transaction
    await connection.execute(`
        UPDATE purchase_order_sequence

        SET last_number = ?

        WHERE project_id = ?
          AND po_year = ?
    `, [
        nextNumber,
        project.project_id,
        poYear
    ]);


    return {
        poNumber,
        poYear,
        orderDate,
        sequenceNumber: nextNumber
    };

}


// Retrieve Purchase Orders with search, filtering and pagination
async function findPurchaseOrders(query) {

    const projectId = String(query.project_id || '').trim();

    const keyword = String(query.q || '').trim();

    const statusId = String(query.status_id || '').trim();


    if (!projectId) {

        const error = new Error('Project ID is required.');

        error.status = 400;

        throw error;

    }


    const size = Number(query.page_size);

    const pageSize = PAGE_SIZE_OPTIONS.includes(size)
        ? size
        : DEFAULT_PAGE_SIZE;

    const requestedPage = Math.max(
        parseInt(query.page, 10) || 1,
        1
    );


    const db = router.connection.promise();


    // Step 1 — Retrieve all Purchase Order statuses
    const [statuses] = await db.execute(`
        SELECT
            status_id,
            status_name

        FROM statuses

        WHERE status_type = 'Purchase Order'

        ORDER BY FIELD(
            status_name,
            'Draft',
            'Issued',
            'Confirmed',
            'Completed',
            'Cancelled'
        ), status_name
    `);


    // Step 2 — Build search and status filters
    const conditions = ['po.project_id = ?'];

    const params = [projectId];


    // Search by Purchase Order number or supplier
    if (keyword) {

        conditions.push(`
            (
                po.po_number LIKE ?
                OR s.supplier_name LIKE ?
            )
        `);

        params.push(
            '%' + keyword + '%',
            '%' + keyword + '%'
        );

    }


    // Filter by Purchase Order status
    if (statusId) {

        conditions.push('po.status_id = ?');

        params.push(statusId);

    }


    const whereSQL = conditions.join(' AND ');


    // Step 3 — Count Purchase Orders
    const [countRows] = await db.execute(`
        SELECT COUNT(*) AS total

        FROM purchase_orders po

        LEFT JOIN suppliers s
            ON po.supplier_id = s.supplier_id

        WHERE ${whereSQL}
    `, params);


    const total = Number(countRows[0].total);

    const totalPages = Math.max(
        Math.ceil(total / pageSize),
        1
    );

    const page = Math.min(requestedPage, totalPages);

    const offset = (page - 1) * pageSize;


    // Step 4 — Retrieve Purchase Orders
    // Required Date is obtained from the material requirement.
    // For historical POs with multiple items, use the earliest date.

    const [orders] = await db.execute(`
        SELECT
            po.purchase_order_id,
            po.po_number,
            po.supplier_id,
            s.supplier_name,

            GROUP_CONCAT(
                DISTINCT m.material_name
                ORDER BY m.material_name
                SEPARATOR ', '
            ) AS materials_display,

            DATE_FORMAT(
                MIN(pmr.required_date),
                '%d/%m/%Y'
            ) AS required_date_display,

            st.status_name,

            COALESCE(
                SUM(
                    poi.ordered_quantity *
                    poi.agreed_unit_price
                ),
                0
            ) AS total_amount

        FROM purchase_orders po

        LEFT JOIN suppliers s
            ON po.supplier_id = s.supplier_id

        LEFT JOIN statuses st
            ON po.status_id = st.status_id

        LEFT JOIN purchase_order_items poi
            ON po.purchase_order_id = poi.purchase_order_id

        LEFT JOIN supplier_materials sm
            ON poi.supplier_material_id = sm.supplier_material_id

        LEFT JOIN project_materials_requirements pmr
            ON poi.requirement_id = pmr.requirement_id

        LEFT JOIN materials m
            ON m.material_id = COALESCE(
                sm.material_id,
                pmr.material_id
            )

        WHERE ${whereSQL}

        GROUP BY
            po.purchase_order_id,
            po.po_number,
            po.supplier_id,
            s.supplier_name,
            po.order_date,
            st.status_name

        ORDER BY
            po.order_date DESC,
            po.purchase_order_id DESC

        LIMIT ${pageSize}
        OFFSET ${offset}
    `, params);


    // Step 5 — Prepare Purchase Orders for Handlebars
    const displayOrders = orders.map(order => ({

        purchase_order_id:
            order.purchase_order_id,

        poNumber:
            order.po_number || order.purchase_order_id,

        materials:
            order.materials_display || '-',

        supplier:
            order.supplier_name || 'Not Selected',

        requiredDate:
            order.required_date_display || '-',

        status:
            order.status_name || '-',

        statusBadge:
            PO_STATUS_BADGES[order.status_name] ||
            'bg-secondary',

        totalAmount:
            order.status_name === 'Draft' && !order.supplier_id
                ? '-'
                : formatMoney(order.total_amount),

        collapseId:
            'po-details-' + order.purchase_order_id,

        contentId:
            'po-content-' + order.purchase_order_id,

        detailsUrl:
            '/project-purchase-orders/' +
            encodeURIComponent(String(order.purchase_order_id)) +
            '/items?project_id=' +
            encodeURIComponent(projectId)

    }));


    // Step 6 — Prepare pagination
    const visibleCount = Math.min(5, totalPages);

    const firstVisiblePage = Math.max(
        1,
        Math.min(
            page - 2,
            totalPages - visibleCount + 1
        )
    );

    const pages = [];


    for (
        let number = firstVisiblePage;
        number < firstVisiblePage + visibleCount;
        number++
    ) {

        pages.push({

            number,

            active: number === page,

            url: buildListUrl(
                projectId,
                keyword,
                statusId,
                pageSize,
                number
            )

        });

    }


    const urlFor = number =>
        buildListUrl(
            projectId,
            keyword,
            statusId,
            pageSize,
            number
        );


    // Step 7 — Return view data
    return {

        project_id: projectId,

        q: keyword,

        statuses: statuses.map(status => ({

            status_id: status.status_id,

            status_name: status.status_name,

            selected:
                String(status.status_id) === statusId

        })),

        pageSizeOptions: PAGE_SIZE_OPTIONS.map(value => ({

            value,

            selected: value === pageSize

        })),

        orders: displayOrders,

        total,

        showPagination: totalPages > 1,

        hasPrevious: page > 1,

        hasNext: page < totalPages,

        pages,

        firstUrl: urlFor(1),

        previousUrl:
            urlFor(Math.max(page - 1, 1)),

        nextUrl:
            urlFor(Math.min(page + 1, totalPages)),

        lastUrl:
            urlFor(totalPages),

        startRecord:
            total === 0 ? 0 : offset + 1,

        endRecord:
            Math.min(offset + pageSize, total)

    };

}


// Shared list error handler
function sendListError(res, err) {

    console.error('Project Purchase Orders:', err);

    return res.status(err.status || 500).send(`

        <div class="alert alert-danger">

            ${err.status === 400
            ? 'Project ID is required.'
            : 'Unable to retrieve purchase orders. Check the server terminal.'}

        </div>

    `);

}


// READ — Main Purchase Orders section
router.get('/', async (req, res) => {

    try {

        const data = await findPurchaseOrders(req.query);

        return res.render('project-purchase-orders/index', {
            layout: false,
            ...data
        });

    } catch (err) {

        return sendListError(res, err);

    }

});


// READ — Filtered results and pagination
router.get('/list', async (req, res) => {

    try {

        const data = await findPurchaseOrders(req.query);

        return res.render('project-purchase-orders/results', {
            layout: false,
            ...data
        });

    } catch (err) {

        return sendListError(res, err);

    }

});


// READ — Expanded Purchase Order details and history
router.get('/:id/items', async (req, res) => {

    const projectId = String(
        req.query.project_id || ''
    ).trim();


    if (!projectId) {

        return res.status(400).send(
            'Project ID is required.'
        );

    }


    try {

        const db = router.connection.promise();


        // Step 1 — Retrieve general Purchase Order information
        const [orders] = await db.execute(`
            SELECT
                po.purchase_order_id,
                po.po_number,
                po.notes,
                s.supplier_name,
                st.status_name,

                DATE_FORMAT(
                    po.order_date,
                    '%d/%m/%Y'
                ) AS order_date_display,

                DATE_FORMAT(
                    po.expected_delivery_date,
                    '%d/%m/%Y'
                ) AS expected_delivery_display,

                (
                    SELECT DATE_FORMAT(
                        MIN(pmr.required_date),
                        '%d/%m/%Y'
                    )

                    FROM purchase_order_items poi

                    JOIN project_materials_requirements pmr
                        ON poi.requirement_id = pmr.requirement_id

                    WHERE poi.purchase_order_id =
                        po.purchase_order_id

                ) AS required_date_display

            FROM purchase_orders po

            LEFT JOIN suppliers s
                ON po.supplier_id = s.supplier_id

            LEFT JOIN statuses st
                ON po.status_id = st.status_id

            WHERE po.purchase_order_id = ?
              AND po.project_id = ?
        `, [
            req.params.id,
            projectId
        ]);


        if (!orders.length) {

            return res.status(404).send(`

                <div class="alert alert-warning">
                    Purchase Order not found.
                </div>

            `);

        }


        const order = orders[0];


        // Step 2 — Retrieve Purchase Order items
        const [items] = await db.execute(`
            SELECT
                poi.po_item_id,
                poi.ordered_quantity,
                poi.agreed_unit_price,
                m.material_name,

                DATE_FORMAT(
                    pmr.required_date,
                    '%d/%m/%Y'
                ) AS required_date_display

            FROM purchase_order_items poi

            LEFT JOIN supplier_materials sm
                ON poi.supplier_material_id = sm.supplier_material_id

            LEFT JOIN project_materials_requirements pmr
                ON poi.requirement_id = pmr.requirement_id

            LEFT JOIN materials m
                ON m.material_id = COALESCE(
                    sm.material_id,
                    pmr.material_id
                )

            WHERE poi.purchase_order_id = ?

            ORDER BY
                m.material_name,
                poi.po_item_id
        `, [order.purchase_order_id]);


        // Step 3 — Retrieve Purchase Order status history
        // The timestamps are stored in UTC.
        const [historyRows] = await db.execute(`
            SELECT
                h.history_id,
                st.status_name,

                DATE_FORMAT(
                    h.changed_at,
                    '%d/%m/%Y'
                ) AS changed_date,

                DATE_FORMAT(
                    h.changed_at,
                    '%H:%i:%s'
                ) AS changed_time

            FROM purchase_order_status_history h

            JOIN statuses st
                ON h.status_id = st.status_id

            WHERE h.purchase_order_id = ?

            ORDER BY
                h.changed_at ASC,
                h.history_id ASC
        `, [order.purchase_order_id]);


        // Step 4 — Format recorded history
        const history = historyRows.map(event => ({

            history_id:
                event.history_id,

            status:
                event.status_name,

            statusBadge:
                PO_STATUS_BADGES[event.status_name] ||
                'bg-secondary',

            description:
                PO_HISTORY_DESCRIPTIONS[event.status_name] ||
                'Purchase Order status changed.',

            changedDate:
                event.changed_date,

            changedTime:
                event.changed_time

        }));


        // Identify history that starts after the Draft stage
        const hasDraftHistory = history.some(
            event => event.status === 'Draft'
        );


        // Step 5 — Render Purchase Order Details
        return res.render('project-purchase-orders/details', {

            layout: false,

            poNumber:
                order.po_number,

            supplier:
                order.supplier_name || 'Not Selected',

            notes:
                order.notes || '-',

            requiredDate:
                order.required_date_display || 'Not Set',

            orderDate:
                order.order_date_display || 'Not Set',

            expectedDeliveryDate:
                order.expected_delivery_display || 'Not Set',

            status:
                order.status_name || '-',

            statusBadge:
                PO_STATUS_BADGES[order.status_name] ||
                'bg-secondary',

            items: items.map(item => ({

                material:
                    item.material_name || '-',

                requiredDate:
                    item.required_date_display || '-',

                quantity:
                    formatQuantity(item.ordered_quantity),

                unitPrice:
                    item.agreed_unit_price === null
                        ? 'Not Set'
                        : formatMoney(item.agreed_unit_price),

                subtotal:
                    item.agreed_unit_price === null
                        ? '-'
                        : formatMoney(
                            Number(item.ordered_quantity) *
                            Number(item.agreed_unit_price)
                        )

            })),

            hasItems:
                items.length > 0,

            history,

            hasHistory:
                history.length > 0,

            incompleteHistory:
                history.length > 0 && !hasDraftHistory

        });


    } catch (err) {

        console.error('Purchase Order details:', err);

        return res.status(500).send(`

            <div class="alert alert-danger">
                Unable to load Purchase Order details.
            </div>

        `);

    }

});


// CREATE — Draft Purchase Order with permanent numbering
router.post('/:projectId/drafts/:requirementId', async (req, res) => {

    const { projectId, requirementId } = req.params;

    let connection;

    let transactionStarted = false;


    try {

        // Step 1 — Begin database transaction
        connection = await draftPool.getConnection();

        await connection.beginTransaction();

        transactionStarted = true;


        // Step 2 — Lock project and retrieve its codes
        const project = await lockProjectReference(
            connection,
            projectId
        );


        // Step 3 — Verify requirement belongs to the project
        const [requirements] = await connection.execute(`
            SELECT
                pmr.requirement_id,
                pmr.required_quantity,
                pa.project_id

            FROM project_materials_requirements pmr

            INNER JOIN project_activities pa
                ON pmr.activity_id = pa.activity_id

            WHERE pmr.requirement_id = ?
              AND pa.project_id = ?

            FOR UPDATE
        `, [
            requirementId,
            project.project_id
        ]);


        if (!requirements.length) {

            throw businessError(
                'Material requirement not found in this project.'
            );

        }


        // Step 4 — Prevent duplicate Purchase Orders
        const [existing] = await connection.execute(`
            SELECT poi.po_item_id

            FROM purchase_order_items poi

            WHERE poi.requirement_id = ?

            LIMIT 1

            FOR UPDATE
        `, [requirementId]);


        if (existing.length) {

            throw businessError(
                'This requirement is already linked to a Purchase Order.'
            );

        }


        // Step 5 — Retrieve Draft status
        const [statuses] = await connection.execute(`
            SELECT status_id

            FROM statuses

            WHERE status_type = 'Purchase Order'
              AND status_name = 'Draft'

            LIMIT 1
        `);


        if (!statuses.length) {

            throw new Error(
                'Purchase Order Draft status is missing.'
            );

        }


        // Step 6 — Generate internal UUID identifiers
        const purchaseOrderId = randomUUID();

        const poItemId = randomUUID();


        // Step 7 — Allocate the permanent Purchase Order number
        const numbering = await allocatePurchaseOrderNumber(
            connection,
            project
        );


        const poNumber = numbering.poNumber;

        const orderDate = numbering.orderDate;


        // Step 8 — Create Draft Purchase Order
        // MySQL automatically records the Draft history
        // through trg_po_history_after_insert.
        await connection.execute(`
            INSERT INTO purchase_orders (

                purchase_order_id,
                project_id,
                supplier_id,
                created_by,
                po_number,
                order_date,
                expected_delivery_date,
                status_id,
                notes

            ) VALUES (

                ?, ?, NULL, NULL, ?, ?, NULL, ?, ?

            )
        `, [
            purchaseOrderId,
            project.project_id,
            poNumber,
            orderDate,
            statuses[0].status_id,
            'Draft created from Project Material Requirement'
        ]);


        // Step 9 — Create the linked Purchase Order Item
        await connection.execute(`
            INSERT INTO purchase_order_items (

                po_item_id,
                purchase_order_id,
                supplier_material_id,
                requirement_id,
                ordered_quantity,
                agreed_unit_price

            ) VALUES (

                ?, ?, NULL, ?, ?, NULL

            )
        `, [
            poItemId,
            purchaseOrderId,
            requirements[0].requirement_id,
            requirements[0].required_quantity
        ]);


        // Step 10 — Commit the sequence, PO, item and history
        await connection.commit();

        transactionStarted = false;


        // Step 11 — Refresh Material Requirements and PO results
        res.set('HX-Trigger', JSON.stringify({

            'requirement-changed': true,

            'po-changed': true

        }));


        // Step 12 — Display success notification
        return res.send(`

            <div
                class="alert alert-success d-flex align-items-center py-2"
                role="status"
                hx-on:load="
                    setTimeout(() => this.remove(), 5000);
                ">

                <i class="bi bi-check-circle me-2"></i>

                <span class="flex-grow-1">

                    Draft Purchase Order
                    <strong>${poNumber}</strong>
                    created successfully.

                    Open the Purchase Orders tab to continue.

                </span>

                <button
                    type="button"
                    class="btn-close ms-3 flex-shrink-0"
                    data-bs-dismiss="alert"
                    aria-label="Close">
                </button>

            </div>

        `);


    } catch (err) {


        // Roll back incomplete transactions
        if (transactionStarted && connection) {

            try {

                await connection.rollback();

            } catch (rollbackErr) {

                console.error(
                    'Draft PO rollback failed:',
                    rollbackErr
                );

                connection.destroy();

                connection = null;

            }

        }


        let message =
            'Unable to create Draft Purchase Order. ' +
            'Check the server terminal.';

        let alertClass = 'alert-danger';


        if (err.isBusinessError) {

            message = err.message;

            alertClass = 'alert-warning';

        } else {

            console.error('Draft PO creation failed:', err);


            if (err.code === 'ER_DUP_ENTRY') {

                message =
                    'A Purchase Order number or identifier already exists. ' +
                    'Please contact the administrator.';

            }


            if (
                err.code === 'ER_LOCK_DEADLOCK' ||
                err.code === 'ER_LOCK_WAIT_TIMEOUT'
            ) {

                message =
                    'Another procurement operation is currently in progress. ' +
                    'Please try again.';

                alertClass = 'alert-warning';

            }

        }


        return res.send(`

            <div
                class="alert ${alertClass} d-flex align-items-center py-2"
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


    } finally {

        // Release the dedicated database connection
        if (connection) {

            connection.release();

        }

    }

});


module.exports = router;