'use strict';

// Display exact DECIMAL strings without rounding or unnecessary trailing zeros.
function formatDecimal(value) {
    if (value == null) return '—';
    const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(value));
    if (!match) return '—';
    const integer = match[2].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const fraction = (match[3] || '').replace(/0+$/, '');
    return match[1] + integer + (fraction ? '.' + fraction : '');
}

// Only call with server-authorized order rows and an internal, parameterized scope.
// Fetch a single batch for the current page; never join items into the paginated list.
async function attachOrderItems(db, orders, scopeSQL, scopeParams) {
    if (!orders.length) return;
    const byId = new Map();
    for (const order of orders) {
        order.ordered_items = [];
        order.ordered_total = '—';
        byId.set(order.purchase_order_id, order);
    }
    const ids = [...byId.keys()];
    const placeholders = ids.map(() => '?').join(', ');
    const [items] = await db.execute(`
        SELECT i.purchase_order_id, i.po_item_id,
               m.material_name, m.unit,
               CAST(i.ordered_quantity AS CHAR) AS ordered_quantity,
               CAST(i.agreed_unit_price AS CHAR) AS agreed_unit_price,
               CAST(i.ordered_quantity * i.agreed_unit_price AS CHAR) AS amount,
               CAST(SUM(i.ordered_quantity * i.agreed_unit_price)
                    OVER (PARTITION BY i.purchase_order_id) AS CHAR) AS order_total
        FROM purchase_order_items i
        JOIN purchase_orders po ON po.purchase_order_id = i.purchase_order_id
        JOIN projects p ON p.project_id = po.project_id
        JOIN statuses ps ON ps.status_id = po.status_id
        LEFT JOIN project_materials_requirements r ON r.requirement_id = i.requirement_id
        LEFT JOIN materials m ON m.material_id = r.material_id
        WHERE ps.status_type = 'Purchase Order' AND ps.status_name = 'Completed'
          AND (${scopeSQL}) AND i.purchase_order_id IN (${placeholders})
        ORDER BY i.purchase_order_id, m.material_name, i.po_item_id
    `, [...scopeParams, ...ids]);

    for (const item of items) {
        const order = byId.get(item.purchase_order_id);
        if (!order) continue;
        order.ordered_items.push({
            material_name: item.material_name || 'Material unavailable',
            unit: item.unit || '—',
            ordered_quantity: formatDecimal(item.ordered_quantity),
            agreed_unit_price: formatDecimal(item.agreed_unit_price),
            amount: formatDecimal(item.amount)
        });
        order.ordered_total = formatDecimal(item.order_total);
    }
}

module.exports = { attachOrderItems, formatDecimal };
