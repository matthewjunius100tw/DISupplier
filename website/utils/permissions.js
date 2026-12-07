// Role partition: which role can see and change which part of the website.
// Change this table to change the partition; app.js, the navbar and the pages all read it.
//
//   view   = can open the page
//   manage = can add, edit and delete (and open the New / Edit forms)

const ADMIN = 'Administrator';
const PM = 'Project Manager';
const PROCUREMENT = 'Procurement Officer';
const ENGINEER = 'Site Engineer';

const EVERYONE = [ADMIN, PM, PROCUREMENT, ENGINEER];

const ACCESS = {
    companies:            { view: [ADMIN],  manage: [ADMIN] },
    users:                { view: [ADMIN],  manage: [ADMIN] },
    projects:             { view: EVERYONE, manage: [ADMIN, PM] },
    projectMembers:       { view: EVERYONE, manage: [ADMIN, PM] },
    projectActivities:    { view: EVERYONE, manage: [ADMIN, PM, ENGINEER] },
    materialRequirements: { view: EVERYONE, manage: [ADMIN, PM, ENGINEER] },
    materialCategories:   { view: EVERYONE, manage: [ADMIN, PROCUREMENT] },
    materials:            { view: EVERYONE, manage: [ADMIN, PROCUREMENT] },
    suppliers:            { view: EVERYONE, manage: [ADMIN, PROCUREMENT] },
    marketplace:          { view: EVERYONE, manage: [ADMIN, PROCUREMENT] },
    purchaseOrders:       { view: EVERYONE, manage: [ADMIN, PROCUREMENT] },
    procurement:          { view: EVERYONE, manage: [ADMIN, PROCUREMENT] },
    deliveries:           { view: EVERYONE, manage: [ADMIN, PROCUREMENT, ENGINEER] },
    receiving:            { view: EVERYONE, manage: [ADMIN, PROCUREMENT, ENGINEER] },
    evaluations:          { view: EVERYONE, manage: [ADMIN, PM, PROCUREMENT] }
};

// Names shown on the Dashboard ("Your Access")
const LABELS = {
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

// What one role can do in every area, e.g. can.materials.manage
// (stored in res.locals.can so the templates can hide buttons)
function forRole(role_name) {

    const can = {};

    for (const area in ACCESS) {
        can[area] = {
            view: ACCESS[area].view.includes(role_name),
            manage: ACCESS[area].manage.includes(role_name)
        };
    }

    return can;
}

// Dashboard summary: which areas a role can change, and which it can only view
function summaryForRole(role_name) {

    const can = forRole(role_name);
    const summary = { manage: [], viewOnly: [] };

    for (const area in can) {
        if (can[area].manage) {
            summary.manage.push(LABELS[area]);
        } else if (can[area].view) {
            summary.viewOnly.push(LABELS[area]);
        }
    }

    return summary;
}

module.exports = {
    ACCESS: ACCESS,
    forRole: forRole,
    summaryForRole: summaryForRole
};
