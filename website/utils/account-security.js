const mysql = require('mysql2/promise');

const {
    randomBytes,
    createHash
} = require('node:crypto');

const config = require('../config');
const auth = require('./auth');
const permissions = require('./permissions');

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 16;

const EMPLOYEE_ROLES = [
    'Project Manager',
    'Procurement Officer',
    'Site Engineer'
];

let pool;


/* ==========================================
   DATABASE CONNECTION AND TRANSACTIONS
========================================== */

function db() {

    if (!pool) {

        pool = mysql.createPool({
            ...config.db,
            waitForConnections: true,
            connectionLimit: 5
        });

    }

    return pool;
}


async function withTransaction(operation) {

    const connection = await db().getConnection();

    try {

        await connection.beginTransaction();

        const result = await operation(connection);

        await connection.commit();

        return result;

    } catch (error) {

        await connection.rollback().catch(() => { });

        throw error;

    } finally {

        connection.release();

    }

}


function businessError(status, message) {

    const error = new Error(message);

    error.httpStatus = status;

    return error;

}


/* ==========================================
   PASSWORD VALIDATION
========================================== */

function validatePassword(password, confirmation) {

    if (

        typeof password !== 'string' ||

        password.length < MIN_PASSWORD_LENGTH ||

        password.length > MAX_PASSWORD_LENGTH

    ) {

        return 'Password must contain 8 to 16 characters.';

    }


    if (!/[A-Z]/.test(password)) {

        return 'Password must contain at least one uppercase letter.';

    }


    if (!/[0-9]/.test(password)) {

        return 'Password must contain at least one number.';

    }


    if (!/[\u0021-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007e]/.test(password)) {

        return 'Password must contain at least one special character.';

    }


    if (

        confirmation !== undefined &&

        password !== confirmation

    ) {

        return 'Password confirmation does not match.';

    }


    return null;

}


/* ==========================================
   ROLE CLASSIFICATION
========================================== */

function isPlatformAdmin(user) {

    return Boolean(
        user &&
        user.role_name === permissions.PLATFORM_ADMIN &&
        user.company_id === null
    );

}


function isCompanyAdmin(user) {

    return Boolean(
        user &&
        user.role_name === permissions.COMPANY_ADMIN &&
        user.company_id
    );

}


function sameCompany(first, second) {

    return Boolean(
        first &&
        second &&
        String(first).toLowerCase() ===
        String(second).toLowerCase()
    );

}


function canAssignRole(actor, roleName) {

    if (isPlatformAdmin(actor)) {

        return [
            permissions.PLATFORM_ADMIN,
            permissions.COMPANY_ADMIN,
            ...EMPLOYEE_ROLES
        ].includes(roleName);

    }

    return isCompanyAdmin(actor) &&
        EMPLOYEE_ROLES.includes(roleName);

}


function canAdministerUser(actor, target) {

    if (!actor || !target) {
        return false;
    }

    if (isPlatformAdmin(actor)) {
        return true;
    }

    return isCompanyAdmin(actor) &&
        sameCompany(actor.company_id, target.company_id) &&
        EMPLOYEE_ROLES.includes(target.role_name);

}


function canResetPassword(actor, target) {

    if (
        !actor ||
        !target ||
        actor.user_id === target.user_id
    ) {

        return false;

    }


    // Platform Admin resets Company Admin accounts.

    if (isPlatformAdmin(actor)) {

        return Boolean(
            target.company_id &&
            target.role_name === permissions.COMPANY_ADMIN
        );

    }


    // Company Admin resets operational employees
    // belonging to the same company.

    return isCompanyAdmin(actor) &&
        sameCompany(
            actor.company_id,
            target.company_id
        ) &&
        EMPLOYEE_ROLES.includes(target.role_name);

}


/* ==========================================
   SESSION TOKEN MANAGEMENT
========================================== */

