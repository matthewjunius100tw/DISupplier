/* ==========================================
   B4.3.4 — PURCHASE ORDER DRAFT REVIEW
========================================== */

const poNav = require('./po-workspace-navigation');
const { requireProjectQueryAccess } = require('../utils/project-access');
const { lockPurchaseOrderAccess } = require('../utils/po-access');

const MAX_NOTES_BYTES = 65535;


/* ==========================================
   BUSINESS VALIDATION ERROR
========================================== */

function businessError(message) {
    const error = new Error(message);

    error.isBusinessError = true;

    return error;
}


/* ==========================================
   DATE VALIDATION
========================================== */

// Validate calendar dates without converting them
// into the server's local timezone.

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


/* ==========================================
   READ DRAFT REVIEW FORM
========================================== */

function readDraftReviewForm(body = {}) {

    const expectedDeliveryDate =
        typeof body.expected_delivery_date === 'string'

            ? body.expected_delivery_date.trim()

            : null;

    const notes =
        typeof body.notes === 'string'

            ? body.notes.trim()

            : null;

    return {
        expectedDeliveryDate,
        notes
    };

}


/* ==========================================
   VALIDATE DRAFT REVIEW FORM
========================================== */

function validateDraftReviewForm(form) {

    // Ensure both form fields were submitted.
    if (
        form.expectedDeliveryDate === null ||
        form.notes === null
    ) {
        throw businessError(
            'Invalid Draft Purchase Order information.'
        );
    }

    // Delivery date is optional while the PO is Draft.
    // If provided, it must be a valid calendar date.
    if (
        form.expectedDeliveryDate !== '' &&
        !isValidDate(form.expectedDeliveryDate)
    ) {
        throw businessError(
            'Please enter a valid Expected Delivery Date.'
        );
    }

    // Prevent exceeding the MySQL TEXT column limit.
    if (
        Buffer.byteLength(form.notes, 'utf8') >
        MAX_NOTES_BYTES
    ) {
        throw businessError(
            'Procurement Notes are too long.'
        );
    }

}


/* ==========================================
   REGISTER DRAFT REVIEW ROUTE
========================================== */

