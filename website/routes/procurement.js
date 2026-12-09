const express = require('express');
const router = express.Router();
const permissions = require('../utils/permissions');

/* ==========================================
   PROCUREMENT CONFIGURATION
========================================== */

const PAGE_SIZE_OPTIONS = [25, 50, 100];

const PROCUREMENT_TABS = [
    { value: 'overview', label: 'Overview', icon: 'bi-grid' },
    { value: 'materials', label: 'Material Requirements', icon: 'bi-box-seam' },
    { value: 'orders', label: 'Purchase Orders', icon: 'bi-cart' }
];

const PO_STATUS_BADGES = {
    Draft: 'bg-secondary',
    Issued: 'bg-primary',
    Confirmed: 'bg-info text-dark',
    Completed: 'bg-success',
    Cancelled: 'bg-danger',
    Declined: 'bg-danger'
};

const PO_STATUSES = Object.keys(PO_STATUS_BADGES);

/* ==========================================
   GENERAL HELPERS AND FILTERS
========================================== */

function db() {
    return router.connection.promise();
}

function text(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function formatNumber(value) {
    return Number(value || 0).toLocaleString('en-US');
}

function formatQuantity(value) {
    return value == null
        ? '-'
        : String(value)
            .replace(/(\.\d*?)0+$/, '$1')
            .replace(/\.$/, '');
}

function isUUID(value) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
        .test(value);
}

function businessError(message) {
    const error = new Error(message);
    error.status = 400;
    return error;
}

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

    const tab = PROCUREMENT_TABS.some(
        item => item.value === requestedTab
    ) ? requestedTab : 'overview';

    const requestedSize = Number(query.page_size);

    const pageSize = PAGE_SIZE_OPTIONS.includes(requestedSize)
        ? requestedSize
        : 25;

    const requestedPage = Number(query.page);

    const page = Number.isSafeInteger(requestedPage)
        && requestedPage > 0
        ? requestedPage
        : 1;

    const requestedStatus = text(query.status);

    let status = '';

    if (
        tab === 'materials' &&
        ['linked', 'unlinked', 'replacement'].includes(requestedStatus)
    ) {
        status = requestedStatus;
    } else if (
        tab === 'orders' &&
        PO_STATUSES.includes(requestedStatus)
    ) {
        status = requestedStatus;
    }

    return {
        tab,
        isPlatformAdmin: platform,
        company_id: platform ? text(query.company_id) : user.company_id,
        project_id: text(query.project_id),
        q: tab === 'overview'
            ? ''
            : text(query.q).slice(0, 150),
        status,
        pageSize,
        page
    };
}

/* ==========================================
   NAVIGATION HELPERS
========================================== */

function buildProcurementUrl(
    filters,
    page = filters.page,
    endpoint = '/procurement'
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

    if (filters.tab !== 'overview') {

        if (filters.q) {
            params.set('q', filters.q);
        }

        if (filters.status) {
            params.set('status', filters.status);
        }

        params.set('page_size', String(filters.pageSize || 25));
        params.set('page', String(page || 1));
    }

    return endpoint + '?' + params.toString();
}

function buildProjectUrl(
    projectId,
    tab,
    poNumber = '',
    returnTo = ''
) {

    const params = new URLSearchParams({ tab });

    if (poNumber && tab === 'orders') {
        params.set('po_q', poNumber);
    }

    // Preserve the originating Procurement page.
    if (returnTo) {
        params.set('return_to', returnTo);
    }

    return '/projects/' +
        encodeURIComponent(projectId) +
        '/details?' +
        params.toString();
}

function buildSupplierSelectionUrl(
    projectId,
    poId,
    returnTo = ''
) {

    const params = new URLSearchParams({
        tab: 'orders',
        supplier_po: poId,
        supplier_status: 'all',
        supplier_sort: 'price_asc',
        supplier_page_size: '25',
        supplier_page: '1'
    });

    if (returnTo) {
        params.set('return_to', returnTo);
    }

    return '/projects/' +
        encodeURIComponent(projectId) +
        '/details?' +
        params.toString();
}

