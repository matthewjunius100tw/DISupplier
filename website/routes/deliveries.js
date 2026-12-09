const express = require('express');
const router = express.Router();
const permissions = require('../utils/permissions');

/* ==========================================
   DELIVERY CONFIGURATION
========================================== */

const PAGE_SIZE_OPTIONS = [25, 50, 100];

const DELIVERY_TABS = [
    {
        value: 'overview',
        label: 'Overview',
        icon: 'bi-grid'
    },
    {
        value: 'records',
        label: 'Delivery Records',
        icon: 'bi-list-ul'
    }
];

const DELIVERY_STATUSES = [
    {
        name: 'Scheduled',
        badge: 'bg-secondary',
        icon: 'bi-calendar-event',
        valueClass: 'text-secondary'
    },
    {
        name: 'In Transit',
        badge: 'bg-primary',
        icon: 'bi-truck',
        valueClass: 'text-primary'
    },
    {
        name: 'Delivered',
        badge: 'bg-success',
        icon: 'bi-box-seam',
        valueClass: 'text-success'
    },
    {
        name: 'Partially Delivered',
        badge: 'bg-warning text-dark',
        icon: 'bi-boxes',
        valueClass: 'text-warning'
    },
    {
        name: 'Cancelled',
        badge: 'bg-danger',
        icon: 'bi-x-circle',
        valueClass: 'text-danger'
    }
];

const PO_STATUS_BADGES = {
    Draft: 'bg-secondary',
    Issued: 'bg-primary',
    Confirmed: 'bg-info text-dark',
    Completed: 'bg-success',
    Cancelled: 'bg-danger'
};

const HISTORICAL_DELIVERY_NOTE =
    'Simulated historical delivery from completed purchase order';

/* ==========================================
   GENERAL HELPERS
========================================== */

function db() {
    return router.connection.promise();
}

function text(value) {
    return typeof value === 'string'
        ? value.trim()
        : '';
}

function formatNumber(value) {
    return Number(value || 0).toLocaleString('en-US');
}

function formatQuantity(value) {

    if (value === null || value === undefined) {
        return '-';
    }

    return String(value)
        .replace(/(\.\d*?)0+$/, '$1')
        .replace(/\.$/, '');
}

function getStatusBadge(status) {

    const matched = DELIVERY_STATUSES.find(
        item => item.name === status
    );

    return matched?.badge || 'bg-secondary';
}

function businessError(message) {

    const error = new Error(message);

    error.status = 400;

    return error;
}

/* ==========================================
   DELIVERY FILTERS
========================================== */

function readFilters(query = {}, user) {

    const platform = user?.is_platform_admin === true &&
        user.role_name === permissions.PLATFORM_ADMIN;

    if (!platform && (!user?.company_id ||
        !permissions.isCompanyRole(user.role_name))) {

        const error = new Error('Invalid company assignment.');
        error.status = 403;
        throw error;

    }

    const requestedTab = text(query.tab);

    const tab = DELIVERY_TABS.some(
        item => item.value === requestedTab
    )
        ? requestedTab
        : 'overview';

    const requestedSize = Number(query.page_size);

    const pageSize = PAGE_SIZE_OPTIONS.includes(
        requestedSize
    )
        ? requestedSize
        : 25;

    const requestedPage = Number(query.page);

    const page = Number.isSafeInteger(requestedPage)
        && requestedPage > 0
        ? requestedPage
        : 1;

    const requestedStatus = text(query.status);

    const status = tab === 'records'
        && DELIVERY_STATUSES.some(
            item => item.name === requestedStatus
        )
        ? requestedStatus
        : '';

    return {

        tab,

        isPlatformAdmin: platform,

        company_id:
            platform ? text(query.company_id) : user.company_id,

        project_id:
            text(query.project_id),

        supplier_id:
            text(query.supplier_id),

        q: tab === 'records'
            ? text(query.q).slice(0, 150)
            : '',

        status,

        pageSize,

        page
    };
}

/* ==========================================
   NAVIGATION HELPERS
========================================== */

function buildDeliveryUrl(
    filters,
    page = filters.page
) {

    const params = new URLSearchParams({
        tab: filters.tab
    });

    if (filters.company_id) {
        params.set('company_id', filters.company_id);
    }

    if (filters.project_id) {
        params.set('project_id', filters.project_id);
    }

    if (filters.supplier_id) {
        params.set('supplier_id', filters.supplier_id);
    }

    if (filters.tab === 'records') {

        if (filters.q) {
            params.set('q', filters.q);
        }

        if (filters.status) {
            params.set('status', filters.status);
        }

        params.set(
            'page_size',
            String(filters.pageSize || 25)
        );

        params.set(
            'page',
            String(page || 1)
        );
    }

    return '/deliveries?' + params.toString();
}