function hashToken(token) {

    if (
        typeof token !== 'string' ||
        !/^[a-f0-9]{64}$/.test(token)
    ) {

        return null;

    }

    return createHash('sha256')
        .update(token)
        .digest('hex');

}


function sessionHash(req) {

    const token =
        req.signedCookies?.[auth.COOKIE_NAME];

    return hashToken(token);

}


async function createSession(connection, userId) {

    const token = randomBytes(32).toString('hex');

    const tokenHash = hashToken(token);


    // Remove expired sessions belonging to this user.

    await connection.execute(`
        DELETE FROM account_sessions

        WHERE user_id = ?
          AND expires_at <= UTC_TIMESTAMP()
    `, [userId]);


    await connection.execute(`
        INSERT INTO account_sessions (
            token_hash,
            user_id,
            created_at,
            expires_at
        )

        VALUES (
            ?,
            ?,
            UTC_TIMESTAMP(),
            DATE_ADD(
                UTC_TIMESTAMP(),
                INTERVAL 8 HOUR
            )
        )
    `, [

        tokenHash,
        userId

    ]);


    return token;

}


function setSessionCookie(res, token) {

    res.cookie(
        auth.COOKIE_NAME,
        token,
        {
            ...auth.cookieOptions,

            signed: true,

            httpOnly: true,

            sameSite: 'lax',

            secure:
                process.env.NODE_ENV === 'production',

            path: '/',

            maxAge:
                8 * 60 * 60 * 1000
        }
    );

}


function clearSessionCookie(res) {

    res.clearCookie(
        auth.COOKIE_NAME,
        {
            path: '/',
            httpOnly: true,
            sameSite: 'lax',
            secure:
                process.env.NODE_ENV === 'production'
        }
    );

}


async function revokeUserSessions(connection, userId) {

    await connection.execute(`
        DELETE FROM account_sessions

        WHERE user_id = ?
    `, [userId]);

}


/* ==========================================
   ACCOUNT RETRIEVAL
========================================== */

const SELECT_ACCOUNT = `
    SELECT
        u.user_id,
        u.company_id,
        u.first_name,
        u.last_name,
        u.email,
        u.phone,
        u.password,
        u.is_active,
        u.must_change_password,

        r.role_name,

        c.company_name,
        c.is_active AS company_active,

        CASE

            WHEN u.must_change_password = 1

            AND (
                u.temporary_password_expires_at IS NULL
                OR
                u.temporary_password_expires_at <= UTC_TIMESTAMP()
            )

            THEN 1

            ELSE 0

        END AS temporary_password_expired

    FROM users u

    JOIN roles r
        ON u.role_id = r.role_id

    LEFT JOIN companies c
        ON u.company_id = c.company_id
`;


function isActiveAccount(user) {

    if (!user || Number(user.is_active) !== 1) {

        return false;

    }

    if (isPlatformAdmin(user)) {
        return true;
    }

    return Boolean(
        user.company_id &&
        Number(user.company_active) === 1 &&
        [
            permissions.COMPANY_ADMIN,
            ...EMPLOYEE_ROLES
        ].includes(user.role_name)
    );

}


async function lockUser(connection, userId) {

    const [rows] = await connection.execute(

        SELECT_ACCOUNT +

        ' WHERE u.user_id = ? FOR UPDATE',

        [userId]

    );

    return rows[0] || null;

}


async function lockAuthenticatedUser(connection, req) {

    if (!req.user) {

        throw businessError(
            401,
            'Please sign in again.'
        );

    }

    const actor = await lockUser(
        connection,
        req.user.user_id
    );

    const tokenHash = sessionHash(req);


    if (
        !tokenHash ||
        !isActiveAccount(actor) ||
        Number(actor.temporary_password_expired) === 1
    ) {

        throw businessError(
            401,
            'Your session is no longer valid.'
        );

    }


    const [sessions] = await connection.execute(`
        SELECT token_hash

        FROM account_sessions

        WHERE token_hash = ?
          AND user_id = ?
          AND expires_at > UTC_TIMESTAMP()

        FOR UPDATE
    `, [

        tokenHash,

        actor.user_id

    ]);


    if (!sessions.length) {

        throw businessError(
            401,
            'Your session is no longer valid.'
        );

    }

    return actor;

}


