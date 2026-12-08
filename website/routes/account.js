const express = require('express');

const {
    hashPassword,
    verifyPassword
} = require('../utils/passwords');

const security = require('../utils/account-security');

const router = express.Router();


/* ==========================================
   GENERAL HELPERS
========================================== */

function readPassword(value) {

    return typeof value === 'string'
        ? value
        : '';

}


function renderSettings(
    req,
    res,
    status = 200,
    error = null
) {

    res.set('Cache-Control', 'no-store');

    return res.status(status).render(
        'account/index',
        {

            title: 'Account Settings - DISupplier',

            profile: req.user,

            mandatory:
                Number(
                    req.user.must_change_password
                ) === 1,

            error

        }
    );

}


/* ==========================================
   READ: PERSONAL ACCOUNT SETTINGS
========================================== */

router.get('/account/settings', (req, res) => {

    return renderSettings(req, res);

});


/* ==========================================
   CHANGE PERSONAL PASSWORD
========================================== */

router.post(

    '/account/password',

    security.requireSameOrigin,

    security.rateLimit(
        'change-password',
        10,
        15 * 60 * 1000
    ),

    async (req, res) => {

        const body = req.body || {};


        const currentPassword =
            readPassword(body.current_password);

        const newPassword =
            readPassword(body.new_password);

        const confirmation =
            readPassword(body.confirm_password);


        if (
            !currentPassword ||
            currentPassword.length > 1024
        ) {

            return renderSettings(
                req,
                res,
                400,
                'Please enter your current password.'
            );

        }


        const validationError =
            security.validatePassword(
                newPassword,
                confirmation
            );


        if (validationError) {

            return renderSettings(
                req,
                res,
                400,
                validationError
            );

        }


        if (currentPassword === newPassword) {

            return renderSettings(
                req,
                res,
                400,
                'Your new password must differ from your current password.'
            );

        }


        try {

            await security.withTransaction(

                async connection => {

                    const user =
                        await security.lockAuthenticatedUser(
                            connection,
                            req
                        );


                    if (
                        !await verifyPassword(
                            currentPassword,
                            user.password
                        )
                    ) {

                        throw security.businessError(
                            400,
                            'Your current password is incorrect.'
                        );

                    }


                    if (
                        await verifyPassword(
                            newPassword,
                            user.password
                        )
                    ) {

                        throw security.businessError(
                            400,
                            'Please choose a different password.'
                        );

                    }


                    await connection.execute(`
                        UPDATE users

                        SET

                            password = ?,

                            must_change_password = 0,

                            password_changed_at =
                                UTC_TIMESTAMP(),

                            temporary_password_expires_at =
                                NULL

                        WHERE user_id = ?
                    `, [

                        await hashPassword(newPassword),

                        user.user_id

                    ]);


                    // All previous sessions are revoked.

                    await security.revokeUserSessions(
                        connection,
                        user.user_id
                    );


                    await security.recordPasswordEvent(

                        connection,

                        user.user_id,

                        user.user_id,

                        'PASSWORD_CHANGED'

                    );

                }

            );


            security.clearSessionCookie(res);


            return res.render('account/index', {

                title: 'Password Changed - DISupplier',

                changed: true

            });


        } catch (error) {

            if (error.httpStatus === 401) {

                security.clearSessionCookie(res);

                return res.redirect(303, '/login');

            }


            if (error.httpStatus) {

                return renderSettings(

                    req,

                    res,

                    error.httpStatus,

                    error.message

                );

            }


            console.error(
                'Password change failed:',
                error.code || error.name
            );


            return renderSettings(

                req,

                res,

                500,

                'Unable to change your password.'

            );

        }

    }

);


/* ==========================================
   READ: ADMIN PASSWORD RESET FORM
========================================== */

router.get(

    '/users/:id/reset-password',

    async (req, res) => {

        try {

            res.set(
                'Cache-Control',
                'no-store'
            );


            const [rows] =
                await security.db().execute(`

                    SELECT
                        u.user_id,
                        u.company_id,
                        u.first_name,
                        u.last_name,
                        u.email,
                        u.is_active,
                        r.role_name,
                        c.company_name

                    FROM users u

                    JOIN roles r
                        ON u.role_id = r.role_id

                    LEFT JOIN companies c
                        ON u.company_id = c.company_id

                    WHERE u.user_id = ?

                `, [req.params.id]);


            const target = rows[0];


            if (
                !target ||
                !security.canResetPassword(
                    req.user,
                    target
                )
            ) {

                return res.status(404).send(
                    'Eligible user account not found.'
                );

            }


            return res.render(
                'account/reset-password',
                {
                    ...target
                }
            );


        } catch (error) {

            console.error(
                'Reset form failed:',
                error.code || error.name
            );

            return res.status(500).send(
                'Unable to open password reset.'
            );

        }

    }

);


