const express = require('express');
const permissions = require('../utils/permissions');

const router = express.Router();


// ==========================================
// ROLE AND STATUS BADGES
// ==========================================

const ROLE_BADGES = {
    'Platform Admin': 'bg-dark',
    'Company Admin': 'bg-danger',
    'Project Manager': 'bg-primary',
    'Procurement Officer': 'bg-success',
    'Site Engineer': 'bg-warning text-dark'
};


const STATUS_BADGES = {

    // Project statuses

    'Planned': 'bg-secondary',
    'In Progress': 'bg-primary',
    'On Hold': 'bg-warning text-dark',
    'Completed': 'bg-success',
    'Cancelled': 'bg-danger',

    // Purchase order statuses

    'Draft': 'bg-secondary',
    'Issued': 'bg-primary',
    'Confirmed': 'bg-info text-dark',
    'Declined': 'bg-danger'

};


// ==========================================
// COMPANY DATA ISOLATION
// ==========================================

function isPlatformAdmin(user) {

    return user &&
        user.is_platform_admin === true &&
        user.role_name === permissions.PLATFORM_ADMIN;

}


function companyScope(user, alias) {

    // Platform Admin can access all companies

    if (isPlatformAdmin(user)) {

        return {
            sql: '1 = 1',
            params: []
        };

    }


    // Reject invalid company assignments

    if (
        !user ||
        !user.company_id ||
        !permissions.isCompanyRole(user.role_name)
    ) {

        return {
            sql: '1 = 0',
            params: []
        };

    }


    // Company accounts can access their own company only

    return {
        sql: `${alias}.company_id = ?`,
        params: [user.company_id]
    };

}


// ==========================================
// NUMBER FORMATTING
// ==========================================

function formatCompact(value) {

    const number = Number(value) || 0;

    if (number >= 1e9) {

        return (number / 1e9).toFixed(2) + ' B';

    }

    if (number >= 1e6) {

        return (number / 1e6).toFixed(2) + ' M';

    }

    return number.toLocaleString('en-US');

}


function formatNumber(value) {

    return (Number(value) || 0).toLocaleString('en-US');

}


// ==========================================
// DASHBOARD SUMMARY
// ==========================================

async function loadSummary(db, user) {

    const projectScope = companyScope(user, 'p');

    const userScope = companyScope(user, 'u');

    const companyDataScope = companyScope(user, 'c');


    const SQL = `
        WITH scoped_projects AS (

            SELECT
                p.project_id,
                p.status_id

            FROM projects p

            WHERE ${projectScope.sql}

        ),

        scoped_orders AS (

            SELECT
                po.purchase_order_id

            FROM purchase_orders po

            JOIN scoped_projects p
                ON po.project_id = p.project_id

        )

        SELECT

            (
                SELECT COUNT(*)
                FROM scoped_projects
            ) AS project_total,

            (
                SELECT COUNT(*)

                FROM scoped_projects p

                JOIN statuses s
                    ON p.status_id = s.status_id

                WHERE s.status_name = 'In Progress'

            ) AS project_in_progress,

            (
                SELECT COUNT(*)
                FROM materials
                WHERE is_active = 1
            ) AS material_active,

            (
                SELECT COUNT(*)
                FROM material_categories
                WHERE is_active = 1
            ) AS category_active,

            (
                SELECT COUNT(*)
                FROM suppliers
                WHERE is_active = 1
            ) AS supplier_active,

            (
                SELECT COUNT(*)
                FROM scoped_orders
            ) AS order_total,

            (
                SELECT COALESCE(
                    SUM(
                        poi.ordered_quantity *
                        poi.agreed_unit_price
                    ),
                    0
                )

                FROM purchase_order_items poi

                JOIN scoped_orders po
                    ON poi.purchase_order_id =
                       po.purchase_order_id

            ) AS order_value,

            (
                SELECT COUNT(*)

                FROM users u

                WHERE u.is_active = 1
                  AND u.supplier_id IS NULL
                  AND (${userScope.sql})

            ) AS user_active,

            (
                SELECT COUNT(*)

                FROM companies c

                WHERE c.is_active = 1
                  AND (${companyDataScope.sql})

            ) AS company_active
    `;


    const params = [
        ...projectScope.params,
        ...userScope.params,
        ...companyDataScope.params
    ];


    const [rows] = await db.execute(SQL, params);

    const s = rows[0];


    return {

        project_total:
            formatNumber(s.project_total),

        project_in_progress:
            formatNumber(s.project_in_progress),

        material_active:
            formatNumber(s.material_active),

        category_active:
            formatNumber(s.category_active),

        supplier_active:
            formatNumber(s.supplier_active),

        order_total:
            formatNumber(s.order_total),

        order_total_number:
            Number(s.order_total),

        order_value:
            formatCompact(s.order_value),

        user_active:
            formatNumber(s.user_active),

        company_active:
            formatNumber(s.company_active)

    };

}


