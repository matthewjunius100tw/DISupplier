'use strict';

const { SUPPLIER } = require('../utils/permissions');

// Only orders known to have reached the supplier are visible. Cancelled
// orders must have a recorded non-draft history; a cancelled draft is private.
const VISIBLE_ORDERS = `
    FROM purchase_orders po
    JOIN statuses ps ON ps.status_id = po.status_id
        AND ps.status_type = 'Purchase Order'
    WHERE po.supplier_id = ?
      AND (ps.status_name IN ('Issued', 'Confirmed', 'Completed')
        OR (ps.status_name IN ('Cancelled', 'Declined') AND EXISTS (
            SELECT 1 FROM purchase_order_status_history h
            JOIN statuses hs ON hs.status_id = h.status_id
                AND hs.status_type = 'Purchase Order'
            WHERE h.purchase_order_id = po.purchase_order_id
              AND hs.status_name IN ('Issued', 'Confirmed', 'Completed', 'Declined')
        )))`;

const STATUS = {
    Issued: 'bg-primary', Confirmed: 'bg-info text-dark',
    Completed: 'bg-success', Cancelled: 'bg-secondary', Declined: 'bg-danger'
};
const number = value => Number(value) || 0;
const fmt = value => number(value).toLocaleString('en-US');
const score = value => value == null ? '—' : Number(value).toFixed(1);