module.exports = function registerDraftReview({

    router,
    draftPool,
    renderPurchaseOrderDetails

}) {

    /* ==========================================
       POST — SAVE DRAFT PURCHASE ORDER

       /project-purchase-orders/:id/draft-review
       ?project_id=PROJECT_ID
    ========================================== */

    router.post(
        '/:id/draft-review',
        requireProjectQueryAccess,
        async (req, res) => {

            /* ==========================================
               RETRIEVE REQUEST INFORMATION
            ========================================== */

            const projectId =
                typeof req.query.project_id === 'string'

                    ? req.query.project_id.trim()

                    : '';

            const poId = String(
                req.params.id || ''
            ).trim();

            const form = readDraftReviewForm(
                req.body || {}
            );

            let connection;

            let transactionStarted = false;

            let committed = false;

            let lateDelivery = false;

            let message = '';

            let messageType = 'success';


            /* ==========================================
               VALIDATE REQUEST IDENTIFIERS
            ========================================== */

            if (
                !poNav.isUUID(projectId) ||
                !poNav.isUUID(poId)
            ) {
                return res.status(400).send(`
                    <div class="alert alert-danger">
                        Invalid Project or Purchase Order ID.
                    </div>
                `);
            }


            try {

                /* ==========================================
                   STEP 1 — VALIDATE FORM INPUT
                ========================================== */

                validateDraftReviewForm(form);


                /* ==========================================
                   STEP 2 — BEGIN DATABASE TRANSACTION
                ========================================== */

                connection =
                    await draftPool.getConnection();

                await connection.beginTransaction();

                transactionStarted = true;

                await lockPurchaseOrderAccess(
                    connection, req.user, projectId, poId
                );


                /* ==========================================
                   STEP 3 — RETRIEVE AND LOCK PURCHASE ORDER
                ========================================== */

                // Lock the Purchase Order to prevent
                // simultaneous issuance or modification.

                const [orders] = await connection.execute(`

                    SELECT
                        po.purchase_order_id,
                        po.project_id,
                        po.po_number,
                        po.status_id,

                        DATE_FORMAT(
                            po.order_date,
                            '%Y-%m-%d'
                        ) AS order_date,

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


                // Validate Purchase Order ownership.
                if (!orders.length) {
                    throw businessError(
                        'Purchase Order not found in this project.'
                    );
                }

                const order = orders[0];


                /* ==========================================
                   STEP 4 — VALIDATE PURCHASE ORDER STATUS
                ========================================== */

                // Draft Review is unavailable for Issued,
                // Confirmed, Completed or Cancelled POs.

                if (
                    order.status_type !== 'Purchase Order' ||
                    order.status_name !== 'Draft'
                ) {
                    throw businessError(
                        'Only Draft Purchase Orders can be edited.'
                    );
                }


                /* ==========================================
                   STEP 5 — VALIDATE EXPECTED DELIVERY DATE
                ========================================== */

                // Respect the existing database constraint:
                // Expected Delivery Date >= Recorded Order Date.

                if (
                    form.expectedDeliveryDate &&
                    form.expectedDeliveryDate < order.order_date
                ) {
                    throw businessError(
                        'Expected Delivery Date cannot be earlier than the Recorded Order Date.'
                    );
                }


                /* ==========================================
                   STEP 6 — RETRIEVE REQUIRED DATE
                ========================================== */

                // Required Date remains inherited from
                // the original project material requirement.
                //
                // For historical POs with multiple items,
                // use the earliest Required Date.

                const [requirements] =
                    await connection.execute(`

                        SELECT

                            DATE_FORMAT(
                                MIN(pmr.required_date),
                                '%Y-%m-%d'
                            ) AS required_date

                        FROM purchase_order_items poi

                        INNER JOIN project_materials_requirements pmr
                            ON poi.requirement_id =
                               pmr.requirement_id

                        WHERE poi.purchase_order_id = ?

                    `, [
                        poId
                    ]);

                const requiredDate =
                    requirements[0]?.required_date || null;


                /* ==========================================
                   STEP 7 — CHECK DELIVERY SCHEDULE
                ========================================== */

                // Late delivery is allowed but produces
                // a warning for the Procurement Officer.

                lateDelivery = Boolean(
                    form.expectedDeliveryDate &&
                    requiredDate &&
                    form.expectedDeliveryDate > requiredDate
                );


                /* ==========================================
                   STEP 8 — SAVE DRAFT PURCHASE ORDER
                ========================================== */

                // Only update Expected Delivery Date
                // and Procurement Notes.
                //
                // Do not modify:
                // - Purchase Order number
                // - Material requirement
                // - Supplier assignment
                // - Ordered quantity
                // - Agreed unit price
                // - Purchase Order status
                // - Supplier inventory
                // - Purchase Order status history

                await connection.execute(`

                    UPDATE purchase_orders

                    SET
                        expected_delivery_date = ?,
                        notes = ?

                    WHERE purchase_order_id = ?
                      AND project_id = ?

                `, [
                    form.expectedDeliveryDate || null,
                    form.notes || null,
                    poId,
                    projectId
                ]);


                /* ==========================================
                   STEP 9 — COMMIT DATABASE TRANSACTION
                ========================================== */

                await connection.commit();

                transactionStarted = false;

                committed = true;


                /* ==========================================
                   STEP 10 — PREPARE SUCCESS NOTIFICATION
                ========================================== */

                message =
                    'Draft Purchase Order saved successfully.';

                messageType = 'success';

                if (lateDelivery) {

                    message +=
                        ' Warning: Expected Delivery Date is later than the Required Date.';

                    messageType = 'warning';

                }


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
                            'Draft review rollback failed:',
                            rollbackError
                        );

                        connection.destroy();

                        connection = null;

                    }

                }


                /* ==========================================
                   PREPARE ERROR NOTIFICATION
                ========================================== */

                if (error.poAccessDenied) {
                    return res.status(404).send('Purchase Order not found.');
                }

                message =
                    'Unable to save the Draft Purchase Order. Check the server terminal.';

                messageType = 'danger';


                // Business validation error.
                if (error.isBusinessError) {

                    message = error.message;

                    messageType = 'warning';

                } else {

                    console.error(
                        'Draft Purchase Order review failed:',
                        error
                    );


                    // Concurrent procurement operation.
                    if (
                        error.code === 'ER_LOCK_DEADLOCK' ||
                        error.code === 'ER_LOCK_WAIT_TIMEOUT'
                    ) {

                        message =
                            'Another procurement operation is currently in progress. Please try again.';

                        messageType = 'warning';

                    }


                    // Database constraint violation.
                    if (
                        error.code ===
                        'ER_CHECK_CONSTRAINT_VIOLATED'
                    ) {

                        message =
                            'The Expected Delivery Date violates a database constraint. Please review the selected date.';

                        messageType = 'warning';

                    }


                    // Database column length violation.
                    if (
                        error.code === 'ER_DATA_TOO_LONG'
                    ) {

                        message =
                            'Procurement Notes are too long.';

                        messageType = 'warning';

                    }

                }


            } finally {

                /* ==========================================
                   RELEASE DATABASE CONNECTION
                ========================================== */

                if (connection) {

                    connection.release();

                }

            }


            /* ==========================================
               STEP 11 — PREPARE REFRESHED VIEW DATA
            ========================================== */

            const alertClasses = {
                success: 'alert-success',
                warning: 'alert-warning',
                danger: 'alert-danger'
            };

            const iconClasses = {
                success: 'bi-check-circle',
                warning: 'bi-exclamation-triangle',
                danger: 'bi-exclamation-circle'
            };


            // Pass the notification to the existing
            // Purchase Order Details rendering function.

            res.locals.draftReviewNotification = {

                message,

                type: messageType,

                alertClass:
                    alertClasses[messageType],

                iconClass:
                    iconClasses[messageType],

                success:
                    committed

            };


            /* ==========================================
               PRESERVE UNSAVED INPUT AFTER AN ERROR
            ========================================== */

            // If validation fails, retain reasonable
            // form values so the user can correct them.

            if (!committed) {

                res.locals.draftReviewInput = {

                    expectedDeliveryDate:

                        form.expectedDeliveryDate === '' ||
                            isValidDate(form.expectedDeliveryDate)

                            ? form.expectedDeliveryDate

                            : '',

                    notes:

                        typeof form.notes === 'string' &&
                            Buffer.byteLength(
                                form.notes,
                                'utf8'
                            ) <= MAX_NOTES_BYTES

                            ? form.notes

                            : null

                };

            }


            /* ==========================================
               STEP 12 — REFRESH PURCHASE ORDER DETAILS
            ========================================== */

            // Reuse the existing PO Details renderer.
            //
            // Refresh only the expanded details section
            // instead of reloading the entire PO list.
            //
            // Keep the current supplier assignment,
            // item information and status history.

            return renderPurchaseOrderDetails(
                req,
                res
            );

        }
    );

};