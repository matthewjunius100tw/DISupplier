/* ==========================================
   B4.3 — PURCHASE ORDER SUPPLIER ASSIGNMENT

   B4.4 REVISION:
   Allow supplier reselection at the current
   Marketplace price while Draft.

   Issued and Confirmed Purchase Orders
   cannot change supplier or agreed price.
========================================== */

const poNav = require('./po-workspace-navigation');
const { requireProjectAccess } = require('../utils/project-access');
const { lockPurchaseOrderAccess } = require('../utils/po-access');


/* ==========================================
   VALIDATION HELPERS
========================================== */

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function businessError(message) {
    const error = new Error(message);
    error.isBusinessError = true;
    return error;
}

function isValidUUID(value) {
    return poNav.isUUID(
        String(value || '')
    );
}


/* ==========================================
   NOTIFICATION HELPER
========================================== */

function renderNotification(message, type = 'success') {
    const alertClass = {
        success: 'alert-success',
        warning: 'alert-warning',
        danger: 'alert-danger'
    }[type] || 'alert-secondary';

    const iconClass = {
        success: 'bi-check-circle',
        warning: 'bi-exclamation-triangle',
        danger: 'bi-exclamation-circle'
    }[type] || 'bi-info-circle';

    return `
        <div
            class="alert ${alertClass} d-flex align-items-center py-2"
            role="status"
            hx-on:load="setTimeout(() => this.remove(), 5000);">

            <i class="bi ${iconClass} me-2"></i>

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
   SUPPLIER SELECTION ERROR PANEL
========================================== */

function renderSelectionError(
    message,
    projectId,
    poId,
    poNumber,
    type = 'warning',
    options = poNav.selectionOptions()
) {

    // Preserve supplier comparison navigation.
    const selectionUrl = escapeHtml(
        poNav.selectionUrl(
            projectId,
            poId,
            options
        )
    );

    // Return to Purchase Orders and reset navigation.
    const backUrl = escapeHtml(
        poNav.listUrl(
            projectId,
            poNumber,
            true
        )
    );

    const alertClass = type === 'danger'
        ? 'alert-danger'
        : 'alert-warning';

    return `
        <div class="py-3">

            <div class="alert ${alertClass}" role="alert">

                <i class="bi bi-exclamation-triangle me-2"></i>

                ${escapeHtml(message)}

            </div>

            <div class="d-flex flex-wrap gap-2">

                <button type="button"
                    class="btn btn-primary btn-sm"
                    hx-get="${selectionUrl}"
                    hx-target="#project-po-content"
                    hx-swap="innerHTML"
                    hx-push-url="false">

                    <i class="bi bi-arrow-repeat me-1"></i>

                    Return to Supplier Selection

                </button>

                <button type="button"
                    class="btn btn-outline-secondary btn-sm"
                    hx-get="${backUrl}"
                    hx-target="#project-po-content"
                    hx-swap="innerHTML"
                    hx-push-url="false">

                    <i class="bi bi-arrow-left me-1"></i>

                    Back to Purchase Orders

                </button>

            </div>

        </div>
    `;
}


/* ==========================================
   REGISTER SUPPLIER ASSIGNMENT ROUTE
========================================== */

module.exports = function registerSupplierAssignment({
    router,
    draftPool,
    findPurchaseOrders
}) {

    /* ==========================================
       POST — SELECT OR RESELECT SUPPLIER

       /project-purchase-orders/:projectId/:poId/supplier
    ========================================== */

    router.post(
        '/:projectId/:poId/supplier',
        requireProjectAccess,

        async (req, res) => {

            const projectId = String(
                req.params.projectId || ''
            ).trim();

            const poId = String(
                req.params.poId || ''
            ).trim();

            const supplierMaterialId = String(
                req.body?.supplier_material_id || ''
            ).trim();

            const displayedUnitPrice = String(
                req.body?.listed_unit_price ?? ''
            ).trim();

            // Preserve supplier comparison options.
            const options = poNav.selectionOptions(
                req.body || {}
            );

            let connection;

            let transactionStarted = false;
            let commitAttempted = false;
            let committed = false;

            let poNumber = '';
            let selectedSupplierName = '';

            let alreadySelected = false;
            let sameSupplier = false;
            let priceUpdated = false;


            try {

                /* ==========================================
                   STEP 1 — VALIDATE REQUEST
                ========================================== */

                if (
                    !isValidUUID(projectId) ||
                    !isValidUUID(poId) ||
                    !isValidUUID(supplierMaterialId)
                ) {
                    throw businessError(
                        'Invalid Purchase Order or supplier information.'
                    );
                }

                // DECIMAL(15,2):
                // 13 integer digits and 2 decimal digits.
                //
                // The submitted price identifies the
                // Marketplace price reviewed by Procurement.
                //
                // The actual saved price comes from MySQL.
                if (
                    !/^\d{1,13}(?:\.\d{1,2})?$/
                        .test(displayedUnitPrice)
                ) {
                    throw businessError(
                        'Invalid listed unit price. ' +
                        'Refresh the supplier comparison.'
                    );
                }


                /* ==========================================
                   STEP 2 — BEGIN TRANSACTION
                ========================================== */

                connection =
                    await draftPool.getConnection();

                await connection.beginTransaction();

                transactionStarted = true;

                await lockPurchaseOrderAccess(
                    connection, req.user, projectId, poId
                );


                /* ==========================================
                   STEP 3 — LOCK PURCHASE ORDER
                ========================================== */

                const [orders] =
                    await connection.execute(`
                        SELECT
                            po.purchase_order_id,
                            po.project_id,
                            po.po_number,
                            po.supplier_id,
                            po.status_id,

                            st.status_name,
                            st.status_type

                        FROM purchase_orders po

                        INNER JOIN statuses st
                            ON po.status_id = st.status_id

                        WHERE po.purchase_order_id = ?
                          AND po.project_id = ?

                        FOR UPDATE
                    `, [
                        poId,
                        projectId
                    ]);

                if (orders.length !== 1) {
                    throw businessError(
                        'Purchase Order not found in this project.'
                    );
                }

                const order = orders[0];

                poNumber = order.po_number;


                /* ==========================================
                   COMMERCIAL TERMS PROTECTION
                ========================================== */

                // Supplier and agreed unit price can
                // only be changed while the PO is Draft.
                //
                // Issued, Confirmed, Completed and
                // Cancelled POs are protected.
                if (
                    order.status_type !== 'Purchase Order' ||
                    order.status_name !== 'Draft'
                ) {
                    throw businessError(
                        'The supplier and agreed price cannot be changed ' +
                        'because this Purchase Order is no longer Draft.'
                    );
                }


                /* ==========================================
                   STEP 4 — LOCK PURCHASE ORDER ITEM
                ========================================== */

                const [items] =
                    await connection.execute(`
                        SELECT
                            poi.po_item_id,
                            poi.purchase_order_id,
                            poi.requirement_id,
                            poi.supplier_material_id,
                            poi.ordered_quantity,
                            poi.agreed_unit_price,

                            pmr.material_id,
                            pmr.required_quantity,

                            (
                                pa.project_id = ?
                            ) AS requirement_in_project,

                            (
                                poi.ordered_quantity =
                                pmr.required_quantity

                                AND poi.ordered_quantity > 0

                            ) AS valid_quantity

                        FROM purchase_order_items poi

                        LEFT JOIN project_materials_requirements pmr
                            ON poi.requirement_id =
                               pmr.requirement_id

                        LEFT JOIN project_activities pa
                            ON pmr.activity_id =
                               pa.activity_id

                        WHERE poi.purchase_order_id = ?

                        FOR UPDATE
                    `, [
                        projectId,
                        poId
                    ]);

                // One requirement per PO.
                if (items.length !== 1) {
                    throw businessError(
                        'This Purchase Order must contain exactly ' +
                        'one material requirement.'
                    );
                }

                const item = items[0];

                // Validate material requirement ownership.
                if (
                    !item.requirement_id ||
                    !item.material_id ||
                    Number(item.requirement_in_project) !== 1
                ) {
                    throw businessError(
                        'The material requirement does not belong to this project.'
                    );
                }

                // Validate ordered quantity.
                if (Number(item.valid_quantity) !== 1) {
                    throw businessError(
                        'The ordered quantity does not match ' +
                        'the original material requirement.'
                    );
                }


                /* ==========================================
                   STEP 5 — LOCK SUPPLIER LISTING
                ========================================== */

                const [listings] =
                    await connection.execute(`
                        SELECT
                            sm.supplier_material_id,
                            sm.supplier_id,
                            sm.material_id,
                            sm.unit_price,
                            sm.available_quantity,
                            sm.is_available,

                            s.supplier_name,

                            s.is_active
                                AS supplier_is_active,

                            m.is_active
                                AS material_is_active,

                            CASE
                                WHEN sm.available_quantity >=
                                    CAST(? AS DECIMAL(15,3))

                                THEN 1
                                ELSE 0

                            END AS sufficient_stock,

                            CASE
                                WHEN sm.unit_price =
                                    CAST(? AS DECIMAL(15,2))

                                THEN 1
                                ELSE 0

                            END AS displayed_price_matches,

                            CASE
                                WHEN sm.unit_price =
                                    CAST(? AS DECIMAL(15,2))

                                THEN 1
                                ELSE 0

                            END AS agreed_price_matches

                        FROM supplier_materials sm

                        INNER JOIN suppliers s
                            ON sm.supplier_id =
                               s.supplier_id

                        INNER JOIN materials m
                            ON sm.material_id =
                               m.material_id

                        WHERE sm.supplier_material_id = ?
                          AND sm.material_id = ?

                        FOR UPDATE
                    `, [
                        String(item.ordered_quantity),

                        displayedUnitPrice,

                        item.agreed_unit_price === null
                            ? null
                            : String(item.agreed_unit_price),

                        supplierMaterialId,

                        item.material_id
                    ]);

                if (listings.length !== 1) {
                    throw businessError(
                        'The selected supplier does not offer the required material.'
                    );
                }

                const listing = listings[0];

                selectedSupplierName =
                    listing.supplier_name;


                /* ==========================================
                   STEP 6 — VALIDATE SUPPLIER ELIGIBILITY
                ========================================== */

                // Supplier must be active.
                if (
                    Number(listing.supplier_is_active) !== 1
                ) {
                    throw businessError(
                        'The selected supplier is no longer active.'
                    );
                }

                // Material must be active.
                if (
                    Number(listing.material_is_active) !== 1
                ) {
                    throw businessError(
                        'The required material is no longer active.'
                    );
                }

                // Listing must be available.
                if (Number(listing.is_available) !== 1) {
                    throw businessError(
                        'The selected supplier listing is unavailable.'
                    );
                }

                // Full ordered quantity must be available.
                if (
                    listing.available_quantity === null ||
                    Number(listing.sufficient_stock) !== 1
                ) {
                    throw businessError(
                        'The selected supplier does not have sufficient stock.'
                    );
                }

                // Validate Marketplace price.
                if (
                    listing.unit_price === null ||
                    !Number.isFinite(Number(listing.unit_price)) ||
                    Number(listing.unit_price) < 0
                ) {
                    throw businessError(
                        'The selected supplier does not have a valid listed price.'
                    );
                }

                // Reject outdated Marketplace views.
                //
                // Procurement must explicitly select the
                // currently displayed supplier price.
                if (
                    Number(listing.displayed_price_matches) !== 1
                ) {
                    throw businessError(
                        'The supplier price has changed. ' +
                        'Please review the latest Marketplace price ' +
                        'before selecting this supplier.'
                    );
                }


                /* ==========================================
                   STEP 7 — IDENTIFY SELECTION TYPE
                ========================================== */

                // Check whether the same supplier and
                // supplier-material listing are assigned.
                sameSupplier =

                    order.supplier_id ===
                    listing.supplier_id

                    &&

                    item.supplier_material_id ===
                    listing.supplier_material_id;


                // Identify whether the existing agreed
                // price still matches the current price.
                const samePrice =
                    item.agreed_unit_price !== null &&

                    Number(
                        listing.agreed_price_matches
                    ) === 1;


                // No changes are required when both
                // supplier and price are unchanged.
                alreadySelected =
                    sameSupplier && samePrice;


                // Same supplier, but a different price.
                //
                // This is allowed only because the PO
                // has already been validated as Draft.
                priceUpdated =
                    sameSupplier && !samePrice;


                /* ==========================================
                   STEP 8 — SAVE SUPPLIER ASSIGNMENT
                ========================================== */

                if (!alreadySelected) {

                    // Update supplier when selecting a
                    // different supplier or listing.
                    if (!sameSupplier) {

                        await connection.execute(`
                            UPDATE purchase_orders

                            SET supplier_id = ?

                            WHERE purchase_order_id = ?
                              AND project_id = ?
                              AND status_id = ?
                        `, [
                            listing.supplier_id,
                            poId,
                            projectId,
                            order.status_id
                        ]);

                    }


                    /* ==========================================
                       SAVE AGREED UNIT PRICE

                       Only Draft Purchase Orders can
                       reach this operation.

                       Never update a price automatically
                       from Marketplace changes.

                       Procurement must explicitly select
                       or reselect the supplier.
                    ========================================== */

                    const [updateResult] =
                        await connection.execute(`
                            UPDATE purchase_order_items

                            SET
                                supplier_material_id = ?,
                                agreed_unit_price = ?

                            WHERE po_item_id = ?
                              AND purchase_order_id = ?
                        `, [
                            listing.supplier_material_id,
                            listing.unit_price,
                            item.po_item_id,
                            poId
                        ]);

                    if (updateResult.affectedRows !== 1) {
                        throw new Error(
                            'Unable to update the Purchase Order item.'
                        );
                    }


                    // Important:
                    //
                    // No inventory deduction.
                    // No Purchase Order status change.
                    // No additional status history.
                    // No Purchase Order renumbering.
                    //
                    // The PO remains Draft.

                }


                /* ==========================================
                   STEP 9 — COMMIT TRANSACTION
                ========================================== */

                commitAttempted = true;

                await connection.commit();

                transactionStarted = false;

                committed = true;


            } catch (error) {

                /* ==========================================
                   ROLLBACK INCOMPLETE TRANSACTION
                ========================================== */

                if (
                    transactionStarted &&
                    connection
                ) {
                    try {
                        await connection.rollback();

                    } catch (rollbackError) {

                        console.error(
                            'Supplier assignment rollback failed:',
                            rollbackError
                        );

                        connection.destroy();

                        connection = null;
                    }
                }


                /* ==========================================
                   ERROR NOTIFICATION
                ========================================== */

                if (error.poAccessDenied) {
                    return res.status(404).send('Purchase Order not found.');
                }

                let message =
                    'Unable to assign the supplier. ' +
                    'Check the server terminal.';

                let type = 'danger';

                if (error.isBusinessError) {

                    message = error.message;
                    type = 'warning';

                } else {

                    console.error(
                        'Purchase Order supplier assignment failed:',
                        error
                    );

                    if (
                        error.code === 'ER_LOCK_DEADLOCK' ||
                        error.code === 'ER_LOCK_WAIT_TIMEOUT'
                    ) {
                        message =
                            'Another procurement operation is currently in progress. ' +
                            'Please try again.';

                        type = 'warning';
                    }

                }


                // Handle uncertain commit outcomes.
                if (commitAttempted && !committed) {

                    message =
                        'The transaction outcome could not be confirmed. ' +
                        'Please return to Purchase Orders and verify the supplier assignment.';

                    type = 'warning';

                }


                // Keep the previous comparison options.
                return res.send(
                    renderSelectionError(
                        message,
                        projectId,
                        poId,
                        poNumber,
                        type,
                        options
                    )
                );


            } finally {

                /* ==========================================
                   RELEASE DATABASE CONNECTION
                ========================================== */

                if (connection) {
                    connection.release();
                }

            }


            /* ==========================================
               STEP 10 — PREPARE SUCCESS MESSAGE
            ========================================== */

            let message;

            if (alreadySelected) {

                message =
                    selectedSupplierName +
                    ' is already assigned to this Purchase Order.';

            } else if (priceUpdated) {

                message =
                    selectedSupplierName +
                    ' has been reselected at the current Marketplace price. ' +
                    'The Purchase Order remains Draft.';

            } else {

                message =
                    selectedSupplierName +
                    ' has been successfully assigned to ' +
                    poNumber +
                    '. The Purchase Order remains Draft.';

            }


            /* ==========================================
               STEP 11 — RESET WORKSPACE NAVIGATION
            ========================================== */

            // Preserve the affected PO search and
            // remove supplier comparison URL parameters.
            res.set(
                'HX-Replace-Url',

                poNav.workspaceUrl(
                    projectId,
                    '',
                    null,
                    poNumber
                )
            );


            /* ==========================================
               STEP 12 — REFRESH PURCHASE ORDERS
            ========================================== */

            try {

                const data = await findPurchaseOrders({
                    project_id: projectId,
                    q: poNumber
                });

                const html = await new Promise(
                    (resolve, reject) => {

                        res.render(
                            'project-purchase-orders/index',
                            {
                                layout: false,
                                ...data
                            },

                            (renderError, renderedHtml) => {

                                if (renderError) {
                                    return reject(renderError);
                                }

                                return resolve(renderedHtml);

                            }
                        );

                    }
                );

                return res.send(
                    renderNotification(
                        message,
                        'success'
                    ) +
                    html
                );


            } catch (error) {

                /* ==========================================
                   POST-COMMIT REFRESH FAILURE

                   The supplier assignment has already
                   been successfully committed.
                ========================================== */

                console.error(
                    'Purchase Order refresh failed:',
                    error
                );

                return res.send(
                    renderSelectionError(
                        'The supplier assignment was saved successfully, ' +
                        'but the Purchase Orders page could not be refreshed. ' +
                        'Return to Purchase Orders to view the saved information.',

                        projectId,
                        poId,
                        poNumber,
                        'warning',
                        options
                    )
                );

            }

        }
    );

};