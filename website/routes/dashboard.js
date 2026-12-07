const express = require('express');
const permissions = require('../utils/permissions');

const router = express.Router();

// Badge colours (the same colours as the Users and Projects pages)
const ROLE_BADGES = {
    'Administrator': 'bg-danger',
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
    'Confirmed': 'bg-info text-dark'
};


// Helper: 27505483300 -> "27.51 B" (short form for large values)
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


// Helper: 46835 -> "46,835"
function formatNumber(value) {
    return (Number(value) || 0).toLocaleString('en-US');
}


// Helper: summary numbers for the cards at the top
async function loadSummary(db) {

    const [rows] = await db.query(`
        SELECT
            (SELECT COUNT(*) FROM projects) AS project_total,

            (SELECT COUNT(*)
             FROM projects p
             JOIN statuses s ON p.status_id = s.status_id
             WHERE s.status_name = 'In Progress') AS project_in_progress,

            (SELECT COUNT(*) FROM materials WHERE is_active = 1) AS material_active,
            (SELECT COUNT(*) FROM material_categories WHERE is_active = 1) AS category_active,
            (SELECT COUNT(*) FROM suppliers WHERE is_active = 1) AS supplier_active,
            (SELECT COUNT(*) FROM purchase_orders) AS order_total,

            (SELECT COALESCE(SUM(ordered_quantity * agreed_unit_price), 0)
             FROM purchase_order_items) AS order_value,

            (SELECT COUNT(*) FROM users WHERE is_active = 1) AS user_active,
            (SELECT COUNT(*) FROM companies WHERE is_active = 1) AS company_active
    `);

    const s = rows[0];

    return {
        project_total: formatNumber(s.project_total),
        project_in_progress: formatNumber(s.project_in_progress),
        material_active: formatNumber(s.material_active),
        category_active: formatNumber(s.category_active),
        supplier_active: formatNumber(s.supplier_active),
        order_total: formatNumber(s.order_total),
        order_total_number: Number(s.order_total),
        order_value: formatCompact(s.order_value),
        user_active: formatNumber(s.user_active),
        company_active: formatNumber(s.company_active)
    };
}


// Helper: projects the signed-in user is a member of
async function loadMyProjects(db, user_id) {

    const [rows] = await db.execute(`
        SELECT
            p.project_id,
            p.project_name,
            c.company_name,
            s.status_name,
            DATE_FORMAT(p.start_date, '%Y-%m-%d') AS start_date,
            DATE_FORMAT(p.end_date, '%Y-%m-%d') AS end_date
        FROM project_members pm
        JOIN projects p ON pm.project_id = p.project_id
        JOIN companies c ON p.company_id = c.company_id
        JOIN statuses s ON p.status_id = s.status_id
        WHERE pm.user_id = ?
        ORDER BY p.start_date DESC, p.project_name
        LIMIT 5
    `, [user_id]);

    rows.forEach((row) => {
        row.status_badge = STATUS_BADGES[row.status_name] || 'bg-secondary';
    });

    return rows;
}


// Helper: the five newest purchase orders
async function loadRecentOrders(db) {

    const [rows] = await db.query(`
        SELECT
            po.po_number,
            p.project_name,
            sp.supplier_name,
            s.status_name,
            DATE_FORMAT(po.order_date, '%Y-%m-%d') AS order_date
        FROM purchase_orders po
        JOIN projects p ON po.project_id = p.project_id
        LEFT JOIN suppliers sp ON po.supplier_id = sp.supplier_id
        JOIN statuses s ON po.status_id = s.status_id
        ORDER BY po.order_date DESC, po.po_number DESC
        LIMIT 5
    `);

    rows.forEach((row) => {
        row.status_badge = STATUS_BADGES[row.status_name] || 'bg-secondary';
    });

    return rows;
}


