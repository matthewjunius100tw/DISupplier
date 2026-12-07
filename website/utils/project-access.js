const auth = require('./auth');
const permissions = require('./permissions');


/* ==========================================
   SHARED PROJECT OWNERSHIP VALIDATION
========================================== */

async function validateProjectAccess(
    req,
    res,
    next,
    projectId
) {

    const user = req.user;

    if (!user) {
        return auth.requireLogin(req, res, next);
    }


    // Validate project identifier.

    if (
        typeof projectId !== 'string' ||
        !projectId.trim()
    ) {
        return res.status(404).send(
            'Project not found.'
        );
    }


    try {

        const db = auth.connection.promise();

        const platform =
            user.is_platform_admin === true &&
            user.role_name === permissions.PLATFORM_ADMIN;


        let SQL = `
            SELECT
                project_id,
                project_name,
                company_id

            FROM projects

            WHERE project_id = ?
        `;

        const params = [projectId.trim()];


        // Mandatory company restriction.

        if (!platform) {

            if (
                !user.company_id ||
                !permissions.isCompanyRole(user.role_name)
            ) {
                return auth.deny(
                    req,
                    res,
                    'You do not have a valid company assignment.'
                );
            }

            SQL += ' AND company_id = ?';

            params.push(user.company_id);

        }


        const [rows] = await db.execute(
            SQL,
            params
        );


        // Do not reveal whether a foreign project exists.

        if (!rows.length) {

            return res.status(404).send(
                'Project not found.'
            );

        }


        req.authorizedProject = rows[0];

        return next();

    } catch (err) {

        console.error(
            'Error validating project access:',
            err
        );

        return res.status(500).send(
            'Unable to validate project access.'
        );

    }

}


/* ==========================================
   PROJECT ID FROM URL PATH
========================================== */

function requireProjectAccess(req, res, next) {

    return validateProjectAccess(
        req,
        res,
        next,
        req.params.projectId
    );

}


/* ==========================================
   PROJECT ID FROM QUERY PARAMETER
========================================== */

function requireProjectQueryAccess(req, res, next) {

    return validateProjectAccess(
        req,
        res,
        next,
        req.query.project_id
    );

}


module.exports = {

    requireProjectAccess,

    requireProjectQueryAccess

};