/* ==========================================
   PLATFORM-WIDE DATA SCOPE

   Development administrator:
   All companies and projects.

   Future RBAC:
   Restrict according to user permissions.
========================================== */

function buildScope(filters) {

    const conditions = [];
    const params = [];

    if (filters.company_id) {
        conditions.push('p.company_id = ?');
        params.push(filters.company_id);
    }

    if (filters.project_id) {
        conditions.push('p.project_id = ?');
        params.push(filters.project_id);
    }

    return {
        sql: conditions.length
            ? ' AND ' + conditions.join(' AND ')
            : '',
        params
    };
}

/* ==========================================
   COMPANY AND PROJECT FILTER OPTIONS
========================================== */

async function loadFilterOptions(filters) {

    const [companies] = await db().execute(`
        SELECT
            company_id,
            company_code,
            company_name,
            is_active
        FROM companies
        ${filters.isPlatformAdmin ? '' : 'WHERE company_id = ?'}
        ORDER BY company_name ASC, company_id ASC
    `, filters.isPlatformAdmin ? [] : [filters.company_id]);

    if (
        filters.company_id &&
        !companies.some(c => c.company_id === filters.company_id)
    ) {
        throw businessError(
            'The selected company does not exist.'
        );
    }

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
        !projects.some(p => p.project_id === filters.project_id)
    ) {
        throw businessError(
            'The selected project does not belong to the selected company.'
        );
    }

    return {

        isPlatformAdmin: filters.isPlatformAdmin,
        companies: companies.map(c => ({
            ...c,
            selected: c.company_id === filters.company_id,
            inactive: Number(c.is_active) !== 1
        })),

        projects: projects.map(p => ({
            ...p,

            project_reference: [
                p.company_code,
                p.project_code
            ].filter(Boolean).join('-'),

            display_name: filters.company_id
                ? p.project_name
                : p.company_name + ' — ' + p.project_name,

            selected: p.project_id === filters.project_id
        }))
    };
}

/* ==========================================
   SHARED SQL
========================================== */

const REQUIREMENT_FROM = `
    FROM project_materials_requirements pmr
    JOIN project_activities pa
        ON pmr.activity_id = pa.activity_id
    JOIN projects p
        ON pa.project_id = p.project_id
    JOIN companies c
        ON p.company_id = c.company_id
    JOIN materials m
        ON pmr.material_id = m.material_id
`;

const PO_EXISTS_SQL = `
    EXISTS (
            SELECT 1 FROM purchase_order_items poi
            WHERE poi.requirement_id=pmr.requirement_id
              AND NOT EXISTS (
                    SELECT 1 FROM purchase_orders old_po
                    JOIN statuses old_st ON old_st.status_id=old_po.status_id
                      AND old_st.status_type='Purchase Order' AND old_st.status_name='Declined'
                    JOIN purchase_order_declines old_decline ON old_decline.purchase_order_id=old_po.purchase_order_id
                    WHERE old_po.purchase_order_id=poi.purchase_order_id
                )
        )
`;

// All historical links, including valid declined orders.
const PO_HISTORY_SQL = `EXISTS (
    SELECT 1 FROM purchase_order_items old_item
    WHERE old_item.requirement_id=pmr.requirement_id
)`;

const ORDER_FROM = `
    FROM purchase_orders po
    JOIN projects p
        ON po.project_id = p.project_id
    JOIN companies c
        ON p.company_id = c.company_id
    JOIN statuses st
        ON po.status_id = st.status_id
    LEFT JOIN suppliers s
        ON po.supplier_id = s.supplier_id
`;

/* ==========================================
   C1 — MATERIAL REQUIREMENT STATISTICS
========================================== */

