const express = require('express');
const { randomUUID } = require('node:crypto');
const mysqlPromise = require('mysql2/promise');
const config = require('../config');

const router = express.Router();

const poNav = require('../services/po-workspace-navigation');


// Dedicated connections for safe Purchase Order transactions
const draftPool = mysqlPromise.createPool({
    ...config.db,
    waitForConnections: true,
    connectionLimit: 5
});


const PAGE_SIZE_OPTIONS = [25, 50, 100];
const DEFAULT_PAGE_SIZE = 25;
const MAX_PO_SEQUENCE = 99999;


/* ==========================================
   PURCHASE ORDER STATUS CONFIGURATION
========================================== */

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


/* ==========================================
   FORMATTING AND NAVIGATION HELPERS
========================================== */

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


// Create a business validation error
function businessError(message) {

    const error = new Error(message);

    error.isBusinessError = true;

    return error;

}


/* ==========================================
   PROJECT REFERENCE VALIDATION
========================================== */

// Retrieve and lock company and project codes
async function lockProjectReference(
    connection,
    projectId
) {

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

        throw businessError(
            'Project not found.'
        );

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


/* ==========================================
   PERMANENT PURCHASE ORDER NUMBERING
========================================== */

// Allocate the next annual Purchase Order number
async function allocatePurchaseOrderNumber(
    connection,
    project
) {

    /* ==========================================
       STEP 1 — RETRIEVE CREATION DATE
    ========================================== */

    // Retrieve one consistent UTC creation date
    const [dateRows] = await connection.execute(`

        SELECT
            DATE_FORMAT(
                UTC_DATE(),
                '%Y-%m-%d'
            ) AS order_date

    `);


    const orderDate =
        dateRows[0].order_date;

    const poYear =
        Number(orderDate.substring(0, 4));


    if (
        !Number.isInteger(poYear) ||
        poYear < 1000 ||
        poYear > 9999
    ) {

        throw new Error(
            'Invalid Purchase Order creation year.'
        );

    }


    /* ==========================================
       STEP 2 — INITIALIZE ANNUAL SEQUENCE
    ========================================== */

    // Existing sequence values will not be reset
    await connection.execute(`

        INSERT INTO purchase_order_sequence (
            project_id,
            po_year,
            last_number
        )

        VALUES (?, ?, 0)

        ON DUPLICATE KEY UPDATE
            last_number =
                purchase_order_sequence.last_number

    `, [
        project.project_id,
        poYear
    ]);


    /* ==========================================
       STEP 3 — LOCK ANNUAL SEQUENCE
    ========================================== */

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


    const lastNumber =
        Number(sequenceRows[0].last_number);

    const nextNumber =
        lastNumber + 1;


    /* ==========================================
       STEP 4 — VALIDATE NUMBERING LIMIT
    ========================================== */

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


    /* ==========================================
       STEP 5 — GENERATE PERMANENT PO NUMBER
    ========================================== */

    // Format: PO-YYYY-CXXXX-PXXXX-XXXXX
    const poNumber = [
        'PO',
        String(poYear),
        project.company_code,
        project.project_code,
        String(nextNumber).padStart(5, '0')
    ].join('-');


    /* ==========================================
       STEP 6 — UPDATE ANNUAL SEQUENCE
    ========================================== */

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


    /* ==========================================
       STEP 7 — RETURN PO NUMBERING
    ========================================== */

    return {
        poNumber,
        poYear,
        orderDate,
        sequenceNumber: nextNumber
    };

}


/* ==========================================
   PURCHASE ORDER SEARCH AND PAGINATION
========================================== */

async function findPurchaseOrders(query) {

    const projectId = String(
        query.project_id || ''
    ).trim();

    const keyword = String(
        query.q || ''
    ).trim();

    const statusId = String(
        query.status_id || ''
    ).trim();


    // Validate project ID
    if (!projectId) {

        const error = new Error(
            'Project ID is required.'
        );

        error.status = 400;

        throw error;

    }


    // Validate page size
    const size = Number(query.page_size);

    const pageSize =
        PAGE_SIZE_OPTIONS.includes(size)
            ? size
            : DEFAULT_PAGE_SIZE;


    // Validate requested page
    const requestedPage = Math.max(
        parseInt(query.page, 10) || 1,
        1
    );


    const db = router.connection.promise();


    /* ==========================================
       STEP 1 — RETRIEVE PO STATUSES
    ========================================== */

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


    /* ==========================================
       STEP 2 — BUILD SEARCH AND STATUS FILTERS
    ========================================== */

    const conditions = [
        'po.project_id = ?'
    ];

    const params = [
        projectId
    ];


    // Search by PO number or supplier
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

        conditions.push(
            'po.status_id = ?'
        );

        params.push(statusId);

    }


    const whereSQL =
        conditions.join(' AND ');


    /* ==========================================
       STEP 3 — COUNT PURCHASE ORDERS
    ========================================== */

    const [countRows] = await db.execute(`

        SELECT COUNT(*) AS total

        FROM purchase_orders po

        LEFT JOIN suppliers s
            ON po.supplier_id = s.supplier_id

        WHERE ${whereSQL}

    `, params);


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


    /* ==========================================
       STEP 4 — RETRIEVE PURCHASE ORDERS
    ========================================== */

    // Required Date is inherited from the
    // original project material requirement.
    //
    // For historical POs with multiple items,
    // use the earliest required date.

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
            ON po.supplier_id =
               s.supplier_id

        LEFT JOIN statuses st
            ON po.status_id =
               st.status_id

        LEFT JOIN purchase_order_items poi
            ON po.purchase_order_id =
               poi.purchase_order_id

        LEFT JOIN supplier_materials sm
            ON poi.supplier_material_id =
               sm.supplier_material_id

        LEFT JOIN project_materials_requirements pmr
            ON poi.requirement_id =
               pmr.requirement_id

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


    /* ==========================================
       STEP 5 — FORMAT PURCHASE ORDERS
    ========================================== */

    const displayOrders = orders.map(order => ({

        purchase_order_id:
            order.purchase_order_id,

        poNumber:
            order.po_number ||
            order.purchase_order_id,

        materials:
            order.materials_display || '-',

        supplier:
            order.supplier_name ||
            'Not Selected',

        requiredDate:
            order.required_date_display || '-',

        status:
            order.status_name || '-',

        statusBadge:
            PO_STATUS_BADGES[order.status_name] ||
            'bg-secondary',

        totalAmount:

            order.status_name === 'Draft' &&
                !order.supplier_id

                ? '-'

                : formatMoney(
                    order.total_amount
                ),

        collapseId:
            'po-details-' +
            order.purchase_order_id,

        contentId:
            'po-content-' +
            order.purchase_order_id,

        detailsUrl:
            '/project-purchase-orders/' +
            encodeURIComponent(
                String(order.purchase_order_id)
            ) +
            '/items?project_id=' +
            encodeURIComponent(projectId)

    }));


    /* ==========================================
       STEP 6 — PREPARE PAGINATION
    ========================================== */

    const visibleCount = Math.min(
        5,
        totalPages
    );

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

            active:
                number === page,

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


    /* ==========================================
       STEP 7 — RETURN PURCHASE ORDER VIEW DATA
    ========================================== */

    return {

        project_id:
            projectId,

        q:
            keyword,

        statuses: statuses.map(status => ({

            status_id:
                status.status_id,

            status_name:
                status.status_name,

            selected:
                String(status.status_id) ===
                statusId

        })),

        pageSizeOptions:
            PAGE_SIZE_OPTIONS.map(value => ({

                value,

                selected:
                    value === pageSize

            })),

        orders:
            displayOrders,

        total,

        showPagination:
            totalPages > 1,

        hasPrevious:
            page > 1,

        hasNext:
            page < totalPages,

        pages,

        firstUrl:
            urlFor(1),

        previousUrl:
            urlFor(
                Math.max(page - 1, 1)
            ),

        nextUrl:
            urlFor(
                Math.min(page + 1, totalPages)
            ),

        lastUrl:
            urlFor(totalPages),

        startRecord:
            total === 0
                ? 0
                : offset + 1,

        endRecord:
            Math.min(
                offset + pageSize,
                total
            )

    };

}