/* ==========================================
   PASSWORD AUDIT TRAIL
========================================== */

async function recordPasswordEvent(
    connection,
    targetUserId,
    actorUserId,
    eventType
) {

    await connection.execute(`
        INSERT INTO password_audit_logs (
            target_user_id,
            actor_user_id,
            event_type,
            created_at
        )

        VALUES (?, ?, ?, UTC_TIMESTAMP())
    `, [

        targetUserId,

        actorUserId,

        eventType

    ]);

}


/* ==========================================
   SAME-ORIGIN REQUEST PROTECTION
========================================== */

function requireSameOrigin(req, res, next) {

    const origin = req.get('Origin');

    const referer = req.get('Referer');

    const expectedOrigin =
        process.env.APP_ORIGIN ||
        `${req.protocol}://${req.get('host')}`;


    try {

        const suppliedOrigin = origin

            ? new URL(origin).origin

            : referer

                ? new URL(referer).origin

                : null;


        if (
            !suppliedOrigin ||
            suppliedOrigin !== new URL(expectedOrigin).origin
        ) {

            return res.status(403).send(
                'Cross-origin request rejected.'
            );

        }

    } catch {

        return res.status(403).send(
            'Invalid request origin.'
        );

    }

    return next();

}


/* ==========================================
   BASIC REQUEST RATE LIMITING

   Single-process development environment.
========================================== */

const attempts = new Map();


function rateLimit(namespace, maximum, durationMs) {

    return (req, res, next) => {

        const now = Date.now();

        const identity =
            req.user?.user_id ||
            req.ip ||
            'unknown';

        const key = namespace + ':' + identity;


        // Periodically remove expired entries.

        if (attempts.size >= 1000) {

            for (const [id, item] of attempts) {

                if (item.expires <= now) {
                    attempts.delete(id);
                }

            }

        }


        if (!attempts.has(key) && attempts.size >= 10000) {

            return res.status(429).send(
                'Too many requests. Please try again later.'
            );

        }


        let item = attempts.get(key);


        if (!item || item.expires <= now) {

            item = {
                count: 0,
                expires: now + durationMs
            };

        }


        item.count++;

        attempts.set(key, item);


        if (item.count > maximum) {

            res.set(
                'Retry-After',
                String(
                    Math.ceil(
                        (item.expires - now) / 1000
                    )
                )
            );

            return res.status(429).send(
                'Too many attempts. Please try again later.'
            );

        }

        return next();

    };

}


/* ==========================================
   AUTHENTICATION REDIRECTION
========================================== */

function redirectPage(req, res, destination) {

    if (req.get('HX-Request')) {

        res.set('HX-Redirect', destination);

        return res.status(200).send('');

    }

    return res.redirect(303, destination);

}


function requireLogin(req, res, next) {

    res.set('Cache-Control', 'no-store');

    if (!req.user) {

        return redirectPage(
            req,
            res,
            '/login'
        );

    }

    return next();

}


/* ==========================================
   MANDATORY PASSWORD CHANGE MIDDLEWARE
========================================== */

function requirePasswordChanged(req, res, next) {

    if (!req.user) {

        return requireLogin(req, res, next);

    }


    if (
        Number(req.user.must_change_password) !== 1
    ) {

        return next();

    }


    const path = req.path
        .replace(/\/+$/, '')
        .toLowerCase();


    // Only account settings and password changes
    // are accessible while using a temporary password.

    const permitted =

        (
            ['GET', 'HEAD'].includes(req.method) &&
            path === '/account/settings'
        )

        ||

        (
            req.method === 'POST' &&
            path === '/account/password'
        );


    if (permitted) {

        return next();

    }


    // Block unauthorized write operations.

    if (!['GET', 'HEAD'].includes(req.method)) {

        return res.status(403).send(
            'You must change your temporary password first.'
        );

    }


    return redirectPage(
        req,
        res,
        '/account/settings'
    );

}


