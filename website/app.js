
const express = require('express');
const mysql = require('mysql2');
const config = require('./config');


const app = express();

// Configure Handlebars template engine
const {
    engine
} = require('express-handlebars');

app.engine('hbs', engine({
    extname: '.hbs',
    defaultLayout: false,
    partialsDir: 'views'
}));

app.set('view engine', 'hbs');
app.set('views', './views');


// DISupplier MySQL Database Connection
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


// Middleware for processing form data
app.use(express.urlencoded({
    extended: true
}));


// Serve static files and frontend libraries
app.use(express.static('public'));
app.use(express.static('node_modules/htmx.org/dist'));
app.use(express.static('node_modules/bootstrap/dist/css'));
app.use(express.static('node_modules/bootstrap/dist/js'));
app.use(express.static('node_modules/bootstrap-icons/font'));

// Serve Flatpickr calendar library
app.use(express.static('node_modules/flatpickr/dist'));


// Login: read signed cookies and find the signed-in user (lab 3)
const cookieParser = require('cookie-parser');
const auth = require('./utils/auth');
const authRoutes = require('./routes/auth');

app.use(cookieParser(auth.COOKIE_SECRET));

// Share the database connection with the login helpers and routes
auth.connection = connection;
authRoutes.connection = connection;

// Find the signed-in user for every request (req.user)
app.use(auth.loadUser);

// Login and logout pages are open to everyone
app.use(authRoutes);

// Every page below this line requires a signed-in user
app.use(auth.requireLogin);

// Role partition: auth.allow('area') checks utils/permissions.js
// (who can open each page, and who can add / edit / delete there)

// Dashboard: the home page after signing in
const dashboard = require('./routes/dashboard');

// Share the database connection with the dashboard router
dashboard.connection = connection;

// Homepage route: show the Dashboard
app.get('/', (req, res, next) => {
    if (req.get('HX-Request')) {
        // HTMX request (e.g. the Home link): the dashboard router answers GET /
        dashboard(req, res, next);
    } else {
        // Full page: <main> loads "/" with HTMX after the page opens
        res.render('index', {
            title: 'DISupplier - Procurement Management System',
            where: '/'
        });
    }
});


// Main workspace navigation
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


// Material Categories Management
const materialCategories = require('./routes/material_categories');

// Share the database connection with the router
materialCategories.connection = connection;

// Register Material Categories routes
app.use('/material-categories', auth.allow('materialCategories'), materialCategories);


// Material Management
const materials = require('./routes/materials');

// Share the database connection with the router
materials.connection = connection;

// Register Material List routes
app.use('/materials', auth.allow('materials'), materials);


// Company Management
const companies = require('./routes/companies');

// Share the database connection with the company router
companies.connection = connection;

// Register Company Management routes
app.use('/companies', auth.allow('companies'), companies);


// User Management
const users = require('./routes/users');

// Share the database connection with the user router
users.connection = connection;

// Register User Management routes (Administrators only)
app.use('/users', auth.allow('users'), users);


// Project Management
const projects = require('./routes/projects');

// Share the database connection with the router
projects.connection = connection;


// Project Activities Management
const projectActivities = require('./routes/project-activities');

// Share the database connection with the router
projectActivities.connection = connection;

// Register Project Activities routes
app.use('/projects/:projectId/activities', auth.allow('projectActivities'), projectActivities);


// Project Members Management
const projectMembers = require('./routes/project-members');

// Share the database connection
projectMembers.connection = connection;

// Register project-specific member routes
app.use('/projects/:projectId/members', auth.allow('projectMembers'), projectMembers);


// Project Material Requirements Management
const projectMaterialRequirements = require(
    './routes/project-material-requirements'
);

// Share the database connection
projectMaterialRequirements.connection = connection;

// Register Project Material Requirements routes
app.use(
    '/projects/:projectId/material-requirements',
    auth.allow('materialRequirements'),
    projectMaterialRequirements
);


// Register Projects routes
app.use('/projects', auth.allow('projects'), projects);


// Supplier Management
const suppliers = require('./routes/suppliers');

// Share the database connection with the supplier router
suppliers.connection = connection;

// Register Supplier Management routes
app.use('/suppliers', auth.allow('suppliers'), suppliers);


// Supplier Evaluation
const evaluations = require('./routes/evaluations');

// Share the database connection with the evaluation router
evaluations.connection = connection;

// Register Supplier Evaluation routes
app.use('/evaluations', auth.allow('evaluations'), evaluations);


// Marketplace Management
const marketplace = require('./routes/marketplace');

// Share the database connection with the marketplace router
marketplace.connection = connection;

// Register Marketplace routes
app.use('/marketplace', auth.allow('marketplace'), marketplace);


// Project Purchase Orders
const projectPurchaseOrders =
    require('./routes/project-purchase-orders');

// Share database connection
projectPurchaseOrders.connection = connection;

// Register Purchase Order routes
app.use('/project-purchase-orders', auth.allow('purchaseOrders'), projectPurchaseOrders);


/* ==========================================
   PHASE C — CENTRALIZED PROCUREMENT
========================================== */

// Centralized Procurement Management
const procurement = require('./routes/procurement');

// Share the database connection with the procurement router
procurement.connection = connection;

// Register Centralized Procurement routes
app.use('/procurement', auth.allow('procurement'), procurement);


/* ==========================================
   PHASE D — CENTRALIZED DELIVERY MANAGEMENT
========================================== */

// Centralized Delivery Management
const deliveries = require('./routes/deliveries');

// Share the database connection with the deliveries router
deliveries.connection = connection;

// Register Centralized Delivery routes
app.use('/deliveries', auth.allow('deliveries'), deliveries);


// Goods Receiving: confirm issued purchase orders and record deliveries
const receiving = require('./routes/receiving');

// Share the database connection with the receiving router
receiving.connection = connection;

// Register Goods Receiving routes
app.use('/receiving', auth.allow('receiving'), receiving);


// Start web server
app.listen(80, () => {
    console.log('DISupplier web server listening on port 80!');
});