async function getRequirementStatistics(filters) {

    const scope = buildScope(filters);

    const [rows] = await db().execute(`
        SELECT
            COUNT(*) AS total_requirements,
            COALESCE(
                SUM(
                    CASE WHEN ${PO_EXISTS_SQL}
                    THEN 1 ELSE 0 END
                ),
                0
            ) AS linked_requirements,
            COALESCE(SUM(CASE WHEN NOT ${PO_HISTORY_SQL} THEN 1 ELSE 0 END), 0) AS unlinked_requirements,
            COALESCE(SUM(CASE WHEN ${PO_HISTORY_SQL} AND NOT ${PO_EXISTS_SQL} THEN 1 ELSE 0 END), 0) AS replacement_requirements
        ${REQUIREMENT_FROM}
        WHERE 1 = 1
        ${scope.sql}
    `, scope.params);

    const total = Number(rows[0].total_requirements);
    const linked = Number(rows[0].linked_requirements);

    return {
        total,
        linked,
        unlinked: Number(rows[0].unlinked_requirements),
        replacement: Number(rows[0].replacement_requirements)
    };
}

/* ==========================================
   C1 — PURCHASE ORDER STATISTICS
========================================== */

async function getPurchaseOrderStatistics(filters) {

    const scope = buildScope(filters);

    const [rows] = await db().execute(`
        SELECT
            st.status_name,
            COUNT(*) AS total_orders,

            COUNT(
                CASE
                    WHEN totals.item_count > 0
                    AND totals.item_count = totals.priced_item_count
                    THEN 1
                END
            ) AS priced_orders,

            FORMAT(
                SUM(
                    CASE
                        WHEN totals.item_count > 0
                        AND totals.item_count = totals.priced_item_count
                        THEN totals.total_amount
                        ELSE NULL
                    END
                ),
                2,
                'en_US'
            ) AS total_value_display,

            SUM(
                CASE
                    WHEN st.status_name IN ('Issued', 'Confirmed')
                    AND po.expected_delivery_date >= CURRENT_DATE()
                    AND po.expected_delivery_date <
                        DATE_ADD(CURRENT_DATE(), INTERVAL 7 DAY)
                    THEN 1 ELSE 0
                END
            ) AS upcoming_deliveries,

            SUM(
                CASE
                    WHEN st.status_name IN ('Issued', 'Confirmed')
                    AND po.expected_delivery_date < CURRENT_DATE()
                    THEN 1 ELSE 0
                END
            ) AS overdue_deliveries

        ${ORDER_FROM}

        LEFT JOIN (
            SELECT
                purchase_order_id,
                COUNT(*) AS item_count,

                COUNT(
                    CASE
                        WHEN agreed_unit_price IS NOT NULL
                        AND agreed_unit_price >= 0
                        THEN 1
                    END
                ) AS priced_item_count,

                SUM(
                    ordered_quantity * agreed_unit_price
                ) AS total_amount

            FROM purchase_order_items
            GROUP BY purchase_order_id

        ) totals
            ON po.purchase_order_id = totals.purchase_order_id

        WHERE st.status_type = 'Purchase Order'
        ${scope.sql}

        GROUP BY st.status_name

    `, scope.params);

    const statusRows = PO_STATUSES.map(status => {

        const row = rows.find(
            item => item.status_name === status
        );

        const count = Number(row?.total_orders || 0);

        const pricedCount = Number(row?.priced_orders || 0);

        return {
            status,
            statusBadge: PO_STATUS_BADGES[status],
            count,
            countDisplay: formatNumber(count),
            pricedCountDisplay: formatNumber(pricedCount),
            unpricedCountDisplay: formatNumber(count - pricedCount),
            totalValueDisplay: count === 0
                ? '0.00'
                : row?.total_value_display ?? '-'
        };
    });

    return {
        totalOrders: rows.reduce(
            (sum, r) => sum + Number(r.total_orders || 0), 0
        ),

        upcomingDeliveries: rows.reduce(
            (sum, r) => sum + Number(r.upcoming_deliveries || 0), 0
        ),

        overdueDeliveries: rows.reduce(
            (sum, r) => sum + Number(r.overdue_deliveries || 0), 0
        ),

        statusRows
    };
}

/* ==========================================
   C1 — PROCUREMENT OVERVIEW
========================================== */

