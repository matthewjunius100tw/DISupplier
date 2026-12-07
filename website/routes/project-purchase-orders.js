const express = require('express');
const { randomUUID } = require('node:crypto');
const mysqlPromise = require('mysql2/promise');
const config = require('../config');

const router = express.Router();

const auth = require('../utils/auth');

const {
    requireProjectAccess,
    requireProjectQueryAccess
} = require('../utils/project-access');

const poNav = require('../services/po-workspace-navigation');


// Dedicated database connections for procurement transactions.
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

const PO_STATUS_BADGES = {
    Draft: 'bg-secondary',
    Issued: 'bg-primary',
    Confirmed: 'bg-info text-dark',
    Completed: 'bg-success',
    Cancelled: 'bg-danger'
};

const PO_HISTORY_DESCRIPTIONS = {
    Draft: 'Purchase Order created.',
    Issued: 'Purchase Order formally issued.',
    Confirmed: 'Purchase Order confirmed.',
    Completed: 'Purchase Order marked as completed.',
    Cancelled: 'Purchase Order cancelled.'
};


/* ==========================================
   FORMATTING AND VALIDATION HELPERS
========================================== */

function formatMoney(value) {
    return Number(value || 0).toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    });
}

function formatQuantity(value) {
    return Number(value || 0).toLocaleString('en-US', {
        maximumFractionDigits: 3
    });
}

function isValidDate(value) {
    if (
        typeof value !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(value)
    ) {
        return false;
    }

    const date = new Date(value + 'T00:00:00Z');

    return (
        !Number.isNaN(date.getTime()) &&
        date.toISOString().slice(0, 10) === value &&
        Number(value.slice(0, 4)) >= 1000
    );
}

function businessError(message) {
    const error = new Error(message);
    error.isBusinessError = true;
    return error;
}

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


/* ==========================================
   PROJECT REFERENCE VALIDATION
========================================== */