async function loadDashboard(db, supplierId) {
    // Each query has its own supplier scope. No supplier ID from client input.
    const [orderResult, deliveryResult, stockResult, evaluationResult, recentResult] = await Promise.all([
        db.execute(`SELECT ps.status_name, COUNT(*) AS total ${VISIBLE_ORDERS}
            GROUP BY ps.status_name`, [supplierId]),
        db.execute(`WITH visible_orders AS (
            SELECT po.purchase_order_id, ps.status_name ${VISIBLE_ORDERS}
        )
        SELECT
            (SELECT COUNT(*) FROM deliveries d
                JOIN visible_orders vo ON vo.purchase_order_id = d.purchase_order_id
                JOIN statuses ds ON ds.status_id = d.status_id AND ds.status_type = 'Delivery'
                WHERE vo.status_name = 'Confirmed' AND ds.status_name = 'Scheduled') AS scheduled,
            (SELECT COUNT(*) FROM deliveries d
                JOIN visible_orders vo ON vo.purchase_order_id = d.purchase_order_id
                JOIN statuses ds ON ds.status_id = d.status_id AND ds.status_type = 'Delivery'
                WHERE vo.status_name = 'Confirmed' AND ds.status_name = 'In Transit') AS in_transit,
            (SELECT COUNT(DISTINCT vo.purchase_order_id) FROM visible_orders vo
                JOIN deliveries d ON d.purchase_order_id = vo.purchase_order_id
                JOIN statuses ds ON ds.status_id = d.status_id AND ds.status_type = 'Delivery'
                JOIN delivery_items di ON di.delivery_id = d.delivery_id
                WHERE vo.status_name = 'Confirmed' AND ds.status_name IN ('Delivered', 'Partially Delivered')
                  AND di.rejected_quantity > 0) AS orders_with_rejections`, [supplierId]),
        db.execute(`SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN sm.is_available = 1 AND sm.available_quantity > 0
                AND sm.unit_price IS NOT NULL THEN 1 ELSE 0 END),0) AS available,
            COALESCE(SUM(CASE WHEN sm.is_available = 1 AND sm.available_quantity = 0
                THEN 1 ELSE 0 END),0) AS out_of_stock
            FROM supplier_materials sm
            JOIN materials m ON m.material_id = sm.material_id AND m.is_active = 1
            WHERE sm.supplier_id = ?`, [supplierId]),
        db.execute(`WITH visible_orders AS (
            SELECT po.purchase_order_id, ps.status_name ${VISIBLE_ORDERS}
        ) SELECT COUNT(*) AS total,
            AVG(e.quality_score) AS quality,
            AVG(e.delivery_score) AS delivery,
            AVG(e.service_score) AS service,
            AVG((e.quality_score + e.delivery_score + e.service_score) / 3) AS overall
            FROM supplier_evaluations e
            JOIN visible_orders vo ON vo.purchase_order_id = e.purchase_order_id
            WHERE vo.status_name = 'Completed'`, [supplierId]),
        db.execute(`WITH visible_orders AS (
            SELECT po.purchase_order_id, po.po_number, po.project_id, po.order_date,
                   po.expected_delivery_date, ps.status_name ${VISIBLE_ORDERS}
        ) SELECT vo.po_number, c.company_name, p.project_name, vo.status_name,
            DATE_FORMAT(vo.order_date, '%d/%m/%Y') AS order_date,
            DATE_FORMAT(vo.expected_delivery_date, '%d/%m/%Y') AS expected_date
            FROM visible_orders vo
            JOIN projects p ON p.project_id = vo.project_id
            JOIN companies c ON c.company_id = p.company_id
            ORDER BY vo.order_date DESC, vo.po_number DESC LIMIT 10`, [supplierId])
    ]);
    const counts = Object.fromEntries(orderResult[0].map(row => [row.status_name, number(row.total)]));
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const d = deliveryResult[0][0];
    const m = stockResult[0][0];
    const e = evaluationResult[0][0];
    const cards = [
        ['Total Purchase Orders', total, 'bi-clipboard-list', 'All visible orders'],
        ['Awaiting Confirmation', counts.Issued, 'bi-clock-history', 'Issued orders'],
        ['Confirmed Orders', counts.Confirmed, 'bi-check-circle', 'Accepted, not yet completed'],
        ['Completed Orders', counts.Completed, 'bi-check2-all', 'Including historical orders'],
        ['Deliveries in Progress', number(d.scheduled) + number(d.in_transit), 'bi-truck', 'Scheduled or in transit'],
        ['Declined / Cancelled', number(counts.Declined) + number(counts.Cancelled), 'bi-x-circle', 'Previously received orders'],
        ['Available Listings', m.available, 'bi-box-seam', 'With stock and listed price'],
        ['Out of Stock', m.out_of_stock, 'bi-exclamation-circle', 'Enabled listings with zero stock']
    ].map(([label, value, icon, detail]) => ({ label, value: fmt(value), icon, detail }));
    const statusRows = Object.keys(STATUS).map(name => ({
        name, count: fmt(counts[name]),
        badge: STATUS[name], percent: total ? (number(counts[name]) * 100 / total).toFixed(1) : '0'
    }));
    return {
        cards, statusRows,
        recentOrders: recentResult[0].map(row => ({ ...row, badge: STATUS[row.status_name] || 'bg-secondary' })),
        attention: [
            ['Issued orders awaiting confirmation', counts.Issued],
            ['Scheduled deliveries', d.scheduled],
            ['Deliveries in transit', d.in_transit],
            ['Open orders with recorded rejections', d.orders_with_rejections],
            ['Enabled listings with zero stock', m.out_of_stock]
        ].map(([label, value]) => ({ label, value: fmt(value) })),
        listings: fmt(m.total),
        evaluations: fmt(e.total),
        overall: score(e.overall),
        scores: [['Material Quality', e.quality], ['Delivery Performance', e.delivery], ['Service Quality', e.service]]
            .map(([label, value]) => ({ label, value: score(value) }))
    };
}

async function renderSupplierDashboard(req, res, db) {
    const user = req.user;
    if (!user || user.is_supplier !== true || user.role_name !== SUPPLIER ||
        !user.supplier_id || user.company_id !== null) {
        return res.status(403).send('Access denied.');
    }
    try {
        const data = await loadDashboard(db, user.supplier_id);
        res.set('Cache-Control', 'private, no-store');
        return res.render('dashboard/supplier', {
            supplier: { supplier_id: user.supplier_id, supplier_name: user.supplier_name },
            ...data
        });
    } catch (err) {
        console.error('Supplier dashboard error:', err.code || err.message);
        return res.status(500).send('<div class="alert alert-danger mt-4">Unable to load the supplier dashboard. Please try again.</div>');
    }
}
module.exports = { renderSupplierDashboard, loadDashboard };