async function getOverview(filters) {

    const [requirements, orders] = await Promise.all([
        getRequirementStatistics(filters),
        getPurchaseOrderStatistics(filters)
    ]);

    const requirementCards = [
        {
            label: 'Total Material Requirements',
            value: formatNumber(requirements.total),
            icon: 'bi-box-seam',
            valueClass: 'text-primary'
        },
        {
            label: 'Linked Requirements',
            value: formatNumber(requirements.linked),
            icon: 'bi-link-45deg',
            valueClass: 'text-success'
        },
        {
            label: 'Not Linked Requirements',
            value: formatNumber(requirements.unlinked),
            icon: 'bi-link',
            valueClass: 'text-secondary'
        },
        {
            label: 'Replacement Required',
            value: formatNumber(requirements.replacement),
            icon: 'bi-arrow-repeat',
            valueClass: 'text-warning'
        }
    ];

    const orderCards = [
        {
            label: 'Total Purchase Orders',
            value: formatNumber(orders.totalOrders),
            icon: 'bi-cart',
            valueClass: 'text-primary'
        },
        {
            label: 'Upcoming Expected Deliveries',
            value: formatNumber(orders.upcomingDeliveries),
            icon: 'bi-calendar-check',
            valueClass: 'text-primary',
            description: 'Next 7 days, including today'
        },
        {
            label: 'Overdue Expected Deliveries',
            value: formatNumber(orders.overdueDeliveries),
            icon: 'bi-calendar-x',
            valueClass: 'text-danger',
            description: 'Issued and Confirmed POs'
        }
    ];

    return {
        requirementCards,
        orderCards,

        statusRows: orders.statusRows.map(row => ({
            ...row,

            percentageDisplay: orders.totalOrders > 0
                ? (
                    row.count /
                    orders.totalOrders *
                    100
                ).toFixed(1)
                : '0.0'
        }))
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

    const page = Math.min(filters.page, totalPages);

    const offset = (page - 1) * filters.pageSize;

    const visibleCount = Math.min(5, totalPages);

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
            url: buildProcurementUrl(filters, number)
        });
    }

    return {
        total,
        page,
        offset,
        totalPages,
        pages,

        totalDisplay: formatNumber(total),

        pageSize: filters.pageSize,

        startRecord: total === 0 ? 0 : offset + 1,

        endRecord: Math.min(
            offset + filters.pageSize,
            total
        ),

        hasPrevious: page > 1,
        hasNext: page < totalPages,
        showPagination: totalPages > 1,

        firstUrl: buildProcurementUrl(filters, 1),

        previousUrl: buildProcurementUrl(
            filters,
            Math.max(1, page - 1)
        ),

        nextUrl: buildProcurementUrl(
            filters,
            Math.min(totalPages, page + 1)
        ),

        lastUrl: buildProcurementUrl(
            filters,
            totalPages
        ),

        refreshUrl: buildProcurementUrl(
            filters,
            page,
            '/procurement/results'
        )
    };
}

/* ==========================================
   C2 — CENTRALIZED MATERIAL REQUIREMENTS
========================================== */

