const express = require('express');
const mysql = require('mysql2');
const config = require('./config');

const app = express();


/* ==========================================
   HANDLEBARS CONFIGURATION
========================================== */

const {
    engine
} = require('express-handlebars');

app.engine('hbs', engine({
    extname: '.hbs',
    defaultLayout: false,
    partialsDir: 'views',

    helpers: {

        canResetPassword:
            require('./utils/account-security')
                .canResetPassword,

        canAdministerUser:
            require('./utils/account-security')
                .canAdministerUser,

        canAssignRole:
            require('./utils/account-security')
                .canAssignRole

    }
}));

app.set('view engine', 'hbs');
app.set('views', './views');


/* ==========================================
   MYSQL DATABASE CONNECTION
========================================== */

const connection = mysql.createConnection(config.db);

connection.connect((err) => {

    if (err) {

        console.error(
            'Error connecting to DISupplier database:',
            err.message
        );

    } else {

        console.log(
            'Successfully connected to DISupplier database!'
        );

    }

});


/* ==========================================
   FORM DATA MIDDLEWARE
========================================== */

app.use(express.urlencoded({
    extended: true
}));


/* ==========================================
   STATIC FILES AND FRONTEND LIBRARIES
========================================== */

app.use(express.static('public'));

app.use(express.static('node_modules/htmx.org/dist'));

app.use(express.static('node_modules/bootstrap/dist/css'));

app.use(express.static('node_modules/bootstrap/dist/js'));

app.use(express.static('node_modules/bootstrap-icons/font'));


// Flatpickr calendar library

app.use(express.static('node_modules/flatpickr/dist'));


/* ==========================================
   AUTHENTICATION AND AUTHORIZATION
========================================== */

const cookieParser = require('cookie-parser');

const auth = require('./utils/auth');

const authRoutes = require('./routes/auth');

const projectAccess = require('./utils/project-access');


// Read signed authentication cookies.

app.use(cookieParser(auth.COOKIE_SECRET));


// Share the database connection.

auth.connection = connection;

authRoutes.connection = connection;


// Find the signed-in user.

app.use(auth.loadUser);


// Public login and logout routes.

app.use(authRoutes);


// Public website pages.
// Registered before authentication requirements.

app.use(require('./routes/public-website'));


// All subsequent pages require authentication.

const accountSecurity =
    require('./utils/account-security');

const accountRoutes =
    require('./routes/account');


// Authentication required.

app.use(accountSecurity.requireLogin);


// Mandatory password changes must be completed
// before accessing operational modules.

app.use(accountSecurity.requirePasswordChanged);

// Supplier accounts may only access their own workspace and personal account.
// Explicit allowlist: never rely on hidden navigation or a NULL company_id.
app.use((req, res, next) => {
    if (!req.user.is_supplier) return next();

    const path = req.path.replace(/\/+$/, '').toLowerCase();
    const read = ['GET', 'HEAD'].includes(req.method);

    if (
        (read && [
            '/dashboard',
            '/account/settings',
            '/supplier/storefront',
            '/supplier/material-requests', '/supplier/purchase-orders', '/supplier/deliveries', '/supplier/company-profile', '/supplier/performance', '/notifications', '/notifications/summary'].includes(path)) ||

        (req.method === 'POST' && [
            '/account/password',
            '/supplier/storefront/add',
            '/supplier/storefront/update',
            '/supplier/storefront/remove',
            '/supplier/material-requests/submit', '/supplier/material-requests/withdraw', '/supplier/purchase-orders/confirm', '/supplier/purchase-orders/decline', '/supplier/deliveries/schedule', '/supplier/deliveries/edit', '/supplier/deliveries/dispatch', '/supplier/deliveries/cancel', '/supplier/company-profile', '/notifications/read', '/notifications/read-all'
        ].includes(path))
    ) {
        return next();
    }

    return res.status(403).send(
        'This page is not available to supplier accounts.'
    );
});


// Additional user-management safeguards.