/* ==========================================
   ADMINISTRATOR-ASSISTED PASSWORD RESET
========================================== */

router.post(

    '/users/:id/reset-password',

    security.requireSameOrigin,

    security.rateLimit(
        'reset-password',
        10,
        15 * 60 * 1000
    ),

    async (req, res) => {

        res.set('Cache-Control', 'no-store');

        res.set('HX-Reswap', 'none');

        const body = req.body || {};


        const temporaryPassword =
            readPassword(body.temporary_password);

        const confirmation =
            readPassword(body.confirm_password);

        const adminPassword =
            readPassword(body.admin_password);


        const validationError =
            security.validatePassword(
                temporaryPassword,
                confirmation
            );


        if (validationError) {

            return res.status(400).send(
                validationError
            );

        }


        if (
            !adminPassword ||
            adminPassword.length > 1024
        ) {

            return res.status(400).send(
                'Please enter your administrator password.'
            );

        }


        try {

            await security.withTransaction(

                async connection => {

                    // Revalidate the administrator's account.

                    const actor =
                        await security.lockAuthenticatedUser(
                            connection,
                            req
                        );


                    if (
                        Number(
                            actor.must_change_password
                        ) === 1
                    ) {

                        throw security.businessError(
                            403,
                            'Change your own temporary password first.'
                        );

                    }


                    // Lock the target account before
                    // checking role and company ownership.

                    const target =
                        await security.lockUser(
                            connection,
                            req.params.id
                        );


                    if (
                        !target ||
                        !security.canResetPassword(
                            actor,
                            target
                        )
                    ) {

                        throw security.businessError(
                            404,
                            'Eligible user account not found.'
                        );

                    }


                    // Reauthenticate the administrator
                    // before performing a sensitive action.

                    if (
                        !await verifyPassword(
                            adminPassword,
                            actor.password
                        )
                    ) {

                        throw security.businessError(
                            403,
                            'Your administrator password is incorrect.'
                        );

                    }


                    if (
                        await verifyPassword(
                            temporaryPassword,
                            target.password
                        )
                    ) {

                        throw security.businessError(
                            400,
                            'Choose a different temporary password.'
                        );

                    }


                    // Do not allow the administrator to
                    // assign their own personal password.

                    if (
                        await verifyPassword(
                            temporaryPassword,
                            actor.password
                        )
                    ) {

                        throw security.businessError(
                            400,
                            'The temporary password must differ from your own password.'
                        );

                    }


                    await connection.execute(`
                        UPDATE users

                        SET

                            password = ?,

                            must_change_password = 1,

                            password_changed_at =
                                UTC_TIMESTAMP(),

                            temporary_password_expires_at =
                                DATE_ADD(
                                    UTC_TIMESTAMP(),
                                    INTERVAL 24 HOUR
                                )

                        WHERE user_id = ?
                    `, [

                        await hashPassword(
                            temporaryPassword
                        ),

                        target.user_id

                    ]);


                    // Immediately invalidate all target sessions.

                    await security.revokeUserSessions(

                        connection,

                        target.user_id

                    );


                    await security.recordPasswordEvent(

                        connection,

                        target.user_id,

                        actor.user_id,

                        'PASSWORD_RESET'

                    );

                }

            );


            

            res.set('HX-Reswap', 'innerHTML');

            


            return res.send(`

                <div class="alert alert-success alert-dismissible m-2"
                    role="status"
                    data-auto-dismiss="5000">

                    <i class="bi bi-check-circle me-2"></i>

                    Password reset successfully.

                    The employee must change the temporary
                    password upon their next login.

                    All previous sessions have been invalidated.

                    <button type="button"
                        class="btn-close"
                        data-bs-dismiss="alert"
                        aria-label="Close">
                    </button>

                </div>

            `);


        } catch (error) {

            if (error.httpStatus) {

                return res.status(
                    error.httpStatus
                ).send(error.message);

            }


            console.error(
                'Password reset failed:',
                error.code || error.name
            );


            return res.status(500).send(
                'Unable to reset the password.'
            );

        }

    }

);


module.exports = router;