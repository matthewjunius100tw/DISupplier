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
    evaluations:          { view: EVERYONE, manage: [ADMIN, PM, PROCUREMENT] }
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

module.exports = {
    ACCESS: ACCESS,
    forRole: forRole
};