app.use(

    '/users',

    (req, res, next) => {

        if (
            ['GET', 'HEAD', 'OPTIONS'].includes(req.method)
        ) {

            return next();

        }

        return accountSecurity.requireSameOrigin(
            req,
            res,
            next
        );

    },

    accountSecurity.guardUsers

);


// Account settings and password reset endpoints.
// These must be registered before the general
// HTMX workspace navigation routes.

app.use(accountRoutes);

// Notification Center: requires authenticated, password-changed accounts.
app.use('/notifications', require('./routes/notifications'));


/* ==========================================
   DASHBOARD
========================================== */

const dashboard = require('./routes/dashboard');

dashboard.connection = connection;


app.use('/dashboard', (req, res, next) => {

    if (
        !['GET', 'HEAD'].includes(req.method) ||
        req.path !== '/'
    ) {
        return next();
    }

    if (req.get('HX-Request')) {

        if (req.user.is_supplier) {
            return require('./routes/supplier-dashboard').renderSupplierDashboard(
                req, res, connection.promise()
            );
        }
        dashboard(req, res, next);

    } else {

        res.render('index', {

            title: 'DISupplier - Procurement Management System',

            where: '/dashboard'

        });

    }

});


// Supplier-only storefront, registered before the general workspace catch-all.
const supplierStorefront = require('./routes/supplier-storefront');
app.use('/supplier/storefront', auth.allow('supplierStorefront'), supplierStorefront);
app.use('/supplier/company-profile', auth.allow('supplierProfile'), supplierStorefront.profileRouter);

// H2: material requests and platform review, before workspace catch-all.
const materialRequests = require('./routes/material-requests');
app.use('/supplier/material-requests', auth.allow('supplierMaterialRequests'), materialRequests.supplierRouter);
app.use('/material-requests', auth.allow('materialRequests'), materialRequests.adminRouter);

// I1: supplier purchase orders, before workspace catch-all.
const supplierPurchaseOrders = require('./routes/supplier-purchase-orders');
app.use('/supplier/purchase-orders', auth.allow('supplierPurchaseOrders'), supplierPurchaseOrders);

// J: supplier shipment planning and dispatch.
const supplierDeliveries = require('./routes/supplier-deliveries');
app.use('/supplier/deliveries', auth.allow('supplierDeliveries'), supplierDeliveries);

// L: read-only supplier performance, before workspace catch-all.
const supplierPerformance = require('./routes/supplier-performance');
app.use('/supplier/performance', auth.allow('supplierPerformance'), supplierPerformance);


/* ==========================================
   MAIN WORKSPACE NAVIGATION
========================================== */

app.get(/.*/, (req, res, next) => {

    if (req.get('HX-Request')) {

        next();

    } else {

        res.render('index', {

            title: 'DISupplier - Procurement Management System',

            where: req.url

        });

    }

});


/* ==========================================
   MATERIAL CATEGORIES MANAGEMENT
========================================== */

const materialCategories =
    require('./routes/material_categories');

materialCategories.connection = connection;


app.use(
    '/material-categories',
    auth.allow('materialCategories'),
    materialCategories
);


/* ==========================================
   MATERIAL MANAGEMENT
========================================== */

const materials = require('./routes/materials');

materials.connection = connection;


app.use(
    '/materials',
    auth.allow('materials'),
    materials
);


/* ==========================================
   COMPANY MANAGEMENT
========================================== */

const companies = require('./routes/companies');

companies.connection = connection;


app.use(
    '/companies',
    auth.allow('companies'),
    companies
);


/* ==========================================
   USER MANAGEMENT
========================================== */

const users = require('./routes/users');

users.connection = connection;


app.use(
    '/users',
    auth.allow('users'),
    users
);


/* ==========================================
   PROJECT MANAGEMENT
========================================== */

const projects = require('./routes/projects');

projects.connection = connection;


/* ==========================================
   PROJECT ACTIVITIES MANAGEMENT
========================================== */

const projectActivities =
    require('./routes/project-activities');

projectActivities.connection = connection;