async function findRequirements(filters) {

    const scope = buildScope(filters);

    const conditions = ['1 = 1'];

    const params = [...scope.params];

    // Search material requirements.
    if (filters.q) {

        conditions.push(`
            (
                m.material_name LIKE ?
                OR m.material_id LIKE ?
                OR pa.activity_name LIKE ?
                OR p.project_name LIKE ?
                OR c.company_name LIKE ?
                OR CONCAT(c.company_code, '-', p.project_code) LIKE ?
            )
        `);

        params.push(
            ...Array(6).fill('%' + filters.q + '%')
        );
    }

    // Filter PO linkage status.
    if (filters.status === 'linked') {
        conditions.push(PO_EXISTS_SQL);
    } else if (filters.status === 'unlinked') {
        conditions.push('NOT ' + PO_HISTORY_SQL);
    } else if (filters.status === 'replacement') {
        conditions.push(PO_HISTORY_SQL, 'NOT ' + PO_EXISTS_SQL);
    }

    const whereSQL =
        'WHERE 1 = 1' +
        scope.sql +
        ' AND ' +
        conditions.join(' AND ');

    // Count matching records.
    const [countRows] = await db().execute(`
        SELECT COUNT(*) AS total
        ${REQUIREMENT_FROM}
        ${whereSQL}
    `, params);

    const pagination = preparePagination(
        Number(countRows[0].total),
        filters
    );

    // Preserve the current Procurement list.
    const returnTo = buildProcurementUrl(
        filters,
        pagination.page
    );

    // Retrieve current page.
    const [rows] = await db().execute(`
        SELECT
            pmr.requirement_id,
            pmr.material_id,
            pmr.required_quantity,
            pmr.notes,

            DATE_FORMAT(
                pmr.required_date,
                '%d/%m/%Y'
            ) AS required_date_display,

            m.material_name,
            m.unit,
            m.specification,

            pa.activity_name,

            p.project_id,
            p.project_name,
            p.project_code,

            c.company_id,
            c.company_name,
            c.company_code,

            ${PO_EXISTS_SQL} AS is_linked,
            ${PO_HISTORY_SQL} AS has_history

        ${REQUIREMENT_FROM}
        ${whereSQL}

        ORDER BY
            pmr.required_date ASC,
            c.company_name ASC,
            p.project_name ASC,
            m.material_name ASC,
            pmr.requirement_id ASC

        LIMIT ${pagination.pageSize}
        OFFSET ${pagination.offset}

    `, params);

    // Retrieve linked POs for the current page.
    const linkedIds = rows
        .filter(r => Number(r.has_history) === 1)
        .map(r => r.requirement_id);

    const ordersByRequirement = new Map();

    if (linkedIds.length) {

        const placeholders = linkedIds
            .map(() => '?')
            .join(',');

        const [linkedOrders] = await db().execute(`
            SELECT DISTINCT
                poi.requirement_id,
                po.purchase_order_id,
                po.po_number,
                po.project_id,
                st.status_name

            FROM purchase_order_items poi

            JOIN purchase_orders po
                ON poi.purchase_order_id = po.purchase_order_id

            LEFT JOIN statuses st
                ON po.status_id = st.status_id

            JOIN project_materials_requirements req_material
                ON poi.requirement_id = req_material.requirement_id

            JOIN project_activities req_activity
                ON req_material.activity_id = req_activity.activity_id
               AND req_activity.project_id = po.project_id

            WHERE poi.requirement_id IN (${placeholders})

            ORDER BY po.po_number, po.purchase_order_id

        `, linkedIds);

        for (const order of linkedOrders) {

            const list = ordersByRequirement.get(
                order.requirement_id
            ) || [];

            const poNumber =
                order.po_number || order.purchase_order_id;

            list.push({
                poNumber,

                status: order.status_name || '-',

                statusBadge:
                    PO_STATUS_BADGES[order.status_name]
                    || 'bg-secondary',

                url: buildProjectUrl(
                    order.project_id,
                    'orders',
                    poNumber,
                    returnTo
                )
            });

            ordersByRequirement.set(
                order.requirement_id,
                list
            );
        }
    }

    const requirements = rows.map(row => ({

        ...row,

        isLinked: Number(row.is_linked) === 1,
        needsReplacement: Number(row.has_history) === 1 && Number(row.is_linked) === 0,

        requiredQuantity: formatQuantity(
            row.required_quantity
        ),

        projectReference: [
            row.company_code,
            row.project_code
        ].filter(Boolean).join('-'),

        collapseId:
            'procurement-requirement-' + row.requirement_id,

        projectUrl: buildProjectUrl(
            row.project_id,
            'materials',
            '',
            returnTo
        ),

        projectOrdersUrl: buildProjectUrl(
            row.project_id,
            'orders',
            '',
            returnTo
        ),

        createDraftUrl:
            '/project-purchase-orders/' +
            encodeURIComponent(row.project_id) +
            '/drafts/' +
            encodeURIComponent(row.requirement_id),

        linkedOrders:
            ordersByRequirement.get(row.requirement_id) || []
    }));

    return {
        ...pagination,
        isMaterials: true,
        isOrders: false,
        requirements,
        refreshEvent: 'requirement-changed'
    };
}

/* ==========================================
   C3 — CENTRALIZED PURCHASE ORDERS
========================================== */

