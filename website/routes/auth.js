const express = require('express');

const { verifyPassword } = require('../utils/passwords');

const auth = require('../utils/auth');


const router = express.Router();


const TITLE = 'Sign in - DISupplier';


// ==========================================
// READ: Login page
// ==========================================

router.get('/login', (req, res) => {

    // Already signed in

    if (req.user) {

        return res.redirect('/');

    }


    res.render('login', {

        title: TITLE

    });

});


// ==========================================
// LOGIN
// ==========================================

router.post('/login', (req, res) => {

    const body = req.body || {};


    const email =
        typeof body.email === 'string'
            ? body.email.trim().toLowerCase()
            : '';


    const password =
        typeof body.password === 'string'
            ? body.password
            : '';


    // Display login error while preserving the entered email

    const fail = (status, message) => {

        return res.status(status).render('login', {

            title: TITLE,

            email: email,

            error: message

        });

    };


    if (!email || !password) {

        return fail(
            400,
            'Please enter your email and password.'
        );

    }


    const SQL = `
        SELECT
            u.user_id,
            u.password,
            u.is_active,
            u.company_id,

            r.role_name,

            c.is_active AS company_active

        FROM users u

        JOIN roles r
            ON u.role_id = r.role_id

        LEFT JOIN companies c
            ON u.company_id = c.company_id

        WHERE u.email = ?
    `;


    router.connection.execute(SQL, [email], (err, rows) => {

        if (err) {

            console.error(
                'Error signing in:',
                err
            );


            return fail(
                500,
                'Unable to sign in right now. Please try again later.'
            );

        }


        // Verify email and password

        if (
            rows.length === 0 ||
            !verifyPassword(password, rows[0].password)
        ) {

            return fail(
                401,
                'Incorrect email or password.'
            );

        }


        const user = rows[0];


        // Validate account status, role and company assignment

        if (!auth.isActiveAccount(user)) {

            return fail(
                403,
                'This account is inactive or has an invalid company assignment. Please contact an administrator.'
            );

        }


        // Create the signed authentication cookie

        res.cookie(

            auth.COOKIE_NAME,

            user.user_id,

            auth.cookieOptions

        );


        res.redirect('/');

    });

});


// ==========================================
// LOGOUT
// ==========================================

router.post('/logout', (req, res) => {

    res.clearCookie(auth.COOKIE_NAME);

    res.redirect('/login');

});


module.exports = router;