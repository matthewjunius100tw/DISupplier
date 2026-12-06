/* ==========================================
   B4.3 — PURCHASE ORDER WORKSPACE NAVIGATION
========================================== */

const STATUS_OPTIONS = [
    'all',
    'eligible',
    'ineligible'
];

const SORT_OPTIONS = [
    'price_asc',
    'price_desc',
    'quantity_desc',
    'supplier'
];


/* ==========================================
   VALIDATE UUID
========================================== */

function isUUID(value) {

    return typeof value === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
            .test(value);

}


/* ==========================================
   VALIDATE SUPPLIER SELECTION OPTIONS
========================================== */

function selectionOptions(query = {}) {

    const pageSize = Number(query.pageSize);

    const page = Number(query.page);

    return {

        // Display ALL suppliers by default
        status: STATUS_OPTIONS.includes(query.supplier_status)
            ? query.supplier_status
            : 'all',

        // Default sorting: lowest unit price
        sort: SORT_OPTIONS.includes(query.sort)
            ? query.sort
            : 'price_asc',

        // Supported page sizes
        pageSize: [25, 50, 100].includes(pageSize)
            ? pageSize
            : 25,

        // Validate current page number
        page: Number.isSafeInteger(page) && page > 0
            ? page
            : 1

    };

}


/* ==========================================
   BUILD SUPPLIER SELECTION URL
========================================== */

function selectionUrl(projectId, poId, options) {

    const base =
        '/marketplace/purchase-orders/' +
        encodeURIComponent(projectId) +
        '/' +
        encodeURIComponent(poId);

    if (!options) {

        return base;

    }

    const query = new URLSearchParams({

        supplier_status: options.status,

        sort: options.sort,

        pageSize: String(options.pageSize),

        page: String(options.page)

    });

    return base + '?' + query.toString();

}


/* ==========================================
   BUILD PROJECT WORKSPACE URL
========================================== */

function workspaceUrl(
    projectId,
    poId,
    options,
    keyword = ''
) {

    const query = new URLSearchParams({

        tab: 'orders'

    });

    // Preserve supplier selection state
    if (isUUID(poId)) {

        query.set(
            'supplier_po',
            poId
        );

        query.set(
            'supplier_status',
            options.status
        );

        query.set(
            'supplier_sort',
            options.sort
        );

        query.set(
            'supplier_page_size',
            String(options.pageSize)
        );

        query.set(
            'supplier_page',
            String(options.page)
        );

    } else if (keyword) {

        // Preserve the affected PO search
        query.set(
            'po_q',
            keyword
        );

    }

    return '/projects/' +
        encodeURIComponent(projectId) +
        '/details?' +
        query.toString();

}


/* ==========================================
   BUILD PURCHASE ORDERS LIST URL
========================================== */

function listUrl(
    projectId,
    keyword = '',
    navigate = false
) {

    const query = new URLSearchParams({

        project_id: projectId

    });

    if (keyword) {

        query.set(
            'q',
            keyword
        );

    }

    // Reset supplier selection navigation
    if (navigate) {

        query.set(
            'workspace_nav',
            '1'
        );

    }

    return '/project-purchase-orders?' +
        query.toString();

}


/* ==========================================
   EXPORT NAVIGATION FUNCTIONS
========================================== */

module.exports = {

    isUUID,

    selectionOptions,

    selectionUrl,

    workspaceUrl,

    listUrl

};