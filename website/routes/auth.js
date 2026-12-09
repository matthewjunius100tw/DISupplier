const express = require('express');

const {
    verifyPassword,
    hashPassword
} = require('../utils/passwords');

const security = require('../utils/account-security');

const router = express.Router();

const TITLE = 'Sign in - DISupplier';


/* ==========================================
   READ: LOGIN PAGE
========================================== */

router.get('/login', (req, res) => {

    res.set('Cache-Control', 'no-store');

    if (req.user) {

        return res.redirect(
            Number(req.user.must_change_password) === 1

                ? '/account/settings'

                : '/dashboard'
        );

    }

    return res.render('login', {

        title: TITLE

    });

});


/* ==========================================
   LOGIN AUTHENTICATION
========================================== */

router.post(

    '/login',

    security.requireSameOrigin,

    security.rateLimit(
        'login',
        30,
        15 * 60 * 1000
    ),

    async (req, res) => {

        res.set('Cache-Control', 'no-store');

        const body = req.body || {};


        const email =
            typeof body.email === 'string'

                ? body.email.trim().toLowerCase()

                : '';


        const password =
            typeof body.password === 'string'

                ? body.password

                : '';


        const fail = (status, message) => {

            return res.status(status).render(
                'login',
                {

                    title: TITLE,

                    email,

                    error: message

                }
            );

        };


        if (
            !email ||
            email.length > 255 ||
            !password ||
            password.length > 1024
        ) {

            return fail(
                400,
                'Please enter a valid email and password.'
            );

        }


        if (req.user) {

            return res.redirect(
                303,

                Number(req.user.must_change_password) === 1

                    ? '/account/settings'

                    : '/dashboard'
            );

        }


        try {

            const result = await security.withTransaction(

                async connection => {

                    const [rows] =
                        await connection.execute(

                            security.SELECT_ACCOUNT +

                            ' WHERE u.email = ? FOR UPDATE',

                            [email]

                        );


                    const user = rows[0];


                    if (
                        !user ||
                        !await verifyPassword(
                            password,
                            user.password
                        )
                    ) {

                        throw security.businessError(
                            401,
                            'Incorrect email or password.'
                        );

                    }


                    if (!security.isActiveAccount(user)) {

                        throw security.businessError(
                            403,
                            'This account has been deactivated. Please contact an administrator.'
                        );

                    }


                    if (
                        Number(
                            user.temporary_password_expired
                        ) === 1
                    ) {

                        throw security.businessError(
                            403,
                            'Your temporary password has expired. Please contact your administrator.'
                        );

                    }


                    // Upgrade a verified legacy plaintext
                    // password if one still exists.

                    if (user.password === password) {

                        await connection.execute(`
                            UPDATE users

                            SET password = ?,
                                updated_at = updated_at

                            WHERE user_id = ?
                        `, [

                            await hashPassword(password),

                            user.user_id

                        ]);

                    }


                    const token =
                        await security.createSession(
                            connection,
                            user.user_id
                        );


                    await connection.execute(`
                        UPDATE users

                        SET
                            last_login_at = UTC_TIMESTAMP(),
                            updated_at = updated_at

                        WHERE user_id = ?
                    `, [user.user_id]);


                    return {

                        token,

                        mustChangePassword:
                            Number(
                                user.must_change_password
                            ) === 1

                    };

                }

            );


            security.setSessionCookie(
                res,
                result.token
            );


            return res.redirect(

                303,

                result.mustChangePassword

                    ? '/account/settings'

                    : '/dashboard'

            );


        } catch (error) {

            if (error.httpStatus) {

                return fail(
                    error.httpStatus,
                    error.message
                );

            }


            console.error(
                'Login failed:',
                error.code || error.name
            );


            return fail(
                500,
                'Unable to sign in. Please try again.'
            );

        }

    }

);


/* ==========================================
   LOGOUT
========================================== */

router.post(

    '/logout',

    security.requireSameOrigin,

    async (req, res) => {

        try {

            const tokenHash =
                security.sessionHash(req);


            if (tokenHash) {

                await security.db().execute(`
                    DELETE FROM account_sessions

                    WHERE token_hash = ?
                `, [tokenHash]);

            }


            security.clearSessionCookie(res);

            return res.redirect(303, '/');


        } catch (error) {

            console.error(
                'Logout failed:',
                error.code || error.name
            );


            return res.status(503).send(
                'Unable to terminate your session. Please try again.'
            );

        }

    }

);


module.exports = router;