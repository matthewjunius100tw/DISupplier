/* ==========================================
   B4.4 — PURCHASE ORDER ISSUANCE
   OPTION A — INVENTORY RESERVATION
========================================== */

const poNav = require('./po-workspace-navigation');
const { requireProjectQueryAccess } = require('../utils/project-access');
const { lockPurchaseOrderAccess } = require('../utils/po-access');

function businessError(message) {
    const error = new Error(message);
    error.isBusinessError = true;
    return error;
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function readText(value) {
    return typeof value === 'string' ? value.trim() : null;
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

// Exact DECIMAL comparison without floating-point rounding.
function normalizeDecimal(value, scale) {
    if (value === null || value === undefined) {
        return null;
    }

    const text = String(value).trim();

    const pattern = new RegExp(
        '^\\d{1,' + (15 - scale) +
        '}(?:\\.\\d{1,' + scale + '})?$'
    );

    if (!pattern.test(text)) {
        return null;
    }

    const [integer, fraction = ''] = text.split('.');

    return integer.replace(/^0+(?=\d)/, '') +
        '.' + fraction.padEnd(scale, '0');
}

function decimalsMatch(first, second, scale) {
    const a = normalizeDecimal(first, scale);
    const b = normalizeDecimal(second, scale);

    return a !== null && b !== null && a === b;
}


/* ==========================================
   NOTIFICATION HELPERS
========================================== */

function prepareNotification(message, type = 'success', success = false) {
    const classes = {
        success: ['alert-success', 'bi-check-circle'],
        warning: ['alert-warning', 'bi-exclamation-triangle'],
        danger: ['alert-danger', 'bi-exclamation-circle']
    };

    return {
        message,
        type,
        alertClass: classes[type][0],
        iconClass: classes[type][1],
        success
    };
}

function renderNotification(message) {
    return `
        <div class="alert alert-success d-flex align-items-center py-2 mb-3"
            role="status"
            hx-on:load="setTimeout(() => this.remove(), 5000);">

            <i class="bi bi-check-circle me-2"></i>

            <span class="flex-grow-1">
                ${escapeHtml(message)}
            </span>

            <button type="button"
                class="btn-close ms-3 flex-shrink-0"
                data-bs-dismiss="alert"
                aria-label="Close">
            </button>
        </div>
    `;
}


/* ==========================================
   LOCK DRAFT PURCHASE ORDER
========================================== */

async function lockDraftOrder(connection, projectId, poId) {
    const [orders] = await connection.execute(`
        SELECT
            po.purchase_order_id,
            po.project_id,
            po.po_number,
            po.supplier_id,
            po.status_id,
            po.notes,

            DATE_FORMAT(
                po.order_date, '%Y-%m-%d'
            ) AS order_date,

            DATE_FORMAT(
                po.expected_delivery_date, '%Y-%m-%d'
            ) AS expected_delivery_date,

            st.status_name,
            st.status_type

        FROM purchase_orders po

        JOIN statuses st
            ON po.status_id = st.status_id

        WHERE po.purchase_order_id = ?
          AND po.project_id = ?

        FOR UPDATE
    `, [poId, projectId]);

    if (orders.length !== 1) {
        throw businessError(
            'Purchase Order not found in this project.'
        );
    }

    const order = orders[0];

    // Issued and other non-Draft POs cannot be issued again.
    if (
        order.status_type !== 'Purchase Order' ||
        order.status_name !== 'Draft'
    ) {
        throw businessError(
            'Only Draft Purchase Orders can be issued. ' +
            'This Purchase Order may already have been issued.'
        );
    }

    if (!order.supplier_id) {
        throw businessError(
            'Please select a supplier before issuing the Purchase Order.'
        );
    }

    return order;
}


/* ==========================================
   LOCK AND VALIDATE PO ITEM
========================================== */

async function lockOrderItem(connection, projectId, poId) {
    const [items] = await connection.execute(`
        SELECT
            poi.po_item_id,
            poi.purchase_order_id,
            poi.requirement_id,
            poi.supplier_material_id,
            poi.ordered_quantity,
            poi.agreed_unit_price,

            pmr.material_id,
            pmr.required_quantity,

            DATE_FORMAT(
                pmr.required_date, '%Y-%m-%d'
            ) AS required_date,

            (pa.project_id = ?) AS requirement_in_project,

            (
                poi.ordered_quantity = pmr.required_quantity
                AND poi.ordered_quantity > 0
            ) AS valid_quantity

        FROM purchase_order_items poi

        LEFT JOIN project_materials_requirements pmr
            ON poi.requirement_id = pmr.requirement_id

        LEFT JOIN project_activities pa
            ON pmr.activity_id = pa.activity_id

        WHERE poi.purchase_order_id = ?

        FOR UPDATE
    `, [projectId, poId]);

    if (items.length !== 1) {
        throw businessError(
            'This Purchase Order must contain exactly one material requirement.'
        );
    }

    const item = items[0];

    if (
        !item.requirement_id ||
        !item.material_id ||
        Number(item.requirement_in_project) !== 1
    ) {
        throw businessError(
            'The material requirement does not belong to this project.'
        );
    }

    if (Number(item.valid_quantity) !== 1) {
        throw businessError(
            'The ordered quantity does not match the material requirement.'
        );
    }

    if (!item.supplier_material_id) {
        throw businessError(
            'The supplier assignment is incomplete.'
        );
    }

    if (normalizeDecimal(item.agreed_unit_price, 2) === null) {
        throw businessError(
            'The Purchase Order has no valid agreed unit price.'
        );
    }

    return item;
}


/* ==========================================
   LOCK AND VALIDATE SUPPLIER INVENTORY
========================================== */

async function lockSupplierListing(connection, order, item) {
    const [listings] = await connection.execute(`
        SELECT
            sm.supplier_material_id,
            sm.supplier_id,
            sm.material_id,
            sm.unit_price,
            sm.available_quantity,
            sm.is_available,

            s.is_active AS supplier_is_active,
            m.is_active AS material_is_active,

            CASE
                WHEN sm.available_quantity >=
                    CAST(? AS DECIMAL(15,3))
                THEN 1 ELSE 0
            END AS sufficient_stock

        FROM supplier_materials sm

        JOIN suppliers s
            ON sm.supplier_id = s.supplier_id

        JOIN materials m
            ON sm.material_id = m.material_id

        WHERE sm.supplier_material_id = ?
          AND sm.supplier_id = ?
          AND sm.material_id = ?

        FOR UPDATE
    `, [
        String(item.ordered_quantity),
        item.supplier_material_id,
        order.supplier_id,
        item.material_id
    ]);

    if (listings.length !== 1) {
        throw businessError(
            'The selected supplier does not match the required material.'
        );
    }

    const listing = listings[0];

    if (Number(listing.supplier_is_active) !== 1) {
        throw businessError(
            'The selected supplier is no longer active.'
        );
    }

    if (Number(listing.material_is_active) !== 1) {
        throw businessError(
            'The required material is no longer active.'
        );
    }

    if (Number(listing.is_available) !== 1) {
        throw businessError(
            'The selected supplier listing is unavailable.'
        );
    }

    if (
        listing.available_quantity === null ||
        Number(listing.sufficient_stock) !== 1
    ) {
        throw businessError(
            'The selected supplier no longer has sufficient stock. ' +
            'Please select another eligible supplier.'
        );
    }

    if (normalizeDecimal(listing.unit_price, 2) === null) {
        throw businessError(
            'The supplier does not have a valid listed price.'
        );
    }

    // Price comparison occurs BEFORE formal issuance only.
    //
    // Never automatically overwrite the agreed price.
    // Procurement must reselect the supplier while Draft.
    if (!decimalsMatch(
        item.agreed_unit_price,
        listing.unit_price,
        2
    )) {
        throw businessError(
            'The Marketplace price has changed while this PO is Draft. ' +
            'Please use Change Supplier to review and select the supplier again.'
        );
    }

    return listing;
}


/* ==========================================
   VALIDATE SAVED DRAFT INFORMATION
========================================== */

function validateSavedDraft(body, order, item) {
    if (!isValidDate(order.expected_delivery_date)) {
        throw businessError(
            'Please provide and save an Expected Delivery Date before issuance.'
        );
    }

    if (
        !isValidDate(order.order_date) ||
        order.expected_delivery_date < order.order_date
    ) {
        throw businessError(
            'Expected Delivery Date cannot be earlier than the Recorded Order Date.'
        );
    }

    if (!isValidDate(item.required_date)) {
        throw businessError(
            'The material requirement has an invalid Required Date.'
        );
    }

    // Prevent issuing unsaved Draft changes.
    const submittedDate = readText(body.expected_delivery_date);
    const submittedNotes = readText(body.notes);
    const savedNotes = String(order.notes || '').trim();

    if (
        submittedDate !== order.expected_delivery_date ||
        submittedNotes !== savedNotes
    ) {
        throw businessError(
            'There are unsaved Draft changes. ' +
            'Please click Save Draft before issuing.'
        );
    }

    // Reject stale browser views.
    if (
        body.reviewed_supplier_material_id !== item.supplier_material_id ||

        !decimalsMatch(
            body.reviewed_unit_price,
            item.agreed_unit_price,
            2
        ) ||

        !decimalsMatch(
            body.reviewed_quantity,
            item.ordered_quantity,
            3
        ) ||

        body.reviewed_required_date !== item.required_date
    ) {
        throw businessError(
            'Purchase Order information has changed. ' +
            'Please review the updated information before issuing.'
        );
    }

    const lateDelivery =
        order.expected_delivery_date > item.required_date;

    if (
        lateDelivery &&
        body.late_delivery_acknowledged !== '1'
    ) {
        throw businessError(
            'Please acknowledge that the Expected Delivery Date ' +
            'is later than the Required Date.'
        );
    }

    return lateDelivery;
}


/* ==========================================
   RESERVE INVENTORY AND ISSUE PO
========================================== */

async function issuePurchaseOrder(connection, order, item, listing) {
    // Retrieve Issued status dynamically.
    const [statuses] = await connection.execute(`
        SELECT status_id
        FROM statuses
        WHERE status_type = 'Purchase Order'
          AND status_name = 'Issued'
    `);

    if (statuses.length !== 1) {
        throw new Error(
            'Purchase Order Issued status is missing or duplicated.'
        );
    }

    // Option A: deduct available stock.
    //
    // Outstanding Issued and Confirmed PO items
    // represent the reserved inventory.
    const [inventoryResult] = await connection.execute(`
        UPDATE supplier_materials

        SET available_quantity =
            available_quantity - CAST(? AS DECIMAL(15,3))

        WHERE supplier_material_id = ?
          AND is_available = 1
          AND available_quantity >= CAST(? AS DECIMAL(15,3))
    `, [
        String(item.ordered_quantity),
        listing.supplier_material_id,
        String(item.ordered_quantity)
    ]);

    if (inventoryResult.affectedRows !== 1) {
        throw businessError(
            'Inventory reservation failed. Please review available stock.'
        );
    }

    // Change status ONLY.
    //
    // Never update agreed_unit_price, ordered_quantity,
    // supplier_id or any other commercial terms here.
    const [orderResult] = await connection.execute(`
        UPDATE purchase_orders

        SET status_id = ?

        WHERE purchase_order_id = ?
          AND project_id = ?
          AND status_id = ?
    `, [
        statuses[0].status_id,
        order.purchase_order_id,
        order.project_id,
        order.status_id
    ]);

    if (orderResult.affectedRows !== 1) {
        throw businessError(
            'The Purchase Order status has changed.'
        );
    }

    await require('./notifications').purchaseOrder(connection, 'po_issued', order.purchase_order_id);

    // Existing MySQL trigger automatically records
    // the Issued status in purchase_order_status_history.
}


/* ==========================================
   REGISTER ISSUANCE ROUTE
========================================== */

module.exports = function registerPurchaseOrderIssuance({
    router,
    draftPool,
    findPurchaseOrders,
    renderPurchaseOrderDetails
}) {

    router.post('/:id/issue', requireProjectQueryAccess, async (req, res) => {
        const projectId = readText(req.query.project_id) || '';
        const poId = readText(req.params.id) || '';
        const body = req.body || {};

        let connection;
        let transactionStarted = false;
        let commitAttempted = false;
        let committed = false;

        let poNumber = '';
        let lateDelivery = false;
        let message = '';
        let messageType = 'success';

        if (
            !poNav.isUUID(projectId) ||
            !poNav.isUUID(poId)
        ) {
            return res.status(400).send(
                '<div class="alert alert-danger">' +
                'Invalid Project or Purchase Order ID.' +
                '</div>'
            );
        }

        try {
            // Start a single atomic transaction.
            connection = await draftPool.getConnection();

            await connection.beginTransaction();
            transactionStarted = true;

            await lockPurchaseOrderAccess(
                connection, req.user, projectId, poId
            );

            // Lock records before validation and deduction.
            const order = await lockDraftOrder(
                connection, projectId, poId
            );

            poNumber = order.po_number;

            const item = await lockOrderItem(
                connection, projectId, poId
            );

            const listing = await lockSupplierListing(
                connection, order, item
            );

            lateDelivery = validateSavedDraft(
                body, order, item
            );

            await issuePurchaseOrder(
                connection, order, item, listing
            );

            // Inventory, status and history commit together.
            commitAttempted = true;

            await connection.commit();

            transactionStarted = false;
            committed = true;

            message =
                'Purchase Order ' + poNumber +
                ' issued successfully. Supplier inventory has been reserved.';

            if (lateDelivery) {
                message +=
                    ' Expected delivery is later than the Required Date.';
            }

        } catch (error) {
            if (transactionStarted && connection) {
                try {
                    await connection.rollback();
                } catch (rollbackError) {
                    console.error(
                        'PO issuance rollback failed:',
                        rollbackError
                    );

                    connection.destroy();
                    connection = null;
                }
            }

            if (error.poAccessDenied) {
                return res.status(404).send('Purchase Order not found.');
            }

            messageType = 'danger';
            message =
                'Unable to issue the Purchase Order. Check the server terminal.';

            if (error.isBusinessError) {
                message = error.message;
                messageType = 'warning';
            } else {
                console.error('PO issuance failed:', error);

                if (
                    error.code === 'ER_LOCK_DEADLOCK' ||
                    error.code === 'ER_LOCK_WAIT_TIMEOUT'
                ) {
                    message =
                        'Another procurement operation is in progress. ' +
                        'Please review the Purchase Order and try again.';

                    messageType = 'warning';
                }

                if (error.code === 'ER_CHECK_CONSTRAINT_VIOLATED') {
                    message =
                        'The operation violates a database constraint.';

                    messageType = 'warning';
                }
            }

            if (commitAttempted && !committed) {
                message =
                    'The transaction outcome could not be confirmed. ' +
                    'Refresh and verify the current PO status before retrying.';

                messageType = 'warning';
            }

        } finally {
            if (connection) {
                connection.release();
            }
        }

        // Failed issuance: keep the expanded PO details open.
        if (!committed) {
            res.locals.draftReviewNotification =
                prepareNotification(message, messageType, false);

            const submittedDate = readText(body.expected_delivery_date);
            const submittedNotes = readText(body.notes);

            res.locals.draftReviewInput = {
                expectedDeliveryDate:
                    submittedDate === '' || isValidDate(submittedDate)
                        ? submittedDate
                        : null,

                notes:
                    submittedNotes !== null &&
                        Buffer.byteLength(submittedNotes, 'utf8') <= 65535
                        ? submittedNotes
                        : null
            };

            return renderPurchaseOrderDetails(req, res);
        }

        // Successful issuance: refresh the full PO section.
        res.set(
            'HX-Trigger-After-Swap',
            JSON.stringify({
                'requirement-changed': true
            })
        );

        res.set('HX-Retarget', '#project-po-content');
        res.set('HX-Reswap', 'innerHTML');

        res.set(
            'HX-Replace-Url',
            poNav.workspaceUrl(projectId, '', null, poNumber)
        );

        try {
            const data = await findPurchaseOrders({
                project_id: projectId,
                q: poNumber
            });

            const html = await new Promise((resolve, reject) => {
                res.render(
                    'project-purchase-orders/index',
                    {
                        layout: false,
                        ...data
                    },
                    (error, renderedHtml) => {
                        if (error) return reject(error);
                        resolve(renderedHtml);
                    }
                );
            });

            return res.send(
                renderNotification(message) + html
            );

        } catch (error) {
            // The transaction has already committed.
            console.error(
                'PO refresh failed after issuance:',
                error
            );

            const backUrl = escapeHtml(
                poNav.listUrl(projectId, poNumber, true)
            );

            return res.send(`
                <div class="alert alert-warning">
                    ${escapeHtml(message)}
                    However, the interface could not be refreshed.
                </div>

                <button type="button"
                    class="btn btn-outline-primary btn-sm"
                    hx-get="${backUrl}"
                    hx-target="#project-po-content"
                    hx-swap="innerHTML"
                    hx-push-url="false">

                    <i class="bi bi-arrow-repeat me-1"></i>
                    Reload Purchase Orders
                </button>
            `);
        }
    });
};