async function findPurchaseOrders(filters) {

    const scope = buildScope(filters);

    const conditions = [
        "st.status_type = 'Purchase Order'"
    ];

    const params = [...scope.params];

    // Filter PO status.
    if (filters.status) {
        conditions.push('st.status_name = ?');
        params.push(filters.status);
    }

    // Search purchase orders.
    if (filters.q) {

        conditions.push(`
            (
                po.po_number LIKE ?
                OR po.purchase_order_id LIKE ?
                OR c.company_name LIKE ?
                OR p.project_name LIKE ?
                OR s.supplier_name LIKE ?
                OR CONCAT(c.company_code, '-', p.project_code) LIKE ?

                OR EXISTS (
                    SELECT 1

                    FROM purchase_order_items poi

                    LEFT JOIN project_materials_requirements pmr
                        ON poi.requirement_id = pmr.requirement_id

                    LEFT JOIN supplier_materials sm
                        ON poi.supplier_material_id = sm.supplier_material_id

                    LEFT JOIN materials m
                        ON m.material_id = COALESCE(
                            sm.material_id,
                            pmr.material_id
                        )

                    WHERE poi.purchase_order_id = po.purchase_order_id

                    AND (
                        m.material_name LIKE ?
                        OR m.material_id LIKE ?
                    )
                )
            )
        `);

        params.push(
            ...Array(8).fill('%' + filters.q + '%')
        );
    }

    const whereSQL =
        'WHERE 1 = 1' +
        scope.sql +
        ' AND ' +
        conditions.join(' AND ');

    // Count matching purchase orders.
    const [countRows] = await db().execute(`
        SELECT COUNT(*) AS total
        ${ORDER_FROM}
        ${whereSQL}
    `, params);

    const pagination = preparePagination(
        Number(countRows[0].total),
        filters
    );

    // Preserve the current Procurement list.
    const returnTo = buildProcurementUrl(
        filters,
        pagination.page
    );

    // Retrieve current PO page.
    const [rows] = await db().execute(`
        SELECT
            po.purchase_order_id,
            po.po_number,
            po.project_id,
            po.supplier_id,
            po.notes,
            (SELECT d.reason FROM purchase_order_declines d WHERE d.purchase_order_id=po.purchase_order_id) AS decline_reason,

            DATE_FORMAT(
                po.order_date,
                '%d/%m/%Y'
            ) AS order_date_display,

            DATE_FORMAT(
                po.expected_delivery_date,
                '%d/%m/%Y'
            ) AS expected_delivery_display,

            c.company_id,
            c.company_code,
            c.company_name,

            p.project_code,
            p.project_name,

            s.supplier_name,
            st.status_name

        ${ORDER_FROM}
        ${whereSQL}

        ORDER BY
            po.order_date DESC,
            po.purchase_order_id DESC

        LIMIT ${pagination.pageSize}
        OFFSET ${pagination.offset}

    `, params);

    if (!rows.length) {

        return {
            ...pagination,
            isMaterials: false,
            isOrders: true,
            orders: [],
            refreshEvent: 'po-changed'
        };
    }

    const poIds = rows.map(
        row => row.purchase_order_id
    );

    const placeholders = poIds
        .map(() => '?')
        .join(',');

    /* ==========================================
       PURCHASE ORDER ITEMS
    ========================================== */

    const [itemRows] = await db().execute(`
        SELECT
            poi.po_item_id,
            poi.purchase_order_id,
            poi.requirement_id,
            poi.ordered_quantity,

            m.material_id,
            m.material_name,
            m.specification,
            m.unit,

            pa.activity_name,

            DATE_FORMAT(
                pmr.required_date,
                '%d/%m/%Y'
            ) AS required_date_display,

            FORMAT(
                poi.agreed_unit_price,
                2,
                'en_US'
            ) AS unit_price_display,

            FORMAT(
                poi.ordered_quantity * poi.agreed_unit_price,
                2,
                'en_US'
            ) AS subtotal_display

        FROM purchase_order_items poi

        LEFT JOIN project_materials_requirements pmr
            ON poi.requirement_id = pmr.requirement_id

        LEFT JOIN project_activities pa
            ON pmr.activity_id = pa.activity_id

        LEFT JOIN supplier_materials sm
            ON poi.supplier_material_id = sm.supplier_material_id

        LEFT JOIN materials m
            ON m.material_id = COALESCE(
                sm.material_id,
                pmr.material_id
            )

        WHERE poi.purchase_order_id IN (${placeholders})

        ORDER BY
            poi.purchase_order_id,
            poi.po_item_id

    `, poIds);

    /* ==========================================
       PURCHASE ORDER TOTALS
    ========================================== */

    const [totalRows] = await db().execute(`
        SELECT
            poi.purchase_order_id,

            DATE_FORMAT(
                MIN(pmr.required_date),
                '%d/%m/%Y'
            ) AS required_date_display,

            CASE
                WHEN COUNT(*) = COUNT(
                    CASE
                        WHEN poi.agreed_unit_price >= 0
                        THEN 1
                    END
                )
                THEN FORMAT(
                    SUM(
                        poi.ordered_quantity * poi.agreed_unit_price
                    ),
                    2,
                    'en_US'
                )
                ELSE NULL
            END AS total_amount_display

        FROM purchase_order_items poi

        LEFT JOIN project_materials_requirements pmr
            ON poi.requirement_id = pmr.requirement_id

        WHERE poi.purchase_order_id IN (${placeholders})

        GROUP BY poi.purchase_order_id

    `, poIds);

    /* ==========================================
       PURCHASE ORDER STATUS HISTORY
    ========================================== */

    const [historyRows] = await db().execute(`
        SELECT
            h.history_id,
            h.purchase_order_id,
            st.status_name,

            DATE_FORMAT(
                h.changed_at,
                '%Y-%m-%dT%H:%i:%sZ'
            ) AS changed_at_utc

        FROM purchase_order_status_history h

        JOIN statuses st
            ON h.status_id = st.status_id

        WHERE h.purchase_order_id IN (${placeholders})

        ORDER BY
            h.purchase_order_id,
            h.changed_at ASC,
            h.history_id ASC

    `, poIds);

    /* ==========================================
       ORGANIZE ITEMS, TOTALS AND HISTORY
    ========================================== */

    const itemsByOrder = new Map();

    for (const item of itemRows) {

        const list = itemsByOrder.get(
            item.purchase_order_id
        ) || [];

        list.push({
            ...item,

            orderedQuantity: formatQuantity(
                item.ordered_quantity
            ),

            unitPrice: item.unit_price_display ?? '-',

            subtotal: item.subtotal_display ?? '-'
        });

        itemsByOrder.set(
            item.purchase_order_id,
            list
        );
    }

    const totalsByOrder = new Map(
        totalRows.map(row => [
            row.purchase_order_id,
            row
        ])
    );

    const historyByOrder = new Map();

    for (const event of historyRows) {

        const list = historyByOrder.get(
            event.purchase_order_id
        ) || [];

        list.push({
            status: event.status_name,

            statusBadge:
                PO_STATUS_BADGES[event.status_name]
                || 'bg-secondary',

            changedAtUTC: event.changed_at_utc
        });

        historyByOrder.set(
            event.purchase_order_id,
            list
        );
    }

    /* ==========================================
       FORMAT PURCHASE ORDER VIEW DATA
    ========================================== */

    const orders = rows.map(row => {

        const poId = row.purchase_order_id;

        const poNumber = row.po_number || poId;

        const items = itemsByOrder.get(poId) || [];

        const totals = totalsByOrder.get(poId);

        const history = historyByOrder.get(poId) || [];

        const materialNames = [
            ...new Set(
                items
                    .map(item => item.material_name)
                    .filter(Boolean)
            )
        ];

        const isDraft = row.status_name === 'Draft';

        return {
            ...row,

            poNumber,

            materialsDisplay:
                materialNames.join(', ') || '-',

            supplierDisplay:
                row.supplier_name || 'Not Selected',

            requiredDate:
                totals?.required_date_display || '-',

            totalAmount:
                totals?.total_amount_display ?? '-',

            projectReference: [
                row.company_code,
                row.project_code
            ].filter(Boolean).join('-'),

            statusBadge:
                PO_STATUS_BADGES[row.status_name]
                || 'bg-secondary',

            collapseId:
                'procurement-order-' + poId,

            isDraft,

            items,
            history,

            projectUrl: buildProjectUrl(
                row.project_id,
                'orders',
                poNumber,
                returnTo
            ),

            canSelectSupplier:
                isDraft &&
                items.length === 1 &&
                isUUID(poId),

            supplierSelectionUrl: buildSupplierSelectionUrl(
                row.project_id,
                poId,
                returnTo
            ),

            supplierSelectionLabel:
                row.supplier_id
                    ? 'Change Supplier'
                    : 'Select Supplier'
        };
    });

    return {
        ...pagination,
        isMaterials: false,
        isOrders: true,
        orders,
        refreshEvent: 'po-changed'
    };
}

