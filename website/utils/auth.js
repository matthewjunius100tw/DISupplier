// Authentication and authorization helpers.
//
// Platform Admin:
//     Global access, without company assignment.
//
// Company Admin and other company roles:
//     Access restricted to their assigned company.

const permissions = require('./permissions');


// New / Edit forms count as making changes

function isForm(req) {

    return /\/(new|edit)\/?$/i.test(req.path);

}


const COOKIE_NAME = 'user_id';


// Set COOKIE_SECRET in the environment for deployment

const COOKIE_SECRET =
    process.env.COOKIE_SECRET ||
    'disupplier-dev-cookie-secret';


// Stay signed in for 8 hours

const SESSION_HOURS = 8;


const auth = {

    COOKIE_NAME: COOKIE_NAME,

    COOKIE_SECRET: COOKIE_SECRET,


    // Set in app.js

    connection: null,


    cookieOptions: {

        signed: true,

        httpOnly: true,

        sameSite: 'lax',

        maxAge: SESSION_HOURS * 60 * 60 * 1000

    },


    // Validate account status and company assignment

    isActiveAccount(user) {
        if (!user || Number(user.is_active) !== 1) return false;

        if (permissions.isPlatformAdmin(user.role_name)) {
            return user.company_id === null && user.supplier_id === null;
        }

        if (user.role_name === permissions.SUPPLIER) {
            return user.company_id === null && Boolean(user.supplier_id) &&
                Number(user.supplier_active) === 1;
        }

        return permissions.isCompanyRole(user.role_name) &&
            Boolean(user.company_id) && user.supplier_id === null &&
            Number(user.company_active) === 1;
    },

    // Find the signed-in user for every request

    loadUser(req, res, next) {

        const user_id =
            req.signedCookies &&
            req.signedCookies[COOKIE_NAME];

        if (
            typeof user_id !== 'string' ||
            !/^[a-f0-9]{64}$/.test(user_id)
        ) {

            if (user_id) {
                res.clearCookie(COOKIE_NAME);
            }

            return next();

        }


        const tokenHash = require('node:crypto')
            .createHash('sha256')
            .update(user_id)
            .digest('hex');



        if (!user_id) {

            return next();

        }


        const SQL = `
            SELECT
                u.user_id,

                u.phone,

                u.must_change_password,

                DATE_FORMAT(
                    u.password_changed_at,
                    '%Y-%m-%dT%H:%i:%sZ'
                ) AS password_changed_at_display,

                DATE_FORMAT(
                    u.last_login_at,
                    '%Y-%m-%dT%H:%i:%sZ'
                ) AS last_login_at_display,
                u.first_name,
                u.last_name,
                u.email,
                u.company_id,
                u.supplier_id,
                u.is_active,

                c.company_name,
                c.is_active AS company_active,
                s.supplier_name,
                s.email AS supplier_contact_email,
                s.phone AS supplier_phone,
                s.is_active AS supplier_active,

                r.role_name

            FROM users u

            JOIN roles r
                ON u.role_id = r.role_id

            LEFT JOIN companies c
                ON u.company_id = c.company_id

            LEFT JOIN suppliers s
                ON u.supplier_id = s.supplier_id

            WHERE EXISTS (

                SELECT 1

                FROM account_sessions sess

                WHERE sess.user_id = u.user_id

                  AND sess.token_hash = ?

                  AND sess.expires_at > UTC_TIMESTAMP()

            )

              AND (

                    u.must_change_password = 0

                    OR (

                        u.temporary_password_expires_at
                            IS NOT NULL

                        AND

                        u.temporary_password_expires_at
                            > UTC_TIMESTAMP()

                    )

              )
        `;


        auth.connection.execute(SQL, [tokenHash], (err, rows) => {

            if (err) {

                console.error(
                    'Error loading signed-in user:',
                    err
                );

                return next();

            }


            if (
                rows.length === 0 ||
                !auth.isActiveAccount(rows[0])
            ) {

                res.clearCookie(COOKIE_NAME);

                return next();

            }


            const user = rows[0];


            user.is_supplier = user.role_name === permissions.SUPPLIER;
            user.full_name = user.is_supplier
                ? user.supplier_name
                : user.first_name + ' ' + user.last_name;
            if (user.is_supplier) user.phone = user.supplier_phone;


            // Administrator classification

            user.is_platform_admin =
                permissions.isPlatformAdmin(user.role_name);


            user.is_company_admin =
                permissions.isCompanyAdmin(user.role_name);


            // Retained for existing administrator actions.
            // Do not use this property to grant global access.

            user.is_admin =
                permissions.isAdmin(user.role_name);


            // Determine company data scope

            user.data_scope =
                user.is_platform_admin
                    ? 'platform'
                    : user.is_supplier ? 'supplier' : 'company';


            // Make authenticated user available to routes

            req.user = user;


            // Make authenticated user available to templates

            res.locals.currentUser = user;


            // Module-level permissions

            res.locals.can =
                permissions.forRole(user.role_name);


            next();

        });

    },


    // Require an authenticated user

    requireLogin(req, res, next) {

        if (req.user) {

            return next();

        }


        if (req.get('HX-Request')) {

            res.set('HX-Redirect', '/login');

            return res.status(401).send('');

        }


        res.redirect('/login');

    },


    // Check whether the current role can access an area

    allow(area, action = 'manage') {

        const rule = permissions.ACCESS[area];


        return (req, res, next) => {

            const role =
                req.user && req.user.role_name;


            if (!rule || !role || !Array.isArray(rule[action])) {

                return auth.deny(
                    req,
                    res,
                    'You do not have permission to access this page.'
                );

            }


            // Check view permission

            if (!rule.view.includes(role)) {

                return auth.deny(
                    req,
                    res,

                    'You do not have permission to open this page. ' +
                    'It is only available to: ' +
                    rule.view.join(', ') + '.'
                );

            }


            const isChange =
                req.method !== 'GET' &&
                req.method !== 'HEAD';


            // Check management permission

            if (
                !rule[action].includes(role) && (action !== 'manage' || isChange || isForm(req))
            ) {

                return auth.deny(
                    req,
                    res,

                    'Your role can view this page, but cannot make changes here. ' +
                    'Changes can be made by: ' +
                    rule[action].join(', ') + '.'
                );

            }


            next();

        };

    },


    // Check whether a user belongs to a particular company.
    //
    // Platform Admin can access all companies.
    // Company roles can access their own company only.
    //
    // Individual routes must call this function where required.

    canAccessCompany(user, company_id) {

        if (!user) {

            return false;

        }


        if (user.is_platform_admin === true) {

            return true;

        }


        if (!permissions.isCompanyRole(user.role_name)) {

            return false;

        }


        if (!user.company_id || !company_id) {

            return false;

        }


        return user.company_id === company_id;

    },


    // Display permission error messages

    deny(req, res, message) {

        const isPageView =
            req.method === 'GET' &&
            !isForm(req);


        if (isPageView) {

            return res.status(403).send(`
                <div class="alert alert-warning mt-4" role="alert">

                    <i class="bi bi-shield-lock me-2"></i>

                    ${message}

                </div>
            `);

        }


        res.set('HX-Retarget', '#global-alert');

        res.set('HX-Reswap', 'innerHTML');


        return res.status(403).send(`
            <div
                class="alert alert-warning alert-dismissible shadow mb-0"
                role="alert">

                <i class="bi bi-shield-lock me-2"></i>

                ${message}

                <button
                    type="button"
                    class="btn-close"
                    data-bs-dismiss="alert"
                    aria-label="Close">
                </button>

            </div>
        `);

    }

};


module.exports = auth;