/* Open the associated Purchase Order through
   the existing centralized Procurement module. */

function buildPurchaseOrderUrl(delivery) {

    const params = new URLSearchParams({

        tab: 'orders',

        company_id: delivery.company_id,

        project_id: delivery.project_id,

        q: delivery.po_number
            || delivery.purchase_order_id,

        page_size: '25',

        page: '1'
    });

    return '/procurement?' + params.toString();
}

/* ==========================================
   AUTHENTICATED COMPANY DELIVERY SCOPE
========================================== */

function buildScope(filters) {

    const conditions = [
        "ds.status_type = 'Delivery'"
    ];

    const params = [];

    if (filters.company_id) {

        conditions.push(
            'p.company_id = ?'
        );

        params.push(
            filters.company_id
        );
    }

    if (filters.project_id) {

        conditions.push(
            'p.project_id = ?'
        );

        params.push(
            filters.project_id
        );
    }

    if (filters.supplier_id) {

        conditions.push(
            'po.supplier_id = ?'
        );

        params.push(
            filters.supplier_id
        );
    }

    return {
        conditions,
        params
    };
}

/* ==========================================
   COMPANY, PROJECT AND SUPPLIER FILTERS
========================================== */

async function loadFilterOptions(filters) {

    /* STEP 1 — RETRIEVE COMPANIES */

    const [companies] = await db().execute(`
        SELECT
            company_id,
            company_code,
            company_name,
            is_active

        FROM companies

        ${filters.isPlatformAdmin ? '' : 'WHERE company_id = ?'}

        ORDER BY
            company_name ASC,
            company_id ASC
    `, filters.isPlatformAdmin ? [] : [filters.company_id]);

    if (
        filters.company_id &&
        !companies.some(
            item => item.company_id === filters.company_id
        )
    ) {
        throw businessError(
            'The selected company does not exist.'
        );
    }

    /* STEP 2 — RETRIEVE PROJECTS */

    const projectWhere = filters.company_id

        ? 'WHERE p.company_id = ?'

        : '';

    const projectParams = filters.company_id

        ? [filters.company_id]

        : [];

    const [projects] = await db().execute(`
        SELECT
            p.project_id,
            p.project_code,
            p.project_name,
            p.company_id,

            c.company_code,
            c.company_name

        FROM projects p

        JOIN companies c
            ON p.company_id = c.company_id

        ${projectWhere}

        ORDER BY
            c.company_name ASC,
            p.project_name ASC,
            p.project_id ASC

    `, projectParams);

    if (
        filters.project_id &&
        !projects.some(
            item => item.project_id === filters.project_id
        )
    ) {
        throw businessError(
            'The selected project does not belong to the selected company.'
        );
    }

    /* STEP 3 — RETRIEVE SUPPLIERS */

    const [suppliers] = await db().execute(`
        SELECT
            supplier_id,
            supplier_name,
            is_active

        FROM suppliers

        ORDER BY
            supplier_name ASC,
            supplier_id ASC
    `);

    if (
        filters.supplier_id &&
        !suppliers.some(
            item => item.supplier_id === filters.supplier_id
        )
    ) {
        throw businessError(
            'The selected supplier does not exist.'
        );
    }

    /* STEP 4 — PREPARE FILTER OPTIONS */

    return {

        companies: companies.map(company => ({

            ...company,

            selected:
                company.company_id === filters.company_id,

            inactive:
                Number(company.is_active) !== 1
        })),

        projects: projects.map(project => ({

            ...project,

            project_reference: [
                project.company_code,
                project.project_code
            ].filter(Boolean).join('-'),

            display_name: filters.company_id

                ? project.project_name

                : project.company_name +
                ' — ' +
                project.project_name,

            selected:
                project.project_id === filters.project_id
        })),

        suppliers: suppliers.map(supplier => ({

            ...supplier,

            selected:
                supplier.supplier_id === filters.supplier_id,

            inactive:
                Number(supplier.is_active) !== 1
        }))
    };
}

/* ==========================================
   SHARED DELIVERY SQL
========================================== */