// ==========================================
// MY PROJECTS
// ==========================================

async function loadMyProjects(db, user) {

    const scope = companyScope(user, 'p');


    const SQL = `
        SELECT

            p.project_id,
            p.project_name,

            c.company_name,

            s.status_name,

            DATE_FORMAT(
                p.start_date,
                '%Y-%m-%d'
            ) AS start_date,

            DATE_FORMAT(
                p.end_date,
                '%Y-%m-%d'
            ) AS end_date

        FROM project_members pm

        JOIN projects p
            ON pm.project_id = p.project_id

        JOIN companies c
            ON p.company_id = c.company_id

        JOIN statuses s
            ON p.status_id = s.status_id

        WHERE pm.user_id = ?
          AND (${scope.sql})

        ORDER BY
            p.start_date DESC,
            p.project_name

        LIMIT 5
    `;


    const [rows] = await db.execute(SQL, [

        user.user_id,
        ...scope.params

    ]);


    rows.forEach((row) => {

        row.status_badge =
            STATUS_BADGES[row.status_name] ||
            'bg-secondary';

    });


    return rows;

}


// ==========================================
// RECENT PURCHASE ORDERS
// ==========================================

async function loadRecentOrders(db, user) {

    const scope = companyScope(user, 'p');


    const SQL = `
        SELECT

            po.po_number,

            p.project_name,

            sp.supplier_name,

            s.status_name,

            DATE_FORMAT(
                po.order_date,
                '%Y-%m-%d'
            ) AS order_date

        FROM purchase_orders po

        JOIN projects p
            ON po.project_id = p.project_id

        LEFT JOIN suppliers sp
            ON po.supplier_id = sp.supplier_id

        JOIN statuses s
            ON po.status_id = s.status_id

        WHERE ${scope.sql}

        ORDER BY
            po.order_date DESC,
            po.po_number DESC

        LIMIT 5
    `;


    const [rows] = await db.execute(
        SQL,
        scope.params
    );


    rows.forEach((row) => {

        row.status_badge =
            STATUS_BADGES[row.status_name] ||
            'bg-secondary';

    });


    return rows;

}


// ==========================================
// PURCHASE ORDER STATUS DISTRIBUTION
// ==========================================

async function loadOrderStatus(db, user, orderTotal) {

    const scope = companyScope(user, 'p');


    const SQL = `
        SELECT

            s.status_name,

            COUNT(
                po.purchase_order_id
            ) AS total

        FROM statuses s

        LEFT JOIN (

            SELECT
                po.purchase_order_id,
                po.status_id

            FROM purchase_orders po

            JOIN projects p
                ON po.project_id = p.project_id

            WHERE ${scope.sql}

        ) po
            ON po.status_id = s.status_id

        WHERE s.status_type = 'Purchase Order'

        GROUP BY
            s.status_id,
            s.status_name

        ORDER BY FIELD(
            s.status_name,
            'Draft',
            'Issued',
            'Confirmed',
            'Completed',
            'Cancelled',
            'Declined'
        )
    `;


    const [rows] = await db.execute(
        SQL,
        scope.params
    );


    return rows.map((row) => {

        const total = Number(row.total);


        return {

            status_name: row.status_name,

            total: formatNumber(total),

            // Preserve the existing bar display behaviour

            percent:
                orderTotal > 0
                    ? (
                        total > 0
                            ? Math.max(
                                1,
                                Math.round(
                                    total / orderTotal * 100
                                )
                            )
                            : 0
                    )
                    : 0,

            status_badge:
                STATUS_BADGES[row.status_name] ||
                'bg-secondary'

        };

    });

}


// ==========================================
// ROLE-SPECIFIC QUICK ACTIONS
// ==========================================

