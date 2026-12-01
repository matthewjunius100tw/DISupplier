// Login helpers: who is signed in, and who may open a page.
// The signed-in user's ID is kept in a signed cookie (lab 3), so it cannot be faked.

const COOKIE_NAME = 'user_id';

// Secret used to sign the cookie. Set COOKIE_SECRET in .env for a real deployment.
const COOKIE_SECRET = process.env.COOKIE_SECRET || 'disupplier-dev-cookie-secret';

// Stay signed in for 8 hours
const SESSION_HOURS = 8;

const auth = {

    COOKIE_NAME: COOKIE_NAME,
    COOKIE_SECRET: COOKIE_SECRET,

    // Set in app.js: auth.connection = connection
    connection: null,

    // signed: cannot be changed by the browser, httpOnly: JavaScript cannot read it
    cookieOptions: {
        signed: true,
        httpOnly: true,
        sameSite: 'lax',
        maxAge: SESSION_HOURS * 60 * 60 * 1000
    },

    // Middleware: find the signed-in user for every request.
    // Sets req.user, and res.locals.currentUser for the templates (navbar).
    loadUser(req, res, next) {

        const user_id = req.signedCookies && req.signedCookies[COOKIE_NAME];

        if (!user_id) {
            return next();
        }

        const SQL = `
            SELECT
                u.user_id,
                u.first_name,
                u.last_name,
                u.email,
                u.company_id,
                c.company_name,
                r.role_name
            FROM users u
            JOIN roles r
                ON u.role_id = r.role_id
            JOIN companies c
                ON u.company_id = c.company_id
            WHERE u.user_id = ?
              AND u.is_active = 1
              AND c.is_active = 1
        `;

        auth.connection.execute(SQL, [user_id], (err, rows) => {

            if (err) {
                console.error('Error loading signed-in user:', err);
                return next();
            }

            // The user was deactivated or deleted: sign them out
            if (rows.length === 0) {
                res.clearCookie(COOKIE_NAME);
                return next();
            }

            const user = rows[0];
            user.full_name = user.first_name + ' ' + user.last_name;
            user.is_admin = user.role_name === 'Administrator';

            req.user = user;
            res.locals.currentUser = user;

            next();
        });
    },

    // Middleware: send visitors who are not signed in to the login page
    requireLogin(req, res, next) {

        if (req.user) {
            return next();
        }

        // HTMX request: ask HTMX to load the login page as a whole page
        if (req.get('HX-Request')) {
            res.set('HX-Redirect', '/login');
            return res.status(401).send('');
        }

        res.redirect('/login');
    },

    // Middleware factory: only allow the given roles,
    // e.g. app.use('/users', auth.requireRole('Administrator'), users)
    requireRole(...roles) {

        return (req, res, next) => {

            if (req.user && roles.includes(req.user.role_name)) {
                return next();
            }

            res.status(403).send(`
                <div class="alert alert-warning mt-4" role="alert">
                    <i class="bi bi-shield-lock me-2"></i>
                    You do not have permission to open this page.
                    It is only available to: ${roles.join(', ')}.
                </div>
            `);
        };
    }
};

module.exports = auth;
