const express = require('express');
const { verifyPassword } = require('../utils/passwords');
const auth = require('../utils/auth');

const router = express.Router();

const TITLE = 'Sign in - DISupplier';


// READ: Login page
router.get('/login', (req, res) => {

    // Already signed in: go to the home page
    if (req.user) {
        return res.redirect('/');
    }

    res.render('login', { title: TITLE });
});


// LOGIN: check the email and password, then remember the user in a signed cookie
router.post('/login', (req, res) => {

    const email =
        typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';

    const password =
        typeof req.body.password === 'string' ? req.body.password : '';

    // Show the login page again with a message (keep the email the user typed)
    const fail = (status, message) =>
        res.status(status).render('login', { title: TITLE, email: email, error: message });

    if (!email || !password) {
        return fail(400, 'Please enter your email and password.');
    }

    const SQL = `
        SELECT
            u.user_id,
            u.password,
            u.is_active,
            c.is_active AS company_active
        FROM users u
        JOIN companies c
            ON u.company_id = c.company_id
        WHERE u.email = ?
    `;

    router.connection.execute(SQL, [email], (err, rows) => {

        if (err) {
            console.error('Error signing in:', err);
            return fail(500, 'Unable to sign in right now. Please try again later.');
        }

        // Same message for a wrong email or a wrong password,
        // so the page does not reveal which accounts exist
        if (rows.length === 0 || !verifyPassword(password, rows[0].password)) {
            return fail(401, 'Incorrect email or password.');
        }

        if (!rows[0].is_active || !rows[0].company_active) {
            return fail(403, 'This account has been deactivated. Please contact an administrator.');
        }

        res.cookie(auth.COOKIE_NAME, rows[0].user_id, auth.cookieOptions);
        res.redirect('/');
    });
});


// LOGOUT: remove the cookie and go back to the login page
router.post('/logout', (req, res) => {

    res.clearCookie(auth.COOKIE_NAME);
    res.redirect('/login');
});


module.exports = router;