/* ==========================================
   PURCHASE ORDER LIST ERROR HANDLER
========================================== */

function sendListError(res, err) {

    console.error(
        'Project Purchase Orders:',
        err
    );

    return res.status(err.status || 500).send(`

        <div class="alert alert-danger">

            ${err.status === 400

            ? 'Project ID is required.'

            : 'Unable to retrieve purchase orders. Check the server terminal.'

        }

        </div>

    `);

}


/* ==========================================
   READ — MAIN PURCHASE ORDERS SECTION

   B4.3.3b — NAVIGATION PERSISTENCE
========================================== */

router.get('/', async (req, res) => {

    try {

        const data = await findPurchaseOrders(
            req.query
        );


        // Clear supplier comparison navigation
        // only when explicitly returning to the PO list.
        if (
            req.query.workspace_nav === '1' &&
            req.get('HX-Request')
        ) {

            res.set(
                'HX-Replace-Url',
                poNav.workspaceUrl(
                    data.project_id,
                    '',
                    null,
                    data.q
                )
            );

        }


        return res.render(
            'project-purchase-orders/index',
            {
                layout: false,
                ...data
            }
        );


    } catch (err) {

        return sendListError(
            res,
            err
        );

    }

});


/* ==========================================
   READ — FILTERED RESULTS AND PAGINATION
========================================== */

