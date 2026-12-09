// Role partition: which role can see and change each part
// of the DISupplier website.
//
// view   = can open the page
// manage = can add, edit and delete records
//
// Role permissions and company data ownership are separate.
// Company ownership must also be enforced in the routes.

const PLATFORM_ADMIN = 'Platform Admin';
const COMPANY_ADMIN = 'Company Admin';
const PM = 'Project Manager';
const PROCUREMENT = 'Procurement Officer';
const ENGINEER = 'Site Engineer';
const SUPPLIER = 'Supplier';


const ADMINS = [
    PLATFORM_ADMIN,
    COMPANY_ADMIN
];


const COMPANY_ROLES = [
    COMPANY_ADMIN,
    PM,
    PROCUREMENT,
    ENGINEER
];


const EVERYONE = [
    PLATFORM_ADMIN,
    ...COMPANY_ROLES
];


const ACCESS = {

    supplierPerformance: { view: [SUPPLIER], manage: [] },

    supplierDeliveries: { view: [SUPPLIER], manage: [SUPPLIER] },

    supplierPurchaseOrders: { view: [SUPPLIER], manage: [SUPPLIER] },

    supplierMaterialRequests: { view: [SUPPLIER], manage: [SUPPLIER] },
    materialRequests: { view: [PLATFORM_ADMIN], manage: [PLATFORM_ADMIN] },

    supplierStorefront: { view: [SUPPLIER], manage: [SUPPLIER] },
    supplierProfile: { view: [SUPPLIER], manage: [SUPPLIER] },

    companies: {
        view: [PLATFORM_ADMIN],
        manage: [PLATFORM_ADMIN]
    },

    users: {
        view: ADMINS,
        manage: ADMINS
    },

    projects: {
        view: EVERYONE,
        manage: [...ADMINS, PM]
    },

    projectMembers: {
        view: EVERYONE,
        manage: [...ADMINS, PM]
    },

    projectActivities: {
        view: EVERYONE,
        manage: [...ADMINS, PM],
        updateStatus: [...ADMINS, PM, ENGINEER]
    },

    materialRequirements: {
        view: EVERYONE,
        manage: [...ADMINS, PM, ENGINEER]
    },

    materialCategories: {
        view: EVERYONE,
        manage: [PLATFORM_ADMIN]
    },

    materials: {
        view: EVERYONE,
        manage: [PLATFORM_ADMIN]
    },

    suppliers: {
        view: EVERYONE,
        manage: [PLATFORM_ADMIN]
    },

    marketplace: {
        view: EVERYONE,
        manage: [...ADMINS, PROCUREMENT]
    },

    purchaseOrders: {
        view: EVERYONE,
        manage: [...ADMINS, PROCUREMENT]
    },

    procurement: {
        view: EVERYONE,
        manage: [...ADMINS, PROCUREMENT]
    },

    deliveries: { view: EVERYONE, manage: [] },

    receiving: {
        view: EVERYONE,
        manage: [...ADMINS, ENGINEER],
        confirmOrder: [], // I1: supplier confirmation is handled by the supplier PO route.
        recordDelivery: [...ADMINS, ENGINEER],
        undoDelivery: [...ADMINS, ENGINEER]
    },

    evaluations: {
        view: EVERYONE,
        manage: [...ADMINS, PM, PROCUREMENT, ENGINEER]
    }

};


// Names shown on the Dashboard ("Your Access")

const LABELS = {

    supplierPerformance: 'Performance (own, read-only)',

    supplierDeliveries: 'Deliveries (own)',

    supplierPurchaseOrders: 'Purchase Orders (own)',

    supplierMaterialRequests: 'Material Requests (own)',
    materialRequests: 'Material Requests (approval)',

    supplierStorefront: 'My Storefront',
    supplierProfile: 'Company Profile',

    companies: 'Companies',
    users: 'Users',
    projects: 'Projects',
    projectMembers: 'Project Members',
    projectActivities: 'Project Activities',
    materialRequirements: 'Material Requirements',
    materialCategories: 'Material Categories',
    materials: 'Materials',
    suppliers: 'Suppliers',
    marketplace: 'Marketplace',
    purchaseOrders: 'Purchase Orders',
    procurement: 'Procurement',
    deliveries: 'Deliveries',
    receiving: 'Goods Receiving',
    evaluations: 'Supplier Evaluation'

};


// Check administrator roles

function isPlatformAdmin(role_name) {

    return role_name === PLATFORM_ADMIN;

}


function isCompanyAdmin(role_name) {

    return role_name === COMPANY_ADMIN;

}


function isAdmin(role_name) {

    return ADMINS.includes(role_name);

}


function isCompanyRole(role_name) {

    return COMPANY_ROLES.includes(role_name);

}


// What one role can do in every area.
// Stored in res.locals.can for Handlebars templates.

function forRole(role_name) {

    const can = {};

    for (const area in ACCESS) {

        can[area] = {};

        for (const action of Object.keys(ACCESS[area])) {

            can[area][action] =
                ACCESS[area][action].includes(role_name);

        }

    }

    return can;

}


// Dashboard summary

function summaryForRole(role_name) {

    const can = forRole(role_name);

    const summary = {

        manage: [],
        viewOnly: []

    };

    for (const area in can) {

        if (can[area].manage) {

            summary.manage.push(LABELS[area]);

        } else if (can[area].view) {

            summary.viewOnly.push(LABELS[area]);

        }

    }

    // Display limited-action permissions separately.

    if (
        can.projectActivities.updateStatus &&
        !can.projectActivities.manage
    ) {

        summary.viewOnly = summary.viewOnly.filter(
            x => x !== LABELS.projectActivities
        );

        summary.manage.push(
            'Project Activities (status only)'
        );

    }

    if (
        can.receiving.confirmOrder &&
        !can.receiving.manage
    ) {

        summary.viewOnly = summary.viewOnly.filter(
            x => x !== LABELS.receiving
        );

        summary.manage.push(
            'Goods Receiving (confirmation only)'
        );

    }

    return summary;

}


module.exports = {

    PLATFORM_ADMIN,
    COMPANY_ADMIN,
    PM,
    PROCUREMENT,
    ENGINEER,
    SUPPLIER,

    ADMINS,
    COMPANY_ROLES,
    EVERYONE,

    ACCESS,

    isPlatformAdmin,
    isCompanyAdmin,
    isAdmin,
    isCompanyRole,

    forRole,
    summaryForRole

};