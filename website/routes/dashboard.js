const express = require('express');

const router = express.Router();

// Badge colours (the same colours as the Users and Projects pages)
const ROLE_BADGES = {
    'Administrator': 'bg-danger',
    'Project Manager': 'bg-primary',
    'Procurement Officer': 'bg-success',
    'Site Engineer': 'bg-warning text-dark'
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


// READ: Dashboard (the home page after signing in)
router.get('/', async (req, res) => {

    const db = router.connection.promise();
    const user = req.user;

    try {
        const summary = await loadSummary(db);

        res.render('dashboard/index', {
            user: user,
            roleBadge: ROLE_BADGES[user.role_name] || 'bg-secondary',

            today: new Date().toLocaleDateString('en-GB', {
                weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
            }),

            summary: summary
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