// Helper: how many purchase orders are in each status (bars)
async function loadOrderStatus(db, orderTotal) {

    const [rows] = await db.query(`
        SELECT
            s.status_name,
            COUNT(po.purchase_order_id) AS total
        FROM statuses s
        LEFT JOIN purchase_orders po
            ON po.status_id = s.status_id
        WHERE s.status_type = 'Purchase Order'
        GROUP BY s.status_id, s.status_name
        ORDER BY FIELD(s.status_name, 'Draft', 'Issued', 'Confirmed', 'Completed', 'Cancelled')
    `);

    return rows.map((row) => {

        const total = Number(row.total);

        return {
            status_name: row.status_name,
            total: formatNumber(total),

            // Bar width in percent (at least 1% so a small, non-zero count is visible)
            percent: orderTotal > 0
                ? (total > 0 ? Math.max(1, Math.round(total / orderTotal * 100)) : 0)
                : 0,

            status_badge: STATUS_BADGES[row.status_name] || 'bg-secondary'
        };
    });
}


// Helper: shortcut buttons for the signed-in user's role
// (only pages the role may open, see utils/permissions.js)
function quickActions(role_name) {

    const actions = {
        'Administrator': [
            { label: 'Manage Users', icon: 'bi-people', href: '/users', area: 'users' },
            { label: 'Manage Companies', icon: 'bi-buildings', href: '/companies', area: 'companies' },
            { label: 'Projects', icon: 'bi-kanban', href: '/projects', area: 'projects' }
        ],
        'Project Manager': [
            { label: 'Manage Projects', icon: 'bi-kanban', href: '/projects', area: 'projects' },
            { label: 'Supplier Evaluation', icon: 'bi-clipboard-data', href: '/evaluations', area: 'evaluations' },
            { label: 'Marketplace', icon: 'bi-shop', href: '/marketplace', area: 'marketplace' }
        ],
        'Procurement Officer': [
            { label: 'Marketplace', icon: 'bi-shop', href: '/marketplace', area: 'marketplace' },
            { label: 'Manage Suppliers', icon: 'bi-truck', href: '/suppliers', area: 'suppliers' },
            { label: 'Goods Receiving', icon: 'bi-box-arrow-in-down', href: '/receiving', area: 'receiving' },
            { label: 'Supplier Evaluation', icon: 'bi-clipboard-data', href: '/evaluations', area: 'evaluations' }
        ],
        'Site Engineer': [
            { label: 'Projects (Activities & Material Needs)', icon: 'bi-kanban', href: '/projects', area: 'projects' },
            { label: 'Goods Receiving', icon: 'bi-box-arrow-in-down', href: '/receiving', area: 'receiving' },
            { label: 'Material List', icon: 'bi-boxes', href: '/materials', area: 'materials' }
        ]
    };

    const can = permissions.forRole(role_name);

    return (actions[role_name] || []).filter(action => can[action.area].view);
}


// READ: Dashboard (the home page after signing in)
router.get('/', async (req, res) => {

    const db = router.connection.promise();
    const user = req.user;

    try {
        const summary = await loadSummary(db);

        const [myProjects, recentOrders, orderStatus] = await Promise.all([
            loadMyProjects(db, user.user_id),
            loadRecentOrders(db),
            loadOrderStatus(db, summary.order_total_number)
        ]);

        res.render('dashboard/index', {
            user: user,
            roleBadge: ROLE_BADGES[user.role_name] || 'bg-secondary',

            today: new Date().toLocaleDateString('en-GB', {
                weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
            }),

            summary: summary,
            myProjects: myProjects,
            recentOrders: recentOrders,
            orderStatus: orderStatus,
            quickActions: quickActions(user.role_name),
            access: permissions.summaryForRole(user.role_name)
        });

    } catch (err) {
        console.error('Error loading dashboard:', err);
        res.status(500).send(`
            <div class="alert alert-danger mt-4" role="alert">
                <i class="bi bi-exclamation-triangle me-2"></i>
                Unable to load the dashboard.
            </div>
        `);
    }
});


module.exports = router;
