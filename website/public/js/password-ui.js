(() => {

    'use strict';

    const rules = [

        [
            '8–16 characters',
            v => v.length >= 8 && v.length <= 16
        ],

        [
            'At least one uppercase letter (A–Z)',
            v => /[A-Z]/.test(v)
        ],

        [
            'At least one number (0–9)',
            v => /[0-9]/.test(v)
        ],

        [
            'At least one special character (!, @, #, etc.)',
            v => /[\u0021-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007e]/.test(v)
        ]

    ];


    const field = (form, name) =>
        form.querySelector(`input[name="${name}"]`);


    const policyField = form =>

        form.id === 'user-add-form'

            ? field(form, 'password')

            : field(form, 'new_password') ||
            field(form, 'temporary_password');


    const anchor = input =>
        input.closest('.input-group') || input;


    /* ==========================================
       PASSWORD VISIBILITY
    ========================================== */

    function setVisibility(input, button, visible) {

        input.type = visible
            ? 'text'
            : 'password';

        button.querySelector('i').className = visible
            ? 'bi bi-eye-slash'
            : 'bi bi-eye';

        button.setAttribute(
            'aria-label',
            visible ? 'Hide password' : 'Show password'
        );

        button.setAttribute(
            'aria-pressed',
            String(visible)
        );

    }


    function addEye(input) {

        if (input.dataset.passwordReady) return;

        input.dataset.passwordReady = '1';

        let group = input.closest('.input-group');


        if (!group) {

            group = document.createElement('div');

            group.className = 'input-group';

            input.before(group);

            group.append(input);

        }


        let button = group.querySelector(
            'button .bi-eye, button .bi-eye-slash'
        )?.closest('button');


        if (!button) {

            button = document.createElement('button');

            button.type = 'button';

            button.className = 'btn btn-outline-secondary';

            button.innerHTML =
                '<i class="bi bi-eye" aria-hidden="true"></i>';

            group.append(button);

        }


        // Replace previous visibility handlers.

        button.removeAttribute('onclick');


        button.addEventListener('click', () => {

            setVisibility(
                input,
                button,
                input.type === 'password'
            );

        });


        setVisibility(input, button, false);

    }


    /* ==========================================
       INLINE ERROR NOTIFICATIONS
    ========================================== */

    function errorBox(input) {

        const parent = anchor(input);

        let box = parent.nextElementSibling;


        if (!box?.hasAttribute('data-password-error')) {

            box = document.createElement('div');

            box.className = 'small text-danger mt-1';

            box.setAttribute('data-password-error', '');

            box.setAttribute('aria-live', 'polite');

            box.hidden = true;

            parent.after(box);

        }

        return box;

    }


    function showError(input, message = '') {

        if (!input) return;

        const box = errorBox(input);

        box.textContent = message;

        box.hidden = !message;

        input.classList.toggle(
            'is-invalid',
            Boolean(message)
        );


        if (message) {

            input.setAttribute('aria-invalid', 'true');

        } else {

            input.removeAttribute('aria-invalid');

        }

    }


    /* ==========================================
       LIVE PASSWORD REQUIREMENTS
    ========================================== */

    function updateRules(form) {

        const input = policyField(form);

        if (!input) return;


        const list = form.querySelector(
            '[data-password-requirements]'
        );

        if (!list) return;


        rules.forEach(([label, test], i) => {

            const valid = test(input.value);

            const item = list.children[i];


            item.className = 'mb-1 ' + (

                valid

                    ? 'text-success'

                    : input.value

                        ? 'text-danger'

                        : 'text-muted'

            );


            item.querySelector('i').className = 'me-2 bi ' + (

                valid

                    ? 'bi-check-circle-fill'

                    : input.value

                        ? 'bi-x-circle'

                        : 'bi-circle'

            );

        });


        input.setCustomValidity(

            input.value &&
                !rules.every(([, test]) => test(input.value))

                ? 'Please satisfy all password requirements.'

                : ''

        );


        // Validate password confirmation.

        const confirm = field(form, 'confirm_password');


        if (confirm) {

            const mismatch = Boolean(

                confirm.value &&

                confirm.value !== input.value

            );


            const message = mismatch

                ? 'Password confirmation does not match.'

                : '';


            confirm.setCustomValidity(message);

            showError(confirm, message);

        }

    }


    /* ==========================================
       INITIALIZE PASSWORD FIELDS
    ========================================== */

    function initialize() {

        document.querySelectorAll(
            'input[type="password"]'
        ).forEach(addEye);


        document.querySelectorAll('form').forEach(form => {

            const input = policyField(form);


            if (
                !input ||
                form.dataset.passwordPolicyReady
            ) {

                return;

            }


            form.dataset.passwordPolicyReady = '1';

            input.minLength = 8;

            input.maxLength = 16;


            const confirm = field(form, 'confirm_password');


            if (confirm) {

                confirm.minLength = 8;

                confirm.maxLength = 16;

            }


            // Create the password requirements checklist.

            const list = document.createElement('div');

            list.className = 'small mt-2';

            list.setAttribute(
                'data-password-requirements',
                ''
            );


            rules.forEach(([label]) => {

                const item = document.createElement('div');

                item.innerHTML =
                    '<i aria-hidden="true"></i><span></span>';

                item.querySelector('span').textContent = label;

                list.append(item);

            });


            errorBox(input).after(list);

            updateRules(form);

        });


        /* ==========================================
           LOCAL TIMESTAMP DISPLAY
        ========================================== */

        document.querySelectorAll(
            '[data-local-time]'
        ).forEach(el => {

            if (el.dataset.localTimeReady) return;


            const date = new Date(el.dataset.localTime);

            if (Number.isNaN(date.getTime())) return;


            el.dataset.localTimeReady = '1';


            el.textContent = new Intl.DateTimeFormat(

                'en-GB',

                {

                    day: '2-digit',

                    month: '2-digit',

                    year: 'numeric',

                    hour: '2-digit',

                    minute: '2-digit',

                    hourCycle: 'h23'

                }

            ).format(date).replace(',', '');


            el.title = Intl.DateTimeFormat()
                .resolvedOptions().timeZone;

        });

    }


    /* ==========================================
       REAL-TIME INPUT VALIDATION
    ========================================== */

    document.addEventListener('input', event => {

        const input = event.target;

        const form = input.form;


        if (
            !form ||
            !input.dataset.passwordReady
        ) {

            return;

        }


        showError(input);


        const general = form.querySelector(
            '[data-reset-error]'
        );


        if (general) {

            general.textContent = '';

        }


        if (

            input === policyField(form) ||

            input.name === 'confirm_password'

        ) {

            updateRules(form);

        }

    });


    /* ==========================================
       CLEAR ADD USER FORM AFTER SUCCESS
    ========================================== */

    function clearAddForm(form) {

        form.reset();


        form.querySelectorAll(
            '[data-password-ready]'
        ).forEach(input => {

            const button = anchor(input)
                .querySelector('button');


            if (button) {

                setVisibility(input, button, false);

            }


            input.setCustomValidity('');

            showError(input);

        });


        updateRules(form);

    }


    /* ==========================================
       HTMX 4 RESPONSE HANDLING
    ========================================== */

    document.addEventListener(

        'htmx:after:request',

        event => {

            const ctx = event.detail?.ctx;

            const response = ctx?.response;


            const form =

                ctx?.sourceElement?.closest?.('form') ||

                ctx?.request?.form;


            if (

                !form ||

                !response ||

                ctx.request.method !== 'POST'

            ) {

                return;

            }


            const status = response.status;


            /* Successful Add User */

            if (form.id === 'user-add-form') {

                if (

                    status >= 200 &&

                    status < 300 &&

                    (response.headers.get('HX-Trigger') || '')
                        .includes('user-changed') &&

                    !response.headers.get('HX-Redirect')

                ) {

                    clearAddForm(form);

                }

                return;

            }


            /* Password Reset Form */

            if (

                !/\/users\/[^/]+\/reset-password\/?$/.test(
                    form.getAttribute('hx-post') || ''
                ) ||

                status < 400

            ) {

                return;

            }


            // Prevent HTMX 4 from replacing the reset
            // form with a plain-text error response.

            event.preventDefault();


            const message = String(ctx.text || '').trim();


            // Incorrect administrator password.

            if (

                message ===
                'Your administrator password is incorrect.' ||

                message ===
                'Please enter your administrator password.'

            ) {

                showError(
                    field(form, 'admin_password'),
                    message
                );

            }


            // Password confirmation mismatch.

            else if (

                message ===
                'Password confirmation does not match.'

            ) {

                showError(
                    field(form, 'confirm_password'),
                    message
                );

            }


            // Invalid temporary password.

            else if (

                /^(Password must|Choose a different temporary password|The temporary password must)/i.test(message) &&

                message.length < 250 &&

                !message.includes('<')

            ) {

                showError(
                    field(form, 'temporary_password'),
                    message
                );

            }


            // Other server errors.

            else {

                const general = form.querySelector(
                    '[data-reset-error]'
                );


                if (general) {

                    general.textContent =

                        message &&
                            message.length < 250 &&
                            !message.includes('<')

                            ? message

                            : 'Unable to reset the password. Please try again.';

                }

            }

        }

    );


    /* ==========================================
       START PASSWORD UI
    ========================================== */

    function start() {

        initialize();


        // Correct HTMX 4 event names.

        document.addEventListener(
            'htmx:after:swap',
            initialize
        );


        document.addEventListener(
            'htmx:after:settle',
            initialize
        );


        // Additional protection for dynamically
        // inserted HTML elements.

        const observer = new MutationObserver(records => {

            if (

                records.some(record =>

                    [...record.addedNodes].some(
                        node => node.nodeType === 1
                    )

                )

            ) {

                initialize();

            }

        });


        observer.observe(document.body, {

            childList: true,

            subtree: true

        });


        console.info(
            '[DISupplier] Password UI v3 ready (HTMX 4).'
        );

    }


    if (document.readyState === 'loading') {

        document.addEventListener(

            'DOMContentLoaded',

            start,

            { once: true }

        );

    } else {

        start();

    }

})();

/* ==========================================
   AUTO-DISMISS PASSWORD RESET NOTIFICATIONS
========================================== */

(() => {

    const scheduled = new WeakSet();

    function dismissNotifications() {

        document.querySelectorAll(
            '[id^="password-reset-"] .alert-success'
        ).forEach(notification => {

            if (scheduled.has(notification)) return;

            scheduled.add(notification);

            setTimeout(() => {

                notification.remove();

            }, 5000);

        });

    }

    function start() {

        dismissNotifications();

        const observer = new MutationObserver(
            dismissNotifications
        );

        observer.observe(document.body, {
            childList: true,
            subtree: true
        });

    }

    if (document.readyState === 'loading') {

        document.addEventListener(
            'DOMContentLoaded',
            start,
            { once: true }
        );

    } else {

        start();

    }

})();