app.use(

    '/projects/:projectId/activities',

    (req, res, next) => {

        const statusAction =
            ['GET', 'HEAD', 'PUT'].includes(req.method) &&
            /^\/[^/]+\/status\/?$/i.test(req.path);

        return auth.allow(
            'projectActivities',
            statusAction ? 'updateStatus' : 'manage'
        )(req, res, next);

    },

    projectAccess.requireProjectAccess,

    projectActivities

);


/* ==========================================
   PROJECT MEMBERS MANAGEMENT
========================================== */

const projectMembers =
    require('./routes/project-members');

projectMembers.connection = connection;


app.use(

    '/projects/:projectId/members',

    auth.allow('projectMembers'),

    projectAccess.requireProjectAccess,

    projectMembers

);


/* ==========================================
   PROJECT MATERIAL REQUIREMENTS MANAGEMENT
========================================== */

const projectMaterialRequirements =
    require('./routes/project-material-requirements');

projectMaterialRequirements.connection = connection;


app.use(

    '/projects/:projectId/material-requirements',

    auth.allow('materialRequirements'),

    projectAccess.requireProjectAccess,

    projectMaterialRequirements

);


/* ==========================================
   REGISTER MAIN PROJECT ROUTES
========================================== */

app.use(

    '/projects',

    auth.allow('projects'),

    projects

);


/* ==========================================
   SUPPLIER MANAGEMENT
========================================== */

const suppliers = require('./routes/suppliers');

suppliers.connection = connection;


app.use(

    '/suppliers',

    auth.allow('suppliers'),

    suppliers

);


/* ==========================================
   SUPPLIER EVALUATION
========================================== */

const evaluations = require('./routes/evaluations');

evaluations.connection = connection;


app.use(

    '/evaluations',

    auth.allow('evaluations'),

    evaluations

);


/* ==========================================
   MARKETPLACE MANAGEMENT
========================================== */

const marketplace = require('./routes/marketplace');

marketplace.connection = connection;


app.use(

    '/marketplace',

    auth.allow('marketplace'),

    marketplace

);


/* ==========================================
   PROJECT PURCHASE ORDERS
========================================== */

const projectPurchaseOrders =
    require('./routes/project-purchase-orders');

projectPurchaseOrders.connection = connection;


app.use(

    '/project-purchase-orders',

    auth.allow('purchaseOrders'),

    projectPurchaseOrders

);


/* ==========================================
   CENTRALIZED PROCUREMENT MANAGEMENT
========================================== */

const procurement = require('./routes/procurement');

procurement.connection = connection;


app.use(

    '/procurement',

    auth.allow('procurement'),

    procurement

);


/* ==========================================
   CENTRALIZED DELIVERY MANAGEMENT
========================================== */

const deliveries = require('./routes/deliveries');

deliveries.connection = connection;


app.use(

    '/deliveries',

    auth.allow('deliveries'),

    deliveries

);


/* ==========================================
   GOODS RECEIVING
========================================== */

const receiving = require('./routes/receiving');

receiving.connection = connection;


app.use(

    '/receiving',

    (req, res, next) => {

        let action = 'manage';

        if (
            req.method === 'PUT' &&
            /^\/[^/]+\/confirm\/?$/i.test(req.path)
        ) {

            action = 'confirmOrder';

        } else if (
            ['GET', 'HEAD'].includes(req.method) &&
            /^\/[^/]+\/new\/?$/i.test(req.path)
        ) {

            action = 'recordDelivery';

        } else if (
            req.method === 'POST' &&
            /^\/[^/]+\/deliveries\/?$/i.test(req.path)
        ) {

            action = 'recordDelivery';

        } else if (
            req.method === 'DELETE' &&
            /^\/deliveries\/[^/]+\/?$/i.test(req.path)
        ) {

            action = 'undoDelivery';

        }

        return auth.allow(
            'receiving',
            action
        )(req, res, next);

    },

    receiving

);


/* ==========================================
   START WEB SERVER
========================================== */

app.listen(80, () => {

    console.log(
        'DISupplier web server listening on port 80!'
    );

});