/* ==========================================
   ADDITIONAL USER MANAGEMENT PROTECTION
========================================== */

async function guardUsers(req, res, next) {

    const actor = req.user;

    const path = req.path;

    const body = req.body || {};


    const isCreate =
        req.method === 'POST' &&
        path === '/';


    const targetMatch = path.match(
        /^\/([^/]+)(?:\/(edit|status))?\/?$/i
    );


    const isTargetManagement =
        targetMatch &&
        (
            req.method === 'PUT' ||
            req.method === 'DELETE' ||
            (
                req.method === 'GET' &&
                targetMatch[2] === 'edit'
            )
        );


    if (!isCreate && !isTargetManagement) {

        return next();

    }


    try {

        if (
            !isPlatformAdmin(actor) &&
            !isCompanyAdmin(actor)
        ) {

            return res.status(403).send(
                'You cannot manage user accounts.'
            );

        }


        // Company Admin cannot manage Company Admin
        // accounts through the ordinary user editor.

        if (isTargetManagement) {

            const [targets] = await db().execute(`
                SELECT
                    u.user_id,
                    u.company_id,
                    r.role_name

                FROM users u

                JOIN roles r
                    ON u.role_id = r.role_id

                WHERE u.user_id = ?
            `, [

                targetMatch[1]

            ]);


            if (
                !targets.length ||
                !canAdministerUser(actor, targets[0])
            ) {

                return res.status(403).send(
                    'You cannot manage this account.'
                );

            }

        }


        // Verify the requested new role.

        if (
            isCreate ||
            (
                req.method === 'PUT' &&
                Object.hasOwn(body, 'role_id')
            )
        ) {

            if (typeof body.role_id !== 'string') {

                return res.status(400).send(
                    'Invalid user role.'
                );

            }


            const [roles] = await db().execute(`
                SELECT role_name
                FROM roles
                WHERE role_id = ?
            `, [body.role_id]);


            if (
                !roles.length ||
                !canAssignRole(
                    actor,
                    roles[0].role_name
                )
            ) {

                return res.status(403).send(
                    'You cannot assign this role.'
                );

            }

        }


        // Preserve company ownership restrictions.

        if (
            isCompanyAdmin(actor) &&
            body.company_id &&
            !sameCompany(
                actor.company_id,
                body.company_id
            )
        ) {

            return res.status(403).send(
                'You cannot manage another company.'
            );

        }


        // Strong temporary credentials for new users.

        if (isCreate) {

            const error = validatePassword(
                body.password
            );

            if (error) {

                return res.status(400).send(error);

            }

        }


        // Ordinary user management cannot reset passwords.

        if (
            !isCreate &&
            body.password
        ) {

            return res.status(400).send(
                'Use the dedicated Reset Password function.'
            );

        }

        return next();

    } catch (error) {

        console.error(
            'User management authorization failed:',
            error.code || error.name
        );

        return res.status(500).send(
            'Unable to authorize user management.'
        );

    }

}


/* ==========================================
   EXPORTS
========================================== */

module.exports = {

    db,
    withTransaction,
    businessError,

    validatePassword,

    isPlatformAdmin,
    isCompanyAdmin,
    isActiveAccount,

    canAssignRole,
    canAdministerUser,
    canResetPassword,

    SELECT_ACCOUNT,

    hashToken,
    sessionHash,
    createSession,
    setSessionCookie,
    clearSessionCookie,
    revokeUserSessions,

    lockUser,
    lockAuthenticatedUser,

    recordPasswordEvent,

    requireSameOrigin,
    rateLimit,
    redirectPage,
    requireLogin,
    requirePasswordChanged,

    guardUsers

};