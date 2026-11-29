
const express = require('express');
const { randomUUID } = require('node:crypto');
const mysqlPromise = require('mysql2/promise');
const config = require('../config');

const router = express.Router();

// Dedicated connections for safe Purchase Order transactions.
const draftPool = mysqlPromise.createPool({
    ...config.db,
    waitForConnections: true,
    connectionLimit: 5
});

const PAGE_SIZE_OPTIONS = [25, 50, 100];
const DEFAULT_PAGE_SIZE = 25;

// Purchase Order status colors
const PO_STATUS_BADGES = {
    Draft: 'bg-secondary',
    Issued: 'bg-primary',
    Confirmed: 'bg-info text-dark',
    Completed: 'bg-success',
    Cancelled: 'bg-danger'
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
function buildListUrl(projectId, keyword, statusId, pageSize, page) {
    const params = new URLSearchParams({
        project_id: projectId,
        q: keyword,
        status_id: statusId,
        page_size: String(pageSize),
        page: String(page)
    });

    return '/project-purchase-orders/list?' + params.toString();
}


// Retrieve Purchase Orders with search, filtering, and pagination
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
        SELECT status_id, status_name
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


    // Step 4 — Retrieve the selected page
    //
    // For Draft POs, the supplier_material_id is NULL.
    // Retrieve the material through the original requirement
    // until Procurement selects a supplier.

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
                po.order_date,
                '%d/%m/%Y'
            ) AS order_date_display,

            DATE_FORMAT(
                po.expected_delivery_date,
                '%d/%m/%Y'
            ) AS expected_delivery_display,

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
            po.expected_delivery_date,
            st.status_name

        ORDER BY
            po.order_date DESC,
            po.purchase_order_id DESC

        LIMIT ${pageSize}
        OFFSET ${offset}
    `, params);


    // Step 5 — Prepare Purchase Orders for Handlebars
    const displayOrders = orders.map(order => ({

        purchase_order_id: order.purchase_order_id,

        poNumber:
            order.po_number || order.purchase_order_id,

        materials:
            order.materials_display || '-',

        supplier:
            order.supplier_name || 'Not Selected',

        orderDate:
            order.order_date_display || '-',

        expectedDeliveryDate:
            order.expected_delivery_display || '-',

        status:
            order.status_name || '-',

        statusBadge:
            PO_STATUS_BADGES[order.status_name] || 'bg-secondary',

        // Draft prices are not yet negotiated.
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


// READ — Expanded Purchase Order details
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


        // Step 1 — Verify the PO belongs to the project
        const [orders] = await db.execute(`
            SELECT
                po.purchase_order_id,
                s.supplier_name,
                po.notes

            FROM purchase_orders po

            LEFT JOIN suppliers s
                ON po.supplier_id = s.supplier_id

            WHERE po.purchase_order_id = ?
              AND po.project_id = ?
        `, [req.params.id, projectId]);

        if (!orders.length) {
            return res.status(404).send(`
                <div class="alert alert-warning">
                    Purchase Order not found.
                </div>
            `);
        }


        // Step 2 — Retrieve historical and Draft PO items
        const [items] = await db.execute(`
            SELECT
                poi.po_item_id,
                poi.ordered_quantity,
                poi.agreed_unit_price,
                m.material_name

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
        `, [req.params.id]);


        // Step 3 — Render the existing Details template
        return res.render('project-purchase-orders/details', {

            layout: false,

            supplier:
                orders[0].supplier_name || 'Not Selected',

            notes:
                orders[0].notes || '-',

            items: items.map(item => ({

                material:
                    item.material_name || '-',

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

            hasItems: items.length > 0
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


// Phase B4.2 — CREATE: Draft Purchase Order from a requirement
router.post('/:projectId/drafts/:requirementId', async (req, res) => {

    const { projectId, requirementId } = req.params;

    let connection;
    let transactionStarted = false;

    try {

        // Step 1 — Begin database transaction
        connection = await draftPool.getConnection();

        await connection.beginTransaction();
        transactionStarted = true;


        // Step 2 — Verify requirement belongs to the project
        // FOR UPDATE prevents simultaneous duplicate creation.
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
        `, [requirementId, projectId]);


        if (!requirements.length) {

            await connection.rollback();
            transactionStarted = false;

            return res.send(`
                <div class="alert alert-warning">
                    Material requirement not found in this project.
                </div>
            `);
        }


        // Step 3 — Prevent duplicate Purchase Orders
        const [existing] = await connection.execute(`
            SELECT poi.po_item_id

            FROM purchase_order_items poi

            WHERE poi.requirement_id = ?

            LIMIT 1
        `, [requirementId]);


        if (existing.length) {

            await connection.rollback();
            transactionStarted = false;

            return res.send(`
                <div class="alert alert-warning">
                    This requirement is already linked to a Purchase Order.
                </div>
            `);
        }


        // Step 4 — Retrieve Draft status from the database
        const [statuses] = await connection.execute(`
            SELECT status_id

            FROM statuses

            WHERE status_type = 'Purchase Order'
              AND status_name = 'Draft'

            LIMIT 1
        `);


        if (!statuses.length) {
            throw new Error('Purchase Order Draft status is missing.');
        }


        // Step 5 — Generate identifiers
        const purchaseOrderId = randomUUID();
        const poItemId = randomUUID();

        // Maximum 29 characters, compatible with po_number VARCHAR(30)
        const poNumber =
            'PO-D-' +
            randomUUID()
                .replace(/-/g, '')
                .slice(0, 24)
                .toUpperCase();


        // Step 6 — Create Draft PO without selecting a supplier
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
                ?, ?, NULL, NULL, ?, CURDATE(), NULL, ?, ?
            )
        `, [
            purchaseOrderId,
            projectId,
            poNumber,
            statuses[0].status_id,
            'Draft created from Project Material Requirement'
        ]);


        // Step 7 — Create the item linked to the requirement
        // Supplier and agreed price remain NULL until selection.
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
            requirementId,
            requirements[0].required_quantity
        ]);


        // Step 8 — Commit both records together
        await connection.commit();
        transactionStarted = false;


        // Step 9 — Refresh linked requirement and PO results
        res.set('HX-Trigger', JSON.stringify({
            'requirement-changed': true,
            'po-changed': true
        }));


        return res.send(`
            <div class="alert alert-success alert-dismissible fade show"
                role="alert">

                Draft Purchase Order
                <strong>${poNumber}</strong>
                created successfully.

                Open the Purchase Orders tab to continue supplier
                selection in the next phase.

                <button type="button"
                    class="btn-close"
                    data-bs-dismiss="alert">
                </button>

            </div>
        `);

    } catch (err) {

        // Roll back any incomplete insert
        if (transactionStarted && connection) {

            try {
                await connection.rollback();

            } catch (rollbackErr) {
                console.error(
                    'Draft PO rollback failed:',
                    rollbackErr
                );
            }
        }

        console.error('Draft PO creation failed:', err);

        // Show an error in the HTMX target.
        return res.send(`
            <div class="alert alert-danger">
                Unable to create Draft Purchase Order.
                Check the server terminal.
            </div>
        `);

    } finally {

        if (connection) {
            connection.release();
        }
    }
});

module.exports = router;