router.get('/list', async (req, res) => {

    try {

        const data = await findPurchaseOrders(
            req.query
        );

        return res.render(
            'project-purchase-orders/results',
            {
                layout: false,
                ...data
            }
        );


    } catch (err) {

        return sendListError(
            res,
            err
        );

    }

});


/* ==========================================
   SHARED PURCHASE ORDER DETAILS RENDERER

   B4.3.4 — DRAFT REVIEW INTEGRATION
========================================== */

// Used by:
// 1. GET — Expanded Purchase Order Details
// 2. POST — Save Draft Purchase Order
//
// Both operations render the same details template,
// allowing the expanded PO row to remain open.

async function renderPurchaseOrderDetails(
    req,
    res
) {

    const projectId = String(
        req.query.project_id || ''
    ).trim();

    const poId = String(
        req.params.id || ''
    ).trim();


    if (!projectId) {

        return res.status(400).send(
            'Project ID is required.'
        );

    }


    try {

        const db = router.connection.promise();


        /* ==========================================
           STEP 1 — RETRIEVE GENERAL PO INFORMATION
        ========================================== */

        const [orders] = await db.execute(`

            SELECT
                po.purchase_order_id,
                po.project_id,
                po.po_number,
                po.supplier_id,
                po.notes,

                s.supplier_name,

                st.status_name,
                st.status_type,

                DATE_FORMAT(
                    po.order_date,
                    '%d/%m/%Y'
                ) AS order_date_display,

                DATE_FORMAT(
                    po.order_date,
                    '%Y-%m-%d'
                ) AS order_date_input,

                DATE_FORMAT(
                    po.expected_delivery_date,
                    '%d/%m/%Y'
                ) AS expected_delivery_display,

                DATE_FORMAT(
                    po.expected_delivery_date,
                    '%Y-%m-%d'
                ) AS expected_delivery_input,

                (
                    SELECT DATE_FORMAT(
                        MIN(pmr.required_date),
                        '%d/%m/%Y'
                    )

                    FROM purchase_order_items poi

                    JOIN project_materials_requirements pmr
                        ON poi.requirement_id =
                           pmr.requirement_id

                    WHERE poi.purchase_order_id =
                          po.purchase_order_id

                ) AS required_date_display,

                (
                    SELECT DATE_FORMAT(
                        MIN(pmr.required_date),
                        '%Y-%m-%d'
                    )

                    FROM purchase_order_items poi

                    JOIN project_materials_requirements pmr
                        ON poi.requirement_id =
                           pmr.requirement_id

                    WHERE poi.purchase_order_id =
                          po.purchase_order_id

                ) AS required_date_input

            FROM purchase_orders po

            LEFT JOIN suppliers s
                ON po.supplier_id =
                   s.supplier_id

            LEFT JOIN statuses st
                ON po.status_id =
                   st.status_id

            WHERE po.purchase_order_id = ?
              AND po.project_id = ?

        `, [
            poId,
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


        /* ==========================================
           STEP 2 — RETRIEVE PURCHASE ORDER ITEMS
        ========================================== */

        const [items] = await db.execute(`

            SELECT
                poi.po_item_id,
                poi.supplier_material_id,
                poi.ordered_quantity,
                poi.agreed_unit_price,

                m.material_name,

                DATE_FORMAT(
                    pmr.required_date,
                    '%d/%m/%Y'
                ) AS required_date_display

            FROM purchase_order_items poi

            LEFT JOIN supplier_materials sm
                ON poi.supplier_material_id =
                   sm.supplier_material_id

            LEFT JOIN project_materials_requirements pmr
                ON poi.requirement_id =
                   pmr.requirement_id

            LEFT JOIN materials m
                ON m.material_id = COALESCE(
                    sm.material_id,
                    pmr.material_id
                )

            WHERE poi.purchase_order_id = ?

            ORDER BY
                m.material_name,
                poi.po_item_id

        `, [
            order.purchase_order_id
        ]);


        /* ==========================================
           STEP 3 — RETRIEVE PO STATUS HISTORY
        ========================================== */

        // Timestamps are stored in UTC.
        // The existing Handlebars template converts
        // them into browser-local time.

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
                ON h.status_id =
                   st.status_id

            WHERE h.purchase_order_id = ?

            ORDER BY
                h.changed_at ASC,
                h.history_id ASC

        `, [
            order.purchase_order_id
        ]);


        /* ==========================================
           STEP 4 — FORMAT PO STATUS HISTORY
        ========================================== */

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


        const hasDraftHistory = history.some(
            event => event.status === 'Draft'
        );


        /* ==========================================
           STEP 5 — DETERMINE DRAFT REVIEW ACCESS
        ========================================== */

        // Only Draft Purchase Orders can be edited.

        const isDraft =

            order.status_type === 'Purchase Order' &&

            order.status_name === 'Draft';


        // Supplier selection remains restricted to
        // single-item Draft Purchase Orders.

        const canSelectSupplier =
            isDraft && items.length === 1;


        // Expected Delivery Date and Procurement Notes
        // can be edited while the PO remains Draft.

        const canEditDraft = isDraft;


        /* ==========================================
           STEP 6 — VALIDATE SUPPLIER ASSIGNMENT
        ========================================== */

        // Check whether the PO has an assigned
        // supplier, linked Marketplace listing,
        // and a recorded unit price.
        //
        // Full eligibility will be revalidated
        // during the future Issue PO operation.

        const hasAssignedSupplier = Boolean(

            order.supplier_id &&

            items.length === 1 &&

            items[0].supplier_material_id &&

            items[0].agreed_unit_price !== null &&

            Number(items[0].agreed_unit_price) >= 0

        );


        /* ==========================================
           STEP 7 — PREPARE DRAFT REVIEW FORM
        ========================================== */

        // Use ISO date values for the HTML date input.
        // Display dates remain in DD/MM/YYYY format.

        let expectedDeliveryInput =
            order.expected_delivery_input || '';

        let notesInput =
            order.notes || '';


        // Preserve submitted values when saving fails.
        const submittedInput =
            res.locals.draftReviewInput;


        if (
            canEditDraft &&
            submittedInput
        ) {

            if (
                typeof submittedInput.expectedDeliveryDate
                === 'string'
            ) {

                expectedDeliveryInput =
                    submittedInput.expectedDeliveryDate;

            }


            if (
                typeof submittedInput.notes === 'string'
            ) {

                notesInput =
                    submittedInput.notes;

            }

        }


        /* ==========================================
           STEP 8 — CHECK DELIVERY SCHEDULE
        ========================================== */

        // Late delivery is allowed but produces
        // a warning for the Procurement Officer.

        const isLateDelivery = Boolean(

            expectedDeliveryInput &&

            order.required_date_input &&

            expectedDeliveryInput >
            order.required_date_input

        );


        // Identify whether the saved delivery date
        // is later than the required material date.

        const isSavedDeliveryLate = Boolean(

            order.expected_delivery_input &&

            order.required_date_input &&

            order.expected_delivery_input >
            order.required_date_input

        );


        /* ==========================================
           STEP 9 — CALCULATE PURCHASE ORDER TOTAL
        ========================================== */

        // Do not display a completed total while
        // any Purchase Order item has no agreed price.

        const hasCompletePricing =

            items.length > 0 &&

            items.every(item =>

                item.agreed_unit_price !== null &&

                Number.isFinite(
                    Number(item.agreed_unit_price)
                ) &&

                Number(item.agreed_unit_price) >= 0

            );


        const totalAmount = hasCompletePricing

            ? items.reduce((total, item) =>

                total +

                Number(item.ordered_quantity) *
                Number(item.agreed_unit_price),

                0

            )

            : null;


        /* ==========================================
           STEP 10 — PREPARE DRAFT REVIEW URL
        ========================================== */

        const draftReviewUrl =

            '/project-purchase-orders/' +

            encodeURIComponent(
                order.purchase_order_id
            ) +

            '/draft-review?project_id=' +

            encodeURIComponent(projectId);


        // Match the existing PO details content
        // container generated by findPurchaseOrders().

        const detailsContentId =

            'po-content-' +

            order.purchase_order_id;


        /* ==========================================
           STEP 11 — PREPARE REVIEW NOTIFICATION
        ========================================== */

        // Provided by the Draft Review service
        // after a successful or unsuccessful save.

        const draftReviewNotification =

            res.locals.draftReviewNotification ||

            null;


        /* ==========================================
           STEP 12 — RENDER PURCHASE ORDER DETAILS
        ========================================== */

        return await new Promise((resolve, reject) => {

            res.render(

                'project-purchase-orders/details',

                {

                    layout: false,


                    /* ======================================
                       PURCHASE ORDER IDENTIFIERS
                    ====================================== */

                    purchaseOrderId:
                        order.purchase_order_id,

                    projectId,

                    detailsContentId,


                    /* ======================================
                       SUPPLIER SELECTION
                    ====================================== */

                    canSelectSupplier,

                    hasAssignedSupplier,

                    supplierSelectionLabel:

                        order.supplier_name

                            ? 'Change Supplier'

                            : 'Select Supplier',

                    supplierSelectionUrl:

                        poNav.selectionUrl(
                            projectId,
                            order.purchase_order_id
                        ),


                    /* ======================================
                       GENERAL PO INFORMATION
                    ====================================== */

                    poNumber:
                        order.po_number,

                    supplier:
                        order.supplier_name ||
                        'Not Selected',

                    notes:
                        order.notes || '-',

                    requiredDate:
                        order.required_date_display ||
                        'Not Set',

                    orderDate:
                        order.order_date_display ||
                        'Not Set',

                    expectedDeliveryDate:
                        order.expected_delivery_display ||
                        'Not Set',

                    status:
                        order.status_name || '-',

                    statusBadge:
                        PO_STATUS_BADGES[order.status_name] ||
                        'bg-secondary',

                    totalAmount:

                        totalAmount === null

                            ? '-'

                            : formatMoney(totalAmount),

                    hasCompletePricing,

                    isSavedDeliveryLate,


                    /* ======================================
                       DRAFT REVIEW FORM
                    ====================================== */

                    isDraft,

                    canEditDraft,

                    draftReviewUrl,

                    expectedDeliveryInput,

                    notesInput,

                    minimumDeliveryDate:
                        order.order_date_input || '',

                    requiredDateInput:
                        order.required_date_input || '',

                    isLateDelivery,

                    hasSavedDeliveryDate:
                        Boolean(order.expected_delivery_input),

                    draftReviewNotification,


                    /* ======================================
                       PURCHASE ORDER ITEMS
                    ====================================== */

                    items: items.map(item => ({

                        material:
                            item.material_name || '-',

                        requiredDate:
                            item.required_date_display || '-',

                        quantity:
                            formatQuantity(
                                item.ordered_quantity
                            ),

                        unitPrice:

                            item.agreed_unit_price === null

                                ? 'Not Set'

                                : formatMoney(
                                    item.agreed_unit_price
                                ),

                        subtotal:

                            item.agreed_unit_price === null

                                ? '-'

                                : formatMoney(

                                    Number(
                                        item.ordered_quantity
                                    ) *

                                    Number(
                                        item.agreed_unit_price
                                    )

                                )

                    })),

                    hasItems:
                        items.length > 0,


                    /* ======================================
                       PURCHASE ORDER STATUS HISTORY
                    ====================================== */

                    history,

                    hasHistory:
                        history.length > 0,

                    incompleteHistory:

                        history.length > 0 &&

                        !hasDraftHistory

                },

                (renderError, html) => {

                    if (renderError) {

                        return reject(renderError);

                    }

                    return resolve(
                        res.send(html)
                    );

                }

            );

        });


    } catch (err) {

        console.error(
            'Purchase Order details:',
            err
        );


        // A committed Draft update must not be
        // reported as a failed database operation
        // just because refreshing the view failed.

        if (
            res.locals.draftReviewNotification?.success
        ) {

            return res.status(200).send(`

                <div class="alert alert-warning">

                    <i class="bi bi-exclamation-triangle me-2"></i>

                    The Draft Purchase Order was saved,
                    but its details could not be refreshed.

                    Please reopen the Purchase Orders tab
                    to view the saved information.

                </div>

            `);

        }


        return res.status(500).send(`

            <div class="alert alert-danger">

                Unable to load Purchase Order details.

            </div>

        `);

    }

}


/* ==========================================
   READ — EXPANDED PURCHASE ORDER DETAILS
========================================== */

// Reuse the shared details renderer.

router.get(
    '/:id/items',
    renderPurchaseOrderDetails
);


/* ==========================================
   CREATE — DRAFT PURCHASE ORDER
   WITH PERMANENT NUMBERING
========================================== */

router.post(

    '/:projectId/drafts/:requirementId',

    async (req, res) => {

        const {
            projectId,
            requirementId
        } = req.params;


        let connection;

        let transactionStarted = false;


        try {

            /* ==========================================
               STEP 1 — BEGIN DATABASE TRANSACTION
            ========================================== */

            connection =
                await draftPool.getConnection();

            await connection.beginTransaction();

            transactionStarted = true;


            /* ==========================================
               STEP 2 — LOCK PROJECT REFERENCE
            ========================================== */

            const project =
                await lockProjectReference(
                    connection,
                    projectId
                );


            /* ==========================================
               STEP 3 — VALIDATE MATERIAL REQUIREMENT
            ========================================== */

            const [requirements] =
                await connection.execute(`

                    SELECT
                        pmr.requirement_id,
                        pmr.required_quantity,
                        pa.project_id

                    FROM project_materials_requirements pmr

                    INNER JOIN project_activities pa
                        ON pmr.activity_id =
                           pa.activity_id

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


            /* ==========================================
               STEP 4 — PREVENT DUPLICATE POs
            ========================================== */

            // One material requirement is linked
            // to one Purchase Order.

            const [existing] =
                await connection.execute(`

                    SELECT poi.po_item_id

                    FROM purchase_order_items poi

                    WHERE poi.requirement_id = ?

                    LIMIT 1

                    FOR UPDATE

                `, [
                    requirementId
                ]);


            if (existing.length) {

                throw businessError(
                    'This requirement is already linked to a Purchase Order.'
                );

            }


            /* ==========================================
               STEP 5 — RETRIEVE DRAFT STATUS
            ========================================== */

            const [statuses] =
                await connection.execute(`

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


            /* ==========================================
               STEP 6 — GENERATE INTERNAL UUIDs
            ========================================== */

            const purchaseOrderId =
                randomUUID();

            const poItemId =
                randomUUID();


            /* ==========================================
               STEP 7 — ALLOCATE PERMANENT PO NUMBER
            ========================================== */

            const numbering =
                await allocatePurchaseOrderNumber(
                    connection,
                    project
                );

            const poNumber =
                numbering.poNumber;

            const orderDate =
                numbering.orderDate;


            /* ==========================================
               STEP 8 — CREATE DRAFT PURCHASE ORDER
            ========================================== */

            // MySQL automatically records Draft history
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


            /* ==========================================
               STEP 9 — CREATE PURCHASE ORDER ITEM
            ========================================== */

            // Ordered quantity is inherited from
            // the original material requirement.
            //
            // Supplier listing and agreed unit price
            // are assigned through the Marketplace.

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


            /* ==========================================
               STEP 10 — COMMIT DATABASE TRANSACTION
            ========================================== */

            await connection.commit();

            transactionStarted = false;


            /* ==========================================
               STEP 11 — REFRESH RELATED SECTIONS
            ========================================== */

            res.set(

                'HX-Trigger',

                JSON.stringify({

                    'requirement-changed': true,

                    'po-changed': true

                })

            );


            /* ==========================================
               STEP 12 — DISPLAY SUCCESS NOTIFICATION
            ========================================== */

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

            /* ==========================================
               ROLLBACK INCOMPLETE TRANSACTION
            ========================================== */

            if (
                transactionStarted &&
                connection
            ) {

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


            /* ==========================================
               PREPARE ERROR MESSAGE
            ========================================== */

            let message =

                'Unable to create Draft Purchase Order. ' +

                'Check the server terminal.';


            let alertClass =
                'alert-danger';


            if (err.isBusinessError) {

                message =
                    err.message;

                alertClass =
                    'alert-warning';

            } else {

                console.error(
                    'Draft PO creation failed:',
                    err
                );


                // Duplicate PO number or identifier
                if (err.code === 'ER_DUP_ENTRY') {

                    message =

                        'A Purchase Order number or identifier already exists. ' +

                        'Please contact the administrator.';

                }


                // Concurrent procurement operation
                if (
                    err.code === 'ER_LOCK_DEADLOCK' ||
                    err.code === 'ER_LOCK_WAIT_TIMEOUT'
                ) {

                    message =

                        'Another procurement operation is currently in progress. ' +

                        'Please try again.';

                    alertClass =
                        'alert-warning';

                }

            }


            /* ==========================================
               DISPLAY ERROR NOTIFICATION
            ========================================== */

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

            /* ==========================================
               RELEASE DATABASE CONNECTION
            ========================================== */

            if (connection) {

                connection.release();

            }

        }

    }

);


/* ==========================================
   B4.3.3 — REGISTER SUPPLIER ASSIGNMENT
========================================== */

require('../services/po-supplier-assignment')({

    router,

    draftPool,

    findPurchaseOrders

});


/* ==========================================
   B4.3.4 — REGISTER DRAFT REVIEW
========================================== */

require('../services/po-draft-review')({

    router,

    draftPool,

    renderPurchaseOrderDetails

});


module.exports = router;