const DELIVERY_FROM = `
    FROM deliveries d

    JOIN purchase_orders po
        ON d.purchase_order_id =
           po.purchase_order_id

    JOIN projects p
        ON po.project_id = p.project_id

    JOIN companies c
        ON p.company_id = c.company_id

    JOIN statuses ds
        ON d.status_id = ds.status_id

    LEFT JOIN suppliers s
        ON po.supplier_id = s.supplier_id

    LEFT JOIN supplier_delivery_plans plan
        ON plan.delivery_id = d.delivery_id
    LEFT JOIN purchase_order_items plan_item
        ON plan_item.po_item_id = plan.po_item_id
       AND plan_item.purchase_order_id = po.purchase_order_id
    LEFT JOIN supplier_materials plan_listing
        ON plan_listing.supplier_material_id = plan_item.supplier_material_id
       AND plan_listing.supplier_id = po.supplier_id
    LEFT JOIN project_materials_requirements plan_req
        ON plan_req.requirement_id = plan_item.requirement_id
       AND EXISTS (SELECT 1 FROM project_activities pa_scope
                   WHERE pa_scope.activity_id = plan_req.activity_id
                     AND pa_scope.project_id = po.project_id)
    LEFT JOIN materials plan_material
        ON plan_material.material_id = COALESCE(plan_listing.material_id, plan_req.material_id)
`;

/* ==========================================
   D3 — DELIVERY OVERVIEW
========================================== */

async function getOverview(filters) {

    const scope = buildScope(filters);

    const whereSQL =
        'WHERE ' + scope.conditions.join(' AND ');

    /* Count delivery headers, not delivery items,
       to prevent duplicate delivery statistics. */

    const [rows] = await db().execute(`
        SELECT

            ds.status_name,

            COUNT(*) AS total_deliveries,

            SUM(
                CASE
                    WHEN d.actual_arrival_at IS NOT NULL
                    THEN 1 ELSE 0
                END
            ) AS recorded_arrivals,

            SUM(
                CASE
                    WHEN d.received_at IS NOT NULL
                    THEN 1 ELSE 0
                END
            ) AS recorded_receipts,

            SUM(
                CASE
                    WHEN d.notes = ?
                    THEN 1 ELSE 0
                END
            ) AS historical_deliveries

        ${DELIVERY_FROM}

        ${whereSQL}

        GROUP BY ds.status_name

    `, [
        HISTORICAL_DELIVERY_NOTE,
        ...scope.params
    ]);

    const totalDeliveries = rows.reduce(
        (sum, row) =>
            sum + Number(row.total_deliveries || 0),
        0
    );

    const recordedArrivals = rows.reduce(
        (sum, row) =>
            sum + Number(row.recorded_arrivals || 0),
        0
    );

    const recordedReceipts = rows.reduce(
        (sum, row) =>
            sum + Number(row.recorded_receipts || 0),
        0
    );

    const historicalDeliveries = rows.reduce(
        (sum, row) =>
            sum + Number(row.historical_deliveries || 0),
        0
    );

    /* Always display all five delivery statuses. */

    const statusRows = DELIVERY_STATUSES.map(status => {

        const row = rows.find(
            item => item.status_name === status.name
        );

        const count = Number(
            row?.total_deliveries || 0
        );

        return {

            status: status.name,

            statusBadge: status.badge,

            icon: status.icon,

            valueClass: status.valueClass,

            count,

            countDisplay:
                formatNumber(count),

            percentageDisplay:

                totalDeliveries > 0

                    ? (
                        count /
                        totalDeliveries *
                        100
                    ).toFixed(1)

                    : '0.0'
        };
    });

    /* Main delivery summary cards */

    const summaryCards = [

        {
            label: 'Total Deliveries',

            value:
                formatNumber(totalDeliveries),

            icon: 'bi-truck',

            valueClass: 'text-primary'
        },

        ...statusRows.map(row => ({

            label: row.status,

            value: row.countDisplay,

            icon: row.icon,

            valueClass: row.valueClass
        }))
    ];

    return {

        summaryCards,

        statusRows,

        totalDisplay:
            formatNumber(totalDeliveries),

        historicalDeliveries:
            formatNumber(historicalDeliveries),

        recordedArrivals:
            formatNumber(recordedArrivals),

        recordedReceipts:
            formatNumber(recordedReceipts)
    };
}

/* ==========================================
   SHARED PAGINATION
========================================== */