/* ==========================================
   STATUS FILTER OPTIONS
========================================== */

function buildStatusOptions(filters) {

    let options = [];

    if (filters.tab === 'materials') {

        options = [
            { value: 'linked', label: 'Linked' },
            { value: 'unlinked', label: 'Not Linked' },
            { value: 'replacement', label: 'Replacement Required' }
        ];

    } else if (filters.tab === 'orders') {

        options = PO_STATUSES.map(status => ({
            value: status,
            label: status
        }));
    }

    return options.map(option => ({
        ...option,
        selected: option.value === filters.status
    }));
}

/* ==========================================
   READ — PROCUREMENT MAIN WORKSPACE
========================================== */

router.get('/', async (req, res) => {

    try {

        const filters = readFilters(req.query, req.user);

        const filterOptions = await loadFilterOptions(filters);

        const tabs = PROCUREMENT_TABS.map(tab => ({
            ...tab,

            active: tab.value === filters.tab,

            url: buildProcurementUrl({
                tab: tab.value,
                company_id: filters.company_id,
                project_id: filters.project_id,
                pageSize: filters.pageSize,
                page: 1
            })
        }));

        let overview = null;
        let results = null;

        if (filters.tab === 'overview') {

            overview = await getOverview(filters);

        } else if (filters.tab === 'materials') {

            results = await findRequirements(filters);

        } else if (filters.tab === 'orders') {

            results = await findPurchaseOrders(filters);
        }

        return res.render('procurement/index', {

            layout: false,

            ...filterOptions,

            tabs,

            activeTab: filters.tab,

            q: filters.q,

            statusOptions: buildStatusOptions(filters),

            pageSizeOptions: PAGE_SIZE_OPTIONS.map(size => ({
                value: size,
                selected: size === filters.pageSize
            })),

            resetUrl: buildProcurementUrl({
                tab: filters.tab,
                pageSize: 25,
                page: 1
            }),

            tab_overview: filters.tab === 'overview',
            tab_materials: filters.tab === 'materials',
            tab_orders: filters.tab === 'orders',

            isList: filters.tab !== 'overview',

            overview,
            results
        });

    } catch (error) {

        console.error(
            'Centralized Procurement Error:',
            error
        );

        return res.status(error.status || 500).send(
            [400, 403].includes(error.status)
                ? error.message
                : 'Unable to load Procurement Management. Check the server terminal.'
        );
    }
});

/* ==========================================
   READ — PROCUREMENT LIST RESULTS
========================================== */

router.get('/results', async (req, res) => {

    try {

        const filters = readFilters(req.query, req.user);

        await loadFilterOptions(filters);

        let results;

        if (filters.tab === 'materials') {

            results = await findRequirements(filters);

        } else if (filters.tab === 'orders') {

            results = await findPurchaseOrders(filters);

        } else {

            return res.status(400).send(
                'Invalid procurement results tab.'
            );
        }

        return res.render('procurement/results', {
            layout: false,
            ...results
        });

    } catch (error) {

        console.error(
            'Procurement Results Error:',
            error
        );

        return res.status(error.status || 500).send(
            'Unable to refresh procurement results.'
        );
    }
});

module.exports = router;