function quickActions(role_name) {

    const actions = {

        'Platform Admin': [

            {
                label: 'Manage Users',
                icon: 'bi-people',
                href: '/users',
                area: 'users'
            },

            {
                label: 'Manage Companies',
                icon: 'bi-buildings',
                href: '/companies',
                area: 'companies'
            },

            {
                label: 'Projects',
                icon: 'bi-kanban',
                href: '/projects',
                area: 'projects'
            }

        ],


        'Company Admin': [

            {
                label: 'Manage Users',
                icon: 'bi-people',
                href: '/users',
                area: 'users'
            },

            {
                label: 'Manage Projects',
                icon: 'bi-kanban',
                href: '/projects',
                area: 'projects'
            },

            {
                label: 'Procurement',
                icon: 'bi-cart-check',
                href: '/procurement',
                area: 'procurement'
            }

        ],


        'Project Manager': [

            {
                label: 'Manage Projects',
                icon: 'bi-kanban',
                href: '/projects',
                area: 'projects'
            },

            {
                label: 'Supplier Evaluation',
                icon: 'bi-clipboard-data',
                href: '/evaluations',
                area: 'evaluations'
            },

            {
                label: 'Marketplace',
                icon: 'bi-shop',
                href: '/marketplace',
                area: 'marketplace'
            }

        ],


        'Procurement Officer': [

            {
                label: 'Marketplace',
                icon: 'bi-shop',
                href: '/marketplace',
                area: 'marketplace'
            },

            {
                label: 'Suppliers',
                icon: 'bi-truck',
                href: '/suppliers',
                area: 'suppliers'
            },

            {
                label: 'Goods Receiving',
                icon: 'bi-box-arrow-in-down',
                href: '/receiving',
                area: 'receiving'
            },

            {
                label: 'Supplier Evaluation',
                icon: 'bi-clipboard-data',
                href: '/evaluations',
                area: 'evaluations'
            }

        ],


        'Site Engineer': [

            {
                label: 'Projects (Activities & Material Needs)',
                icon: 'bi-kanban',
                href: '/projects',
                area: 'projects'
            },

            {
                label: 'Goods Receiving',
                icon: 'bi-box-arrow-in-down',
                href: '/receiving',
                area: 'receiving'
            },

            {
                label: 'Material List',
                icon: 'bi-boxes',
                href: '/materials',
                area: 'materials'
            }

        ]

    };


    const can = permissions.forRole(role_name);


    return (actions[role_name] || []).filter(

        (action) =>
            can[action.area] &&
            can[action.area].view

    );

}


// ==========================================
// READ: DASHBOARD
// ==========================================

router.get('/', async (req, res) => {

    const db = router.connection.promise();

    const user = req.user;


    try {

        const summary =
            await loadSummary(db, user);


        const [

            myProjects,
            recentOrders,
            orderStatus

        ] = await Promise.all([

            loadMyProjects(
                db,
                user
            ),

            loadRecentOrders(
                db,
                user
            ),

            loadOrderStatus(
                db,
                user,
                summary.order_total_number
            )

        ]);


        const platform = isPlatformAdmin(user);


        res.render('dashboard/index', {

            user: user,

            roleBadge:
                ROLE_BADGES[user.role_name] ||
                'bg-secondary',

            isPlatformAdmin: platform,

            isCompanyAdmin:
                permissions.isCompanyAdmin(
                    user.role_name
                ),

            scopeLabel:
                platform
                    ? 'All Companies'
                    : user.company_name,

            today: new Date().toLocaleDateString(
                'en-GB',
                {
                    weekday: 'long',
                    day: 'numeric',
                    month: 'long',
                    year: 'numeric'
                }
            ),

            summary: summary,

            myProjects: myProjects,

            recentOrders: recentOrders,

            orderStatus: orderStatus,

            quickActions:
                quickActions(user.role_name),

            access:
                permissions.summaryForRole(
                    user.role_name
                )

        });

    } catch (err) {

        console.error(
            'Error loading dashboard:',
            err
        );


        res.status(500).send(`
            <div class="alert alert-danger mt-4"
                role="alert">

                <i class="bi bi-exclamation-triangle me-2"></i>

                Unable to load the dashboard.

            </div>
        `);

    }

});


module.exports = router;