function preparePagination(total, filters) {

    const totalPages = Math.max(
        Math.ceil(total / filters.pageSize),
        1
    );

    const page = Math.min(
        filters.page,
        totalPages
    );

    const offset =
        (page - 1) * filters.pageSize;

    const visibleCount = Math.min(
        5,
        totalPages
    );

    const startPage = Math.max(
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

            number,

            active: number === page,

            url: buildDeliveryUrl(
                filters,
                number
            )
        });
    }

    return {

        total,

        page,

        offset,

        pageSize:
            filters.pageSize,

        totalPages,

        totalDisplay:
            formatNumber(total),

        pages,

        startRecord:

            total === 0

                ? 0

                : offset + 1,

        endRecord:

            Math.min(
                offset + filters.pageSize,
                total
            ),

        hasPrevious:
            page > 1,

        hasNext:
            page < totalPages,

        showPagination:
            totalPages > 1,

        firstUrl:
            buildDeliveryUrl(filters, 1),

        previousUrl:
            buildDeliveryUrl(
                filters,
                Math.max(1, page - 1)
            ),

        nextUrl:
            buildDeliveryUrl(
                filters,
                Math.min(totalPages, page + 1)
            ),

        lastUrl:
            buildDeliveryUrl(
                filters,
                totalPages
            )
    };
}

/* ==========================================
   D4 — CENTRALIZED DELIVERY RECORDS
========================================== */

