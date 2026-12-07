const permissions = require('./permissions');


/* ==========================================
   PURCHASE ORDER AUTHORIZATION ERROR
========================================== */

function accessDenied() {

    const error = new Error('Purchase Order not found.');

    error.poAccessDenied = true;

    return error;

}


/* ==========================================
   TRANSACTIONAL PURCHASE ORDER AUTHORIZATION
========================================== */

async function lockPurchaseOrderAccess(
    connection,
    user,
    projectId,
    poId
) {

    const platform =
        user?.is_platform_admin === true &&
        user.role_name === permissions.PLATFORM_ADMIN;


    // Reject accounts without a valid company assignment.

    if (
        !platform &&
        (
            !user?.company_id ||
            !permissions.isCompanyRole(user.role_name)
        )
    ) {

        throw accessDenied();

    }


    const params = [
        projectId,
        poId
    ];


    // Platform Admin can access all companies.

    const companyScope = platform
        ? ''
        : 'AND p.company_id = ?';


    if (!platform) {

        params.push(user.company_id);

    }


    // Validate and lock both the project and Purchase Order
    // inside the existing database transaction.

    const [rows] = await connection.execute(`
        SELECT
            p.project_id

        FROM projects p

        JOIN purchase_orders po
            ON po.project_id = p.project_id

        WHERE p.project_id = ?
          AND po.purchase_order_id = ?

          ${companyScope}

        FOR UPDATE

    `, params);


    // Reject foreign, nonexistent or mismatched records.

    if (rows.length !== 1) {

        throw accessDenied();

    }

}


module.exports = {

    lockPurchaseOrderAccess

};