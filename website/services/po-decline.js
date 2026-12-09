'use strict';
const security = require('../utils/account-security');
const { SUPPLIER } = require('../utils/permissions');

// Called inside account-security.withTransaction; all writes roll back together.
// The current issuance service only issues one-item orders; do not guess how to
// release old or partially fulfilled multi-item purchase orders.
async function declineOrder(c, actor, poId, reason) {
    if (!actor || actor.role_name !== SUPPLIER || actor.company_id !== null || !actor.supplier_id || Number(actor.must_change_password) === 1) {
        throw security.businessError(403, 'Access denied.');
    }
    if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 1000) return 'reason';
    reason = reason.trim();
    const [orders] = await c.execute(`SELECT po.purchase_order_id, po.status_id, st.status_name
        FROM purchase_orders po JOIN statuses st ON st.status_id=po.status_id AND st.status_type='Purchase Order'
        WHERE po.purchase_order_id=? AND po.supplier_id=? FOR UPDATE`, [poId, actor.supplier_id]);
    if (orders.length !== 1 || orders[0].status_name !== 'Issued') return 'closed';
    const [prior] = await c.execute(`SELECT purchase_order_id FROM purchase_order_declines WHERE purchase_order_id=? FOR UPDATE`, [poId]);
    if (prior.length) return 'closed';
    // Require evidence of the supported Draft -> Issued lifecycle, without any
    // confirmation or prior terminal transition. No fabricated stock restoration.
    const [history] = await c.execute(`SELECT st.status_name FROM purchase_order_status_history h
        JOIN statuses st ON st.status_id=h.status_id AND st.status_type='Purchase Order'
        WHERE h.purchase_order_id=? ORDER BY h.changed_at,h.history_id`, [poId]);
    if (history.length !== 2 || history[0].status_name !== 'Draft' || history[1].status_name !== 'Issued') return 'reservation';
    const [deliveries] = await c.execute(`SELECT delivery_id FROM deliveries WHERE purchase_order_id=? LIMIT 1 FOR UPDATE`, [poId]);
    if (deliveries.length) return 'reservation';
    const [items] = await c.execute(`SELECT i.supplier_material_id, i.ordered_quantity,
        (i.ordered_quantity>0 AND i.ordered_quantity=r.required_quantity AND i.agreed_unit_price IS NOT NULL AND i.agreed_unit_price>=0
         AND sm.supplier_id=? AND sm.material_id=r.material_id AND pa.project_id=po.project_id) AS valid
        FROM purchase_order_items i JOIN purchase_orders po ON po.purchase_order_id=i.purchase_order_id
        LEFT JOIN supplier_materials sm ON sm.supplier_material_id=i.supplier_material_id
        LEFT JOIN project_materials_requirements r ON r.requirement_id=i.requirement_id
        LEFT JOIN project_activities pa ON pa.activity_id=r.activity_id
        WHERE i.purchase_order_id=? FOR UPDATE`, [actor.supplier_id, poId]);
    if (items.length !== 1 || Number(items[0].valid) !== 1) return 'reservation';
    const [target] = await c.execute(`SELECT status_id FROM statuses WHERE status_type='Purchase Order' AND status_name='Declined'`);
    if (target.length !== 1) throw Error('Declined status missing or duplicated.');
    const item = items[0], qty = String(item.ordered_quantity);
    // Restore available stock, even if the supplier has disabled this listing.
    // Never change the listing's availability flag or commercial terms.
    const [stock] = await c.execute(`UPDATE supplier_materials
        SET available_quantity=available_quantity+CAST(? AS DECIMAL(15,3))
        WHERE supplier_material_id=? AND supplier_id=? AND available_quantity>=0
          AND available_quantity<=999999999999.999-CAST(? AS DECIMAL(15,3))`,
        [qty, item.supplier_material_id, actor.supplier_id, qty]);
    if (stock.affectedRows !== 1) throw Error('Stock restoration failed; transaction rolled back.');
    const [audit] = await c.execute(`INSERT INTO purchase_order_declines (purchase_order_id,declined_by,reason,declined_at,restored_quantity)
        VALUES (?,?,?,UTC_TIMESTAMP(6),?)`, [poId, actor.user_id, reason, qty]);
    if (audit.affectedRows !== 1) throw Error('Decline audit failed; transaction rolled back.');
    const [result] = await c.execute(`UPDATE purchase_orders SET status_id=? WHERE purchase_order_id=? AND supplier_id=? AND status_id=?`,
        [target[0].status_id, poId, actor.supplier_id, orders[0].status_id]);
    if (result.affectedRows !== 1) throw Error('Concurrent status change; transaction rolled back.');
    await require('./notifications').purchaseOrder(c, 'po_declined', poId);
    return 'declined';
}
module.exports = declineOrder;