async function findDeliveries(filters) {

    const scope = buildScope(filters);

    const conditions = [
        ...scope.conditions
    ];

    const params = [
        ...scope.params
    ];

    /* STEP 1 — FILTER DELIVERY STATUS */

    if (filters.status) {

        conditions.push(
            'ds.status_name = ?'
        );

        params.push(
            filters.status
        );
    }

    /* STEP 2 — SEARCH DELIVERY RECORDS */

    if (filters.q) {

        conditions.push(`
            (
                d.delivery_number LIKE ?

                OR po.po_number LIKE ?

                OR c.company_name LIKE ?

                OR p.project_name LIKE ?

                OR s.supplier_name LIKE ?

                OR CONCAT(
                    c.company_code,
                    '-',
                    p.project_code
                ) LIKE ?

                OR plan_material.material_name LIKE ?
                OR plan_material.material_id LIKE ?

                OR EXISTS (

                    SELECT 1

                    FROM delivery_items di

                    JOIN purchase_order_items poi
                        ON di.po_item_id =
                           poi.po_item_id

                    LEFT JOIN project_materials_requirements pmr
                        ON poi.requirement_id =
                           pmr.requirement_id
                       AND EXISTS (
                           SELECT 1
                           FROM project_activities ra
                           WHERE ra.activity_id = pmr.activity_id
                             AND ra.project_id = po.project_id
                       )

                    LEFT JOIN supplier_materials sm
                        ON poi.supplier_material_id =
                           sm.supplier_material_id

                    LEFT JOIN materials m
                        ON m.material_id = COALESCE(
                            sm.material_id,
                            pmr.material_id
                        )

                    WHERE di.delivery_id =
                          d.delivery_id

                      AND poi.purchase_order_id =
                          d.purchase_order_id

                      AND (
                          m.material_name LIKE ?

                          OR m.material_id LIKE ?
                      )
                )
            )
        `);

        params.push(
            ...Array(10).fill(
                '%' + filters.q + '%'
            )
        );
    }

    const whereSQL =
        'WHERE ' + conditions.join(' AND ');

    /* STEP 3 — COUNT MATCHING DELIVERIES */

    const [countRows] = await db().execute(`
        SELECT COUNT(*) AS total

        ${DELIVERY_FROM}

        ${whereSQL}

    `, params);

    const pagination = preparePagination(
        Number(countRows[0].total),
        filters
    );

    /* STEP 4 — RETRIEVE CURRENT PAGE */

    const [rows] = await db().execute(`
        SELECT

            d.delivery_id,
            d.delivery_number,
            d.purchase_order_id,
            d.notes,
            plan.delivery_id AS plan_id,
            plan.planned_quantity,
            plan.supplier_note,
            plan_material.material_name AS planned_material_name,
            plan_material.material_id AS planned_material_id,
            plan_material.unit AS planned_unit,
            DATE_FORMAT(plan.dispatched_on, '%d/%m/%Y') AS dispatch_date_display,

            DATE_FORMAT(
                d.scheduled_date,
                '%d/%m/%Y'
            ) AS scheduled_date_display,

            UNIX_TIMESTAMP(
                d.actual_arrival_at
            ) AS arrival_epoch,

            UNIX_TIMESTAMP(
                d.received_at
            ) AS received_epoch,

            d.received_by,

            po.po_number,
            po.project_id,
            po.supplier_id,

            DATE_FORMAT(
                po.order_date,
                '%d/%m/%Y'
            ) AS order_date_display,

            DATE_FORMAT(
                po.expected_delivery_date,
                '%d/%m/%Y'
            ) AS expected_delivery_display,

            ps.status_name AS po_status,

            ds.status_name AS delivery_status,

            c.company_id,
            c.company_code,
            c.company_name,

            p.project_code,
            p.project_name,
            p.location,

            s.supplier_name,

            NULLIF(
                TRIM(
                    CONCAT_WS(
                        ' ',
                        u.first_name,
                        u.last_name
                    )
                ),
                ''
            ) AS received_by_name

        ${DELIVERY_FROM}

        LEFT JOIN statuses ps
            ON po.status_id = ps.status_id
            AND ps.status_type = 'Purchase Order'

        LEFT JOIN users u
            ON d.received_by = u.user_id
            ${filters.isPlatformAdmin ? '' : 'AND (u.company_id = p.company_id OR u.company_id IS NULL)'}

        ${whereSQL}

        ORDER BY

            d.scheduled_date DESC,

            d.delivery_id DESC

        LIMIT ${pagination.pageSize}

        OFFSET ${pagination.offset}

    `, params);

    /* STEP 5 — HANDLE EMPTY RESULTS */

    if (!rows.length) {

        return {

            ...pagination,

            deliveries: []
        };
    }

    /* STEP 6 — RETRIEVE CURRENT PAGE ITEMS */

    const deliveryIds = rows.map(
        row => row.delivery_id
    );

    const placeholders = deliveryIds
        .map(() => '?')
        .join(',');

    const [itemRows] = await db().execute(`
        SELECT

            di.delivery_item_id,
            di.delivery_id,
            di.po_item_id,

            di.delivered_quantity,
            di.accepted_quantity,
            di.rejected_quantity,

            (
                di.delivered_quantity -
                di.accepted_quantity -
                di.rejected_quantity
            ) AS pending_inspection_quantity,

            di.notes,

            poi.ordered_quantity,

            m.material_id,
            m.material_name,
            m.specification,
            m.unit,

            pa.activity_name,

            DATE_FORMAT(
                pmr.required_date,
                '%d/%m/%Y'
            ) AS required_date_display

        FROM delivery_items di

        JOIN deliveries d
            ON di.delivery_id =
               d.delivery_id

        JOIN purchase_order_items poi
            ON di.po_item_id =
               poi.po_item_id

            AND poi.purchase_order_id =
                d.purchase_order_id

        JOIN purchase_orders po
            ON d.purchase_order_id = po.purchase_order_id

        JOIN projects p
            ON po.project_id = p.project_id

        LEFT JOIN project_materials_requirements pmr
            ON poi.requirement_id =
               pmr.requirement_id
           AND EXISTS (
               SELECT 1
               FROM project_activities ra
               WHERE ra.activity_id = pmr.activity_id
                 AND ra.project_id = po.project_id
           )

        LEFT JOIN project_activities pa
            ON pmr.activity_id =
               pa.activity_id

        LEFT JOIN supplier_materials sm
            ON poi.supplier_material_id =
               sm.supplier_material_id

        LEFT JOIN materials m
            ON m.material_id = COALESCE(
                sm.material_id,
                pmr.material_id
            )

        WHERE di.delivery_id IN (
            ${placeholders}
        )
        ${filters.company_id ? 'AND p.company_id = ?' : ''}

        ORDER BY

            di.delivery_id,

            m.material_name,

            di.delivery_item_id

    `, [
        ...deliveryIds,
        ...(filters.company_id ? [filters.company_id] : [])
    ]);

    /* STEP 7 — ORGANIZE DELIVERY ITEMS */

    const itemsByDelivery = new Map();

    for (const item of itemRows) {

        const items = itemsByDelivery.get(
            item.delivery_id
        ) || [];

        items.push({

            ...item,

            materialName:
                item.material_name ||
                'Unknown material',

            orderedQuantity:
                formatQuantity(
                    item.ordered_quantity
                ),

            deliveredQuantity:
                formatQuantity(
                    item.delivered_quantity
                ),

            acceptedQuantity:
                formatQuantity(
                    item.accepted_quantity
                ),

            rejectedQuantity:
                formatQuantity(
                    item.rejected_quantity
                ),

            pendingInspectionQuantity:
                formatQuantity(
                    item.pending_inspection_quantity
                ),

            hasRejectedQuantity:
                Number(item.rejected_quantity) > 0,

            hasPendingInspection:
                Number(
                    item.pending_inspection_quantity
                ) > 0
        });

        itemsByDelivery.set(
            item.delivery_id,
            items
        );
    }

    /* STEP 8 — FORMAT DELIVERY VIEW DATA */

    const deliveries = rows.map(row => {

        const items = itemsByDelivery.get(
            row.delivery_id
        ) || [];

        const materialNames = [

            ...new Set(

                items
                    .map(item => item.material_name)
                    .filter(Boolean)
            )
        ];

        return {

            ...row,

            deliveryNumber:
                row.delivery_number,

            poNumber:
                row.po_number ||
                row.purchase_order_id,

            materialsDisplay:
                materialNames.join(', ') || row.planned_material_name || '-',

            hasShipmentPlan: Boolean(row.plan_id),
            plannedQuantityDisplay: formatQuantity(row.planned_quantity),

            supplierDisplay:
                row.supplier_name ||
                'Not specified',

            receiverDisplay:
                row.received_by_name ||
                'Not recorded',

            hasArrival:
                row.arrival_epoch !== null,

            hasReceipt:
                row.received_epoch !== null,

            arrivalEpoch:
                row.arrival_epoch,

            receivedEpoch:
                row.received_epoch,

            isHistorical:
                row.notes === HISTORICAL_DELIVERY_NOTE,

            projectReference: [

                row.company_code,

                row.project_code

            ].filter(Boolean).join('-'),

            statusBadge:
                getStatusBadge(
                    row.delivery_status
                ),

            poStatusBadge:
                PO_STATUS_BADGES[row.po_status]
                || 'bg-secondary',

            collapseId:
                'delivery-details-' +
                row.delivery_id,

            purchaseOrderUrl:
                buildPurchaseOrderUrl(row),

            items
        };
    });

    return {

        ...pagination,

        deliveries
    };
}

