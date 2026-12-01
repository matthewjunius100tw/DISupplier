/* ==========================================
   B4.3.3 — PURCHASE ORDER SUPPLIER ASSIGNMENT
   B4.3.3b — NAVIGATION PERSISTENCE
========================================== */

const poNav = require('./po-workspace-navigation');


// Escape dynamic values used in HTML responses
function escapeHtml(value) {

    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

}


// Create a business validation error
function businessError(message) {

    const error = new Error(message);

    error.isBusinessError = true;

    return error;

}


// Validate UUID identifiers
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
            hx-on:load="
                setTimeout(() => this.remove(), 5000);
            ">

            <i class="bi ${iconClass} me-2"></i>

            <span class="flex-grow-1">
                ${escapeHtml(message)}
            </span>

            <button
                type="button"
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

    // Preserve the previous supplier comparison state
    const selectionUrl = escapeHtml(

        poNav.selectionUrl(
            projectId,
            poId,
            options
        )

    );


    // Return to Purchase Orders and clear supplier navigation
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

                <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    hx-get="${selectionUrl}"
                    hx-target="#project-po-content"
                    hx-swap="innerHTML"
                    hx-push-url="false">

                    <i class="bi bi-arrow-repeat me-1"></i>

                    Return to Supplier Selection

                </button>

                <button
                    type="button"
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
       POST — ASSIGN SUPPLIER TO DRAFT PO

       /project-purchase-orders/:projectId/:poId/supplier
    ========================================== */

    router.post(

        '/:projectId/:poId/supplier',

        async (req, res) => {

            /* ==========================================
               RETRIEVE REQUEST INFORMATION
            ========================================== */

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


            // Preserve supplier comparison navigation
            // if the assignment fails.
            const options = poNav.selectionOptions(
                req.body || {}
            );


            let connection;

            let transactionStarted = false;

            let committed = false;

            let poNumber = '';

            let selectedSupplierName = '';

            let alreadySelected = false;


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
                // Maximum 13 integer digits and 2 decimal digits.
                //
                // This price detects Marketplace price changes.
                // The actual saved price comes from MySQL.

                if (

                    !/^\d{1,13}(?:\.\d{1,2})?$/
                        .test(displayedUnitPrice)

                ) {

                    throw businessError(
                        'Invalid listed unit price. Refresh the supplier comparison.'
                    );

                }


                /* ==========================================
                   STEP 2 — BEGIN DATABASE TRANSACTION
                ========================================== */

                connection =
                    await draftPool.getConnection();


                await connection.beginTransaction();


                transactionStarted = true;


                /* ==========================================
                   STEP 3 — RETRIEVE AND LOCK PURCHASE ORDER
                ========================================== */

                const [orders] = await connection.execute(`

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
                        ON po.status_id =
                           st.status_id

                    WHERE po.purchase_order_id = ?
                      AND po.project_id = ?

                    FOR UPDATE

                `, [

                    poId,

                    projectId

                ]);


                // Validate Purchase Order existence
                if (!orders.length) {

                    throw businessError(
                        'Purchase Order not found in this project.'
                    );

                }


                const order = orders[0];


                poNumber =
                    order.po_number;


                // Supplier selection is restricted to Draft POs
                if (

                    order.status_type !== 'Purchase Order' ||

                    order.status_name !== 'Draft'

                ) {

                    throw businessError(
                        'Suppliers can only be selected or changed while the Purchase Order is Draft.'
                    );

                }


                /* ==========================================
                   STEP 4 — RETRIEVE AND LOCK PO ITEM
                ========================================== */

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


                // Current procurement design:
                // One requirement and one material per PO

                if (items.length !== 1) {

                    throw businessError(
                        'This Purchase Order must contain exactly one material requirement.'
                    );

                }


                const item = items[0];


                // Validate material requirement ownership
                if (

                    !item.requirement_id ||

                    !item.material_id ||

                    Number(item.requirement_in_project) !== 1

                ) {

                    throw businessError(
                        'The material requirement does not belong to this project.'
                    );

                }


                // Validate inherited required quantity
                if (Number(item.valid_quantity) !== 1) {

                    throw businessError(
                        'The Purchase Order quantity is invalid or does not match the original requirement.'
                    );

                }


                /* ==========================================
                   STEP 5 — VALIDATE AND LOCK SUPPLIER LISTING
                ========================================== */

                const [listings] = await connection.execute(`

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

                        END AS price_matches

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

                    supplierMaterialId,

                    item.material_id

                ]);


                // Validate supplier-material relationship
                if (!listings.length) {

                    throw businessError(
                        'The selected supplier does not offer the required material.'
                    );

                }


                const listing = listings[0];


                selectedSupplierName =
                    listing.supplier_name;


                /* ==========================================
                   SUPPLIER ELIGIBILITY VALIDATION
                ========================================== */

                // Validate active supplier
                if (

                    Number(listing.supplier_is_active) !== 1

                ) {

                    throw businessError(
                        'The selected supplier is no longer active.'
                    );

                }


                // Validate active material
                if (

                    Number(listing.material_is_active) !== 1

                ) {

                    throw businessError(
                        'The required material is no longer active.'
                    );

                }


                // Validate Marketplace availability
                if (

                    Number(listing.is_available) !== 1

                ) {

                    throw businessError(
                        'The selected supplier listing is currently unavailable.'
                    );

                }


                // Validate available quantity
                if (

                    listing.available_quantity === null ||

                    Number(listing.sufficient_stock) !== 1

                ) {

                    throw businessError(
                        'The selected supplier does not have sufficient stock to fulfill this Purchase Order.'
                    );

                }


                // Validate listed price
                if (

                    listing.unit_price === null ||

                    Number(listing.unit_price) < 0

                ) {

                    throw businessError(
                        'The selected supplier does not have a valid listed price.'
                    );

                }


                // Protect against price changes between
                // comparison and supplier selection.
                if (

                    Number(listing.price_matches) !== 1

                ) {

                    throw businessError(
                        'The supplier price has changed. Please review the updated Marketplace price before selecting this supplier.'
                    );

                }


                /* ==========================================
                   STEP 6 — CHECK EXISTING ASSIGNMENT
                ========================================== */

                alreadySelected =

                    order.supplier_id ===
                    listing.supplier_id

                    &&

                    item.supplier_material_id ===
                    listing.supplier_material_id

                    &&

                    item.agreed_unit_price !== null;


                if (!alreadySelected) {

                    /* ==========================================
                       STEP 7 — UPDATE PURCHASE ORDER SUPPLIER
                    ========================================== */

                    await connection.execute(`

                        UPDATE purchase_orders

                        SET supplier_id = ?

                        WHERE purchase_order_id = ?
                          AND project_id = ?

                    `, [

                        listing.supplier_id,

                        poId,

                        projectId

                    ]);


                    /* ==========================================
                       STEP 8 — UPDATE PURCHASE ORDER ITEM
                    ========================================== */

                    // Save the actual Marketplace price
                    // retrieved from the locked database row.
                    //
                    // Do not deduct available stock.
                    // Do not change Purchase Order status.
                    // Do not create additional status history.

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

                }


                /* ==========================================
                   STEP 9 — COMMIT DATABASE TRANSACTION
                ========================================== */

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
                   PREPARE ERROR MESSAGE
                ========================================== */

                let message =

                    'Unable to assign the supplier. Check the server terminal.';


                let type = 'danger';


                if (error.isBusinessError) {

                    message =
                        error.message;


                    type =
                        'warning';


                } else {

                    console.error(

                        'Purchase Order supplier assignment failed:',

                        error

                    );


                    // Concurrent database transaction
                    if (

                        error.code === 'ER_LOCK_DEADLOCK' ||

                        error.code === 'ER_LOCK_WAIT_TIMEOUT'

                    ) {

                        message =

                            'Another procurement operation is currently in progress. Please try again.';


                        type = 'warning';

                    }

                }


                /* ==========================================
                   DISPLAY SUPPLIER SELECTION ERROR
                ========================================== */

                // Preserve the previous filter,
                // sorting, page size and page number.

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
               STEP 10 — REFRESH PURCHASE ORDERS
            ========================================== */

            // The transaction has already been committed.
            //
            // A rendering failure must not be reported
            // as a failed database assignment.

            try {

                // Retrieve the updated PO list
                const data = await findPurchaseOrders({

                    project_id: projectId,

                    q: poNumber

                });


                /* ==========================================
                   PREPARE SUCCESS NOTIFICATION
                ========================================== */

                const message = alreadySelected

                    ? selectedSupplierName +

                    ' is already assigned to this Purchase Order.'

                    : selectedSupplierName +

                    ' has been successfully assigned to ' +

                    poNumber +

                    '. The Purchase Order remains Draft.';


                /* ==========================================
                   STEP 11 — RENDER UPDATED PO LIST
                ========================================== */

                return res.render(

                    'project-purchase-orders/index',

                    {

                        layout: false,

                        ...data

                    },

                    (renderError, html) => {

                        if (renderError) {

                            console.error(

                                'Purchase Order refresh failed:',

                                renderError

                            );


                            // The supplier has already been saved.
                            // Clear the comparison navigation state.

                            res.set(

                                'HX-Replace-Url',

                                poNav.workspaceUrl(

                                    projectId,

                                    '',

                                    null,

                                    poNumber

                                )

                            );


                            return res.send(

                                renderSelectionError(

                                    'The supplier was saved successfully, but the Purchase Orders page could not be refreshed. Return to Purchase Orders to view the saved assignment.',

                                    projectId,

                                    poId,

                                    poNumber

                                )

                            );

                        }


                        /* ==========================================
                           STEP 12 — RESET WORKSPACE NAVIGATION
                        ========================================== */

                        // Return to the normal Purchase Orders tab.
                        //
                        // Remove supplier_po, supplier_status,
                        // supplier_sort, supplier_page_size
                        // and supplier_page from the browser URL.
                        //
                        // Preserve the affected PO search.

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
                           STEP 13 — DISPLAY UPDATED PO INTERFACE
                        ========================================== */

                        // Display the existing Purchase Orders
                        // interface and success notification.

                        return res.send(

                            renderNotification(

                                message,

                                'success'

                            )

                            +

                            html

                        );

                    }

                );


            } catch (error) {


                /* ==========================================
                   HANDLE POST-COMMIT REFRESH ERROR
                ========================================== */

                console.error(

                    'Purchase Order refresh failed:',

                    error

                );


                // The database assignment has already
                // succeeded. Return to the PO workspace.

                if (committed) {

                    res.set(

                        'HX-Replace-Url',

                        poNav.workspaceUrl(

                            projectId,

                            '',

                            null,

                            poNumber

                        )

                    );

                }


                const message = committed

                    ? 'The supplier was saved successfully, but the Purchase Orders page could not be refreshed.'

                    : 'Unable to refresh Purchase Orders.';


                return res.send(

                    renderSelectionError(

                        message,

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