async function lockProjectReference(connection, projectId, user) {
    const [projects] = await connection.execute(`
        SELECT
            p.project_id,
            p.project_code,
            p.company_id,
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

    if (!auth.canAccessCompany(user, project.company_id)) {

        throw businessError('Project not found.');

    }

    // Validate company and project codes.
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

async function allocatePurchaseOrderNumber(connection, project) {

    // Retrieve one consistent UTC creation date.
    const [dateRows] = await connection.execute(`
        SELECT DATE_FORMAT(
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

    // Initialize the annual sequence without resetting it.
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

    // Lock the annual sequence.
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

    // Permanent format: PO-YYYY-CXXXX-PXXXX-XXXXX.
    const poNumber = [
        'PO',
        String(poYear),
        project.company_code,
        project.project_code,
        String(nextNumber).padStart(5, '0')
    ].join('-');

    // Update the sequence within the existing transaction.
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

    if (!projectId) {
        const error = new Error(
            'Project ID is required.'
        );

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


    // Retrieve Purchase Order statuses.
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


    // Build project-scoped filters.
    const conditions = [
        'po.project_id = ?'
    ];

    const params = [
        projectId
    ];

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


    // Count matching Purchase Orders.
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

    const page = Math.min(
        requestedPage,
        totalPages
    );

    const offset = (page - 1) * pageSize;


    /* ==========================================
       RETRIEVE PURCHASE ORDERS

       IMPORTANT:
       Total amount always uses agreed_unit_price,
       never the current Marketplace price.
    ========================================== */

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


    // Format Purchase Order records.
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
            order.status_name === 'Draft' &&
                !order.supplier_id
                ? '-'
                : formatMoney(order.total_amount),

        collapseId:
            'po-details-' + order.purchase_order_id,

        contentId:
            'po-content-' + order.purchase_order_id,

        detailsUrl:
            '/project-purchase-orders/' +
            encodeURIComponent(order.purchase_order_id) +
            '/items?project_id=' +
            encodeURIComponent(projectId)
    }));


    // Five-button sliding pagination window.
    const visibleCount = Math.min(5, totalPages);

    const firstVisiblePage = Math.max(
        1,
        Math.min(
            page - 2,
            totalPages - visibleCount + 1
        )
    );

    const urlFor = number =>
        buildListUrl(
            projectId,
            keyword,
            statusId,
            pageSize,
            number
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
            url: urlFor(number)
        });
    }

    return {
        project_id: projectId,
        q: keyword,

        statuses: statuses.map(status => ({
            status_id: status.status_id,
            status_name: status.status_name,
            selected: String(status.status_id) === statusId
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
========================================== */

router.get('/', requireProjectQueryAccess, async (req, res) => {
    try {
        const data = await findPurchaseOrders(
            req.query
        );

        // Clear supplier navigation when explicitly
        // returning to the normal PO workspace.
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
        return sendListError(res, err);
    }
});


/* ==========================================
   READ — FILTERED PURCHASE ORDER RESULTS
========================================== */

router.get('/list', requireProjectQueryAccess, async (req, res) => {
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
        return sendListError(res, err);
    }
});


/* ==========================================
   B4.4 — ISSUANCE READINESS

   Readiness is evaluated for Draft POs only.
   Marketplace price changes do not affect
   Issued or Confirmed Purchase Orders.
========================================== */

function prepareIssuanceReadiness(order, items, isDraft) {
    const item = items.length === 1
        ? items[0]
        : null;

    const hasValidRequirement = Boolean(
        item &&
        item.requirement_id &&
        item.requirement_material_id &&
        Number(item.requirement_in_project) === 1 &&
        Number(item.valid_quantity) === 1 &&
        isValidDate(item.required_date_input)
    );

    const hasValidAssignment = Boolean(
        item &&
        order.supplier_id &&
        item.supplier_material_id &&
        Number(item.assignment_matches) === 1
    );

    const hasValidAgreedPrice = Boolean(
        item &&
        item.agreed_unit_price !== null &&
        Number.isFinite(Number(item.agreed_unit_price)) &&
        Number(item.agreed_unit_price) >= 0
    );

    const hasAssignedSupplier =
        hasValidAssignment && hasValidAgreedPrice;


    // Supplier eligibility checks.
    const isSupplierActive = Boolean(
        item &&
        Number(item.supplier_is_active) === 1
    );

    const isMaterialActive = Boolean(
        item &&
        Number(item.material_is_active) === 1
    );

    const isListingAvailable = Boolean(
        item &&
        Number(item.is_available) === 1
    );

    const hasSufficientStock = Boolean(
        item &&
        item.available_quantity !== null &&
        Number(item.sufficient_stock) === 1
    );

    const hasValidListedPrice = Boolean(
        item &&
        item.current_listed_price !== null &&
        Number.isFinite(Number(item.current_listed_price)) &&
        Number(item.current_listed_price) >= 0
    );


    // MySQL performs exact DECIMAL price comparison.
    const priceMatches = Boolean(
        hasValidAssignment &&
        hasValidAgreedPrice &&
        hasValidListedPrice &&
        Number(item.price_matches) === 1
    );

    // Show changed-price warnings only while Draft.
    const hasPriceChanged = Boolean(
        isDraft &&
        hasValidAssignment &&
        hasValidAgreedPrice &&
        hasValidListedPrice &&
        !priceMatches
    );

    const isSupplierEligible = Boolean(
        hasValidRequirement &&
        hasValidAssignment &&
        isSupplierActive &&
        isMaterialActive &&
        isListingAvailable &&
        hasSufficientStock &&
        hasValidListedPrice
    );


    // Validate saved delivery date.
    const hasSavedDeliveryDate = Boolean(
        order.expected_delivery_input
    );

    const hasValidSavedDeliveryDate = Boolean(
        isValidDate(order.expected_delivery_input) &&
        isValidDate(order.order_date_input) &&
        order.expected_delivery_input >= order.order_date_input
    );


    // Preliminary readiness only.
    // The issuance service independently validates
    // all conditions using locked database records.
    const canIssuePurchaseOrder = Boolean(
        isDraft &&
        hasValidRequirement &&
        hasAssignedSupplier &&
        isSupplierEligible &&
        priceMatches &&
        hasValidSavedDeliveryDate
    );


    // Checklist displayed inside Draft Review.
    const readinessChecks = [
        {
            label: 'Material requirement and quantity validated',
            passed: hasValidRequirement
        },
        {
            label: 'Supplier assigned',
            passed: hasValidAssignment
        },
        {
            label: 'Supplier and material are active',
            passed: isSupplierActive && isMaterialActive
        },
        {
            label: 'Supplier listing is available',
            passed: isListingAvailable
        },
        {
            label: 'Sufficient supplier inventory',
            passed: hasSufficientStock
        },
        {
            label: 'Agreed price matches current supplier price',
            passed: priceMatches
        },
        {
            label: 'Expected delivery date saved',
            passed: hasValidSavedDeliveryDate
        }
    ];


    // Current stock is informational only.
    const hasKnownStock = Boolean(
        item &&
        hasValidAssignment &&
        item.available_quantity !== null
    );

    return {
        hasSingleItem: Boolean(item),

        hasValidRequirement,
        hasValidAssignment,
        hasAssignedSupplier,
        hasValidAgreedPrice,
        hasValidListedPrice,

        isSupplierActive,
        isMaterialActive,
        isListingAvailable,
        hasSufficientStock,
        isSupplierEligible,

        priceMatches,
        hasPriceChanged,

        hasSavedDeliveryDate,
        hasValidSavedDeliveryDate,
        canIssuePurchaseOrder,

        readinessChecks,

        hasKnownStock,

        currentAvailableQuantity:
            hasKnownStock
                ? formatQuantity(item.available_quantity)
                : 'Not Available',

        requiredQuantity:
            item
                ? formatQuantity(item.ordered_quantity)
                : '-',

        agreedPriceDisplay:
            hasValidAgreedPrice
                ? formatMoney(item.agreed_unit_price)
                : 'Not Set',

        // Current Marketplace price is not displayed
        // as an alternative price for issued POs.
        currentListedPriceDisplay:
            isDraft &&
                hasValidAssignment &&
                hasValidListedPrice

                ? formatMoney(item.current_listed_price)

                : 'Not Available',

        materialUnit:
            item?.material_unit || '',

        // Used by the frontend to display the
        // commercial-term lock for non-Draft POs.
        isCommercialTermsLocked:
            !isDraft,


        /* ==========================================
           VALUES REVIEWED BY PROCUREMENT

           The issuance service compares these against
           the database before reserving inventory.
        ========================================== */

        reviewedSupplierMaterialId:
            item?.supplier_material_id || '',

        reviewedUnitPrice:
            item?.agreed_unit_price === null ||
                item?.agreed_unit_price === undefined

                ? ''

                : String(item.agreed_unit_price),

        reviewedQuantity:
            item
                ? String(item.ordered_quantity)
                : '',

        reviewedRequiredDate:
            item?.required_date_input || ''
    };
}


/* ==========================================
   SHARED PURCHASE ORDER DETAILS RENDERER
========================================== */

async function renderPurchaseOrderDetails(req, res) {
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
           GENERAL PURCHASE ORDER INFORMATION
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
                        ON poi.requirement_id = pmr.requirement_id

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
                        ON poi.requirement_id = pmr.requirement_id

                    WHERE poi.purchase_order_id =
                          po.purchase_order_id

                ) AS required_date_input

            FROM purchase_orders po

            LEFT JOIN suppliers s
                ON po.supplier_id = s.supplier_id

            LEFT JOIN statuses st
                ON po.status_id = st.status_id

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
           PURCHASE ORDER ITEMS
           AND CURRENT MARKETPLACE INFORMATION
        ========================================== */

        const [items] = await db.execute(`
            SELECT
                poi.po_item_id,
                poi.requirement_id,
                poi.supplier_material_id,
                poi.ordered_quantity,
                poi.agreed_unit_price,

                pmr.material_id AS requirement_material_id,
                pmr.required_quantity,

                m.material_name,
                m.unit AS material_unit,

                sm.supplier_id AS listing_supplier_id,
                sm.material_id AS listing_material_id,
                sm.unit_price AS current_listed_price,
                sm.available_quantity,
                sm.is_available,

                s.is_active AS supplier_is_active,
                m.is_active AS material_is_active,

                DATE_FORMAT(
                    pmr.required_date,
                    '%d/%m/%Y'
                ) AS required_date_display,

                DATE_FORMAT(
                    pmr.required_date,
                    '%Y-%m-%d'
                ) AS required_date_input,

                CASE
                    WHEN pa.project_id = ?
                    THEN 1 ELSE 0
                END AS requirement_in_project,

                CASE
                    WHEN poi.ordered_quantity =
                         pmr.required_quantity
                     AND poi.ordered_quantity > 0
                    THEN 1 ELSE 0
                END AS valid_quantity,

                CASE
                    WHEN sm.supplier_id = ?
                     AND sm.material_id = pmr.material_id
                    THEN 1 ELSE 0
                END AS assignment_matches,

                CASE
                    WHEN sm.available_quantity >=
                         poi.ordered_quantity
                     AND poi.ordered_quantity > 0
                    THEN 1 ELSE 0
                END AS sufficient_stock,

                CASE
                    WHEN sm.unit_price = poi.agreed_unit_price
                     AND sm.unit_price >= 0
                    THEN 1 ELSE 0
                END AS price_matches

            FROM purchase_order_items poi

            LEFT JOIN supplier_materials sm
                ON poi.supplier_material_id =
                   sm.supplier_material_id

            LEFT JOIN suppliers s
                ON sm.supplier_id = s.supplier_id

            LEFT JOIN project_materials_requirements pmr
                ON poi.requirement_id = pmr.requirement_id

            LEFT JOIN project_activities pa
                ON pmr.activity_id = pa.activity_id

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
            projectId,
            order.supplier_id,
            order.purchase_order_id
        ]);


        /* ==========================================
           PURCHASE ORDER STATUS HISTORY
        ========================================== */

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
        `, [
            order.purchase_order_id
        ]);

        const history = historyRows.map(event => ({
            history_id: event.history_id,

            status: event.status_name,

            statusBadge:
                PO_STATUS_BADGES[event.status_name] ||
                'bg-secondary',

            description:
                PO_HISTORY_DESCRIPTIONS[event.status_name] ||
                'Purchase Order status changed.',

            changedDate: event.changed_date,
            changedTime: event.changed_time
        }));

        const hasDraftHistory = history.some(
            event => event.status === 'Draft'
        );


        /* ==========================================
           DRAFT ACCESS AND ISSUANCE READINESS
        ========================================== */

        const isDraft =
            order.status_type === 'Purchase Order' &&
            order.status_name === 'Draft';

        // Once Issued, these actions are unavailable.
        const canSelectSupplier =
            isDraft && items.length === 1;

        const canEditDraft = isDraft;

        const issuance = prepareIssuanceReadiness(
            order,
            items,
            isDraft
        );


        /* ==========================================
           DRAFT REVIEW FORM
        ========================================== */

        let expectedDeliveryInput =
            order.expected_delivery_input || '';

        let notesInput =
            order.notes || '';

        const submittedInput =
            res.locals.draftReviewInput;

        // Preserve form inputs following failed validation.
        if (canEditDraft && submittedInput) {
            if (
                typeof submittedInput.expectedDeliveryDate ===
                'string'
            ) {
                expectedDeliveryInput =
                    submittedInput.expectedDeliveryDate;
            }

            if (typeof submittedInput.notes === 'string') {
                notesInput = submittedInput.notes;
            }
        }

        const isLateDelivery = Boolean(
            expectedDeliveryInput &&
            order.required_date_input &&
            expectedDeliveryInput > order.required_date_input
        );

        const isSavedDeliveryLate = Boolean(
            order.expected_delivery_input &&
            order.required_date_input &&
            order.expected_delivery_input >
            order.required_date_input
        );


        /* ==========================================
           PURCHASE ORDER TOTAL

           Always calculate using stored agreed prices.
           Marketplace prices must never change
           the total of an existing issued PO.
        ========================================== */

        const hasCompletePricing =
            items.length > 0 &&
            items.every(item =>
                item.agreed_unit_price !== null &&
                Number.isFinite(Number(item.agreed_unit_price)) &&
                Number(item.agreed_unit_price) >= 0
            );

        const totalAmount = hasCompletePricing

            ? items.reduce(
                (total, item) =>
                    total +
                    Number(item.ordered_quantity) *
                    Number(item.agreed_unit_price),
                0
            )

            : null;


        /* ==========================================
           PROCUREMENT ACTION URLS
        ========================================== */

        const actionBaseUrl =
            '/project-purchase-orders/' +
            encodeURIComponent(order.purchase_order_id);

        const projectQuery =
            '?project_id=' +
            encodeURIComponent(projectId);

        const draftReviewUrl =
            actionBaseUrl +
            '/draft-review' +
            projectQuery;

        const issueUrl =
            actionBaseUrl +
            '/issue' +
            projectQuery;

        const detailsContentId =
            'po-content-' +
            order.purchase_order_id;


        /* ==========================================
           RENDER PURCHASE ORDER DETAILS
        ========================================== */

        return await new Promise((resolve, reject) => {
            res.render(
                'project-purchase-orders/details',
                {
                    layout: false,

                    purchaseOrderId:
                        order.purchase_order_id,

                    projectId,

                    detailsContentId,

                    // Supplier selection.
                    canSelectSupplier,

                    supplierSelectionLabel:
                        order.supplier_name
                            ? 'Change Supplier'
                            : 'Select Supplier',

                    supplierSelectionUrl:
                        poNav.selectionUrl(
                            projectId,
                            order.purchase_order_id
                        ),

                    // General PO information.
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

                    // Draft Review.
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

                    draftReviewNotification:
                        res.locals.draftReviewNotification ||
                        null,

                    // Saved values for unsaved-change detection.
                    savedExpectedDeliveryDate:
                        order.expected_delivery_input || '',

                    savedNotesInput:
                        order.notes || '',

                    // Issuance readiness.
                    issueUrl,
                    ...issuance,

                    // Purchase Order items.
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

                    // Status history.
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

        if (res.locals.draftReviewNotification?.success) {
            return res.status(200).send(`
                <div class="alert alert-warning">

                    <i class="bi bi-exclamation-triangle me-2"></i>

                    The Draft Purchase Order was saved,
                    but its details could not be refreshed.

                    Please reopen the Purchase Orders tab.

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

router.get(
    '/:id/items',
    requireProjectQueryAccess,
    renderPurchaseOrderDetails
);


/* ==========================================
   CREATE — DRAFT PURCHASE ORDER
   WITH PERMANENT NUMBERING
========================================== */

router.post(
    '/:projectId/drafts/:requirementId',
    requireProjectAccess,

    async (req, res) => {
        const {
            projectId,
            requirementId
        } = req.params;

        let connection;
        let transactionStarted = false;

        try {

            // Start Draft creation transaction.
            connection = await draftPool.getConnection();

            await connection.beginTransaction();
            transactionStarted = true;


            // Lock project and numbering reference.
            const project = await lockProjectReference(
                connection,
                projectId,
                req.user
            );


            // Verify material requirement ownership.
            const [requirements] =
                await connection.execute(`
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


            /* ==========================================
               PREVENT DUPLICATE PURCHASE ORDERS

               Cancellation and replacement PO creation
               will be implemented in the next phase.

               For now, retain the existing protection.
            ========================================== */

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


            // Retrieve Draft status.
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


            // Generate internal identifiers.
            const purchaseOrderId = randomUUID();
            const poItemId = randomUUID();


            // Generate the permanent PO number.
            const numbering =
                await allocatePurchaseOrderNumber(
                    connection,
                    project
                );

            const poNumber = numbering.poNumber;
            const orderDate = numbering.orderDate;


            // Create Draft PO.
            // Existing MySQL trigger records Draft history.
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
                )
                VALUES (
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


            // Create the corresponding PO item.
            //
            // Supplier and price will be selected later.
            // No inventory is reserved during Draft.
            await connection.execute(`
                INSERT INTO purchase_order_items (
                    po_item_id,
                    purchase_order_id,
                    supplier_material_id,
                    requirement_id,
                    ordered_quantity,
                    agreed_unit_price
                )
                VALUES (
                    ?, ?, NULL, ?, ?, NULL
                )
            `, [
                poItemId,
                purchaseOrderId,
                requirementId,
                requirements[0].required_quantity
            ]);


            // Commit Draft creation.
            await connection.commit();
            transactionStarted = false;


            // Refresh related project sections.
            res.set(
                'HX-Trigger',
                JSON.stringify({
                    'requirement-changed': true,
                    'po-changed': true
                })
            );

            return res.send(`
                <div
                    class="alert alert-success d-flex align-items-center py-2"
                    role="status"
                    hx-on:load="setTimeout(() => this.remove(), 5000);">

                    <i class="bi bi-check-circle me-2"></i>

                    <span class="flex-grow-1">
                        Draft Purchase Order
                        <strong>${poNumber}</strong>
                        created successfully.
                        Open the Purchase Orders tab to continue.
                    </span>

                    <button type="button"
                        class="btn-close ms-3 flex-shrink-0"
                        data-bs-dismiss="alert"
                        aria-label="Close">
                    </button>

                </div>
            `);

        } catch (err) {

            // Roll back incomplete transactions.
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
                console.error(
                    'Draft PO creation failed:',
                    err
                );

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
                    hx-on:load="setTimeout(() => this.remove(), 5000);">

                    <i class="bi bi-exclamation-triangle me-2"></i>

                    <span class="flex-grow-1">
                        ${message}
                    </span>

                    <button type="button"
                        class="btn-close ms-3 flex-shrink-0"
                        data-bs-dismiss="alert"
                        aria-label="Close">
                    </button>

                </div>
            `);

        } finally {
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


/* ==========================================
   B4.4 — REGISTER PO ISSUANCE
========================================== */

require('../services/po-issuance')({
    router,
    draftPool,
    findPurchaseOrders,
    renderPurchaseOrderDetails
});


module.exports = router;