/* ==========================================
   READ — DELIVERY MANAGEMENT WORKSPACE

   GET /deliveries

   Supported parameters:
   - tab
   - company_id
   - project_id
   - supplier_id
   - q
   - status
   - page_size
   - page
========================================== */

router.get('/', async (req, res) => {

    try {

        /* STEP 1 — READ FILTERS */

        const filters = readFilters(
            req.query,
            req.user
        );

        /* STEP 2 — LOAD FILTER OPTIONS */

        const filterOptions =
            await loadFilterOptions(filters);

        /* STEP 3 — PREPARE NAVIGATION TABS */

        const tabs = DELIVERY_TABS.map(tab => ({

            ...tab,

            active:
                tab.value === filters.tab,

            url: buildDeliveryUrl({

                tab: tab.value,

                company_id:
                    filters.company_id,

                project_id:
                    filters.project_id,

                supplier_id:
                    filters.supplier_id,

                q:
                    filters.q,

                status:
                    filters.status,

                pageSize:
                    filters.pageSize,

                page: 1
            })
        }));

        /* STEP 4 — LOAD ACTIVE TAB */

        let overview = null;

        let results = null;

        if (filters.tab === 'overview') {

            overview =
                await getOverview(filters);

        } else {

            results =
                await findDeliveries(filters);
        }

        /* STEP 5 — PREPARE STATUS OPTIONS */

        const statusOptions =
            DELIVERY_STATUSES.map(status => ({

                value: status.name,

                label: status.name,

                selected:
                    status.name === filters.status
            }));

        /* STEP 6 — RENDER DELIVERY WORKSPACE */

        return res.render('deliveries/index', {

            layout: false,

            ...filterOptions,

            isPlatformAdmin: filters.isPlatformAdmin,

            tabs,

            activeTab:
                filters.tab,

            q:
                filters.q,

            statusOptions,

            pageSizeOptions:
                PAGE_SIZE_OPTIONS.map(size => ({

                    value: size,

                    selected:
                        size === filters.pageSize
                })),

            resetUrl:
                buildDeliveryUrl({

                    tab: filters.tab,

                    pageSize: 25,

                    page: 1
                }),

            tab_overview:
                filters.tab === 'overview',

            tab_records:
                filters.tab === 'records',

            overview,

            results
        });

    } catch (error) {

        console.error(
            'Delivery Management Error:',
            error
        );

        return res.status(
            error.status || 500
        ).send(

            [400, 403].includes(error.status)

                ? error.message

                : 'Unable to load Delivery Management. Check the server terminal.'
        );
    }
});

module.exports = router;