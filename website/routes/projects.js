const express = require('express');
const mysql = require('mysql2/promise');
const { randomUUID } = require('node:crypto');
const config = require('../config');

const router = express.Router();

const poNav = require('../services/po-workspace-navigation');

const PAGE_SIZE_OPTIONS = [25, 50, 100];
const DEFAULT_PAGE_SIZE = 25;


/* ==========================================
   SHARED PROJECT QUERY
========================================== */

// Shared SELECT: project information, codes and relationships
const SELECT_PROJECTS = `
    SELECT
        p.project_id,
        p.project_code,
        p.project_name,
        p.description,
        p.location,

        DATE_FORMAT(p.start_date, '%Y-%m-%d') AS start_date,
        DATE_FORMAT(p.end_date, '%Y-%m-%d') AS end_date,

        DATE_FORMAT(p.start_date, '%d/%m/%Y') AS start_date_display,
        DATE_FORMAT(p.end_date, '%d/%m/%Y') AS end_date_display,

        p.company_id,
        c.company_code,
        c.company_name,
        c.is_active AS company_is_active,

        CONCAT(
            c.company_code,
            '-',
            p.project_code
        ) AS project_reference,

        p.status_id,
        s.status_name,

        (
            SELECT COUNT(*)
            FROM project_members pm
            WHERE pm.project_id = p.project_id
        ) AS members_count,

        (
            SELECT COUNT(*)
            FROM project_activities pa
            WHERE pa.project_id = p.project_id
        ) AS activities_count,

        (
            SELECT COUNT(*)
            FROM purchase_orders po
            WHERE po.project_id = p.project_id
        ) AS orders_count

    FROM projects p

    JOIN companies c
        ON p.company_id = c.company_id

    JOIN statuses s
        ON p.status_id = s.status_id
`;


// Bootstrap badge colours
const STATUS_BADGES = {
    'Planned': 'bg-secondary',
    'In Progress': 'bg-primary',
    'On Hold': 'bg-warning text-dark',
    'Completed': 'bg-success',
    'Cancelled': 'bg-danger'
};


/* ==========================================
   NOTIFICATION HELPERS
========================================== */

// Helper: display notifications
function sendMessage(res, status, message, success = false) {

    res.set('HX-Retarget', '#project-message');

    res.set('HX-Reswap', 'innerHTML');

    if (success) {

        res.set('HX-Trigger', 'project-changed');

    }

    return res.status(status).send(`

        <div
            class="alert ${success ? 'alert-success' : 'alert-danger'}
                d-flex align-items-center py-2"

            role="${success ? 'status' : 'alert'}"

            hx-on:load="
                setTimeout(() => this.remove(), 5000);
            ">

            <i class="bi ${success
            ? 'bi-check-circle'
            : 'bi-exclamation-triangle'
        } me-2"></i>

            <span class="flex-grow-1">

                ${message}

            </span>

            <button
                type="button"
                class="btn-close ms-3 flex-shrink-0"
                data-bs-dismiss="alert"
                aria-label="Close">

            </button>

        </div>

    `);

}


// Helper: display an error message
function sendError(res, status, message) {

    return sendMessage(
        res,
        status,
        message,
        false
    );

}


// Helper: display success message
function sendSuccess(res, message) {

    return sendMessage(
        res,
        200,
        message,
        true
    );

}


// Helper: create a business validation error
function businessError(status, message) {

    const error = new Error(message);

    error.httpStatus = status;

    return error;

}


/* ==========================================
   PROJECT DATA RETRIEVAL HELPERS
========================================== */

// Helper: retrieve projects
async function queryProjects(extraSQL = '', params = []) {

    const [rows] =
        await router.connection.promise().execute(

            SELECT_PROJECTS + extraSQL,

            params

        );

    return rows.map(row => ({

        ...row,

        members_count:
            Number(row.members_count),

        activities_count:
            Number(row.activities_count),

        orders_count:
            Number(row.orders_count),

        linked_count:
            Number(row.members_count) +
            Number(row.activities_count) +
            Number(row.orders_count),

        status_badge:
            STATUS_BADGES[row.status_name] ||
            'bg-secondary'

    }));

}


// Helper: retrieve a single project
async function getProject(project_id) {

    const rows = await queryProjects(

        ' WHERE p.project_id = ?',

        [project_id]

    );

    return rows[0] || null;

}


// Helper: load companies and project statuses
async function loadOptions() {

    const db = router.connection.promise();

    const [companies] = await db.execute(`

        SELECT
            company_id,
            company_code,
            company_name,
            is_active

        FROM companies

        ORDER BY company_name

    `);


    const [statuses] = await db.execute(`

        SELECT
            status_id,
            status_name

        FROM statuses

        WHERE status_type = 'Project'

        ORDER BY FIELD(
            status_name,
            'Planned',
            'In Progress',
            'On Hold',
            'Completed',
            'Cancelled'
        )

    `);


    return {

        // Only active companies can receive new projects
        companies: companies.filter(

            company =>
                Number(company.is_active) === 1

        ),


        // Include inactive companies in historical project filters
        filterCompanies: companies,

        statuses

    };

}


/* ==========================================
   PROJECT SEARCH, FILTERING AND PAGINATION
========================================== */

// Helper: search, filter and paginate projects
async function findProjects(query) {

    const text = value =>
        typeof value === 'string'
            ? value.trim()
            : '';


    const company_id = text(query.company_id);

    const status_id = text(query.status_id);

    const keyword = text(query.q);


    // Validate page size
    const requestedSize = Number(
        query.page_size
    );

    const pageSize =
        PAGE_SIZE_OPTIONS.includes(requestedSize)

            ? requestedSize

            : DEFAULT_PAGE_SIZE;


    // Validate requested page
    const requestedPage = Math.max(

        parseInt(query.page, 10) || 1,

        1

    );


    const conditions = [];

    const params = [];


    /* ==========================================
       COMPANY FILTER
    ========================================== */

    if (company_id) {

        conditions.push(
            'p.company_id = ?'
        );

        params.push(company_id);

    }


    /* ==========================================
       STATUS FILTER
    ========================================== */

    if (status_id) {

        conditions.push(
            'p.status_id = ?'
        );

        params.push(status_id);

    }


    /* ==========================================
       PROJECT SEARCH
    ========================================== */

    // Search by name, location, project code
    // or company-project reference.

    if (keyword) {

        conditions.push(`

            (
                p.project_name LIKE ?

                OR p.location LIKE ?

                OR p.project_code LIKE ?

                OR c.company_code LIKE ?

                OR CONCAT(
                    c.company_code,
                    '-',
                    p.project_code
                ) LIKE ?
            )

        `);


        const searchValue =
            '%' + keyword + '%';


        params.push(

            searchValue,

            searchValue,

            searchValue,

            searchValue,

            searchValue

        );

    }


    const whereSQL =
        conditions.length > 0

            ? ' WHERE ' +
            conditions.join(' AND ')

            : '';


    /* ==========================================
       COUNT MATCHING PROJECTS
    ========================================== */

    const [countRows] =
        await router.connection.promise().execute(`

            SELECT COUNT(*) AS total

            FROM projects p

            JOIN companies c
                ON p.company_id = c.company_id

            ${whereSQL}

        `, params);


    const total = Number(
        countRows[0].total
    );


    const totalPages = Math.max(

        Math.ceil(total / pageSize),

        1

    );


    const page = Math.min(
        requestedPage,
        totalPages
    );


    const offset =
        (page - 1) * pageSize;


    /* ==========================================
       RETRIEVE MATCHING PROJECTS
    ========================================== */

    // Preserve the existing project sorting
    const extraSQL =

        whereSQL +

        ' ORDER BY p.start_date DESC, p.project_name, p.project_id' +

        ' LIMIT ' + pageSize +

        ' OFFSET ' + offset;


    const rows = await queryProjects(

        extraSQL,

        params

    );


    /* ==========================================
       BUILD PAGINATION
    ========================================== */

    // Display up to five consecutive page numbers
    const visibleCount = Math.min(
        5,
        totalPages
    );


    const startPage = Math.max(

        1,

        Math.min(

            page - 2,

            totalPages - visibleCount + 1

        )

    );


    const pages = [];


    for (

        let number = startPage;

        number < startPage + visibleCount;

        number++

    ) {

        pages.push({

            number,

            active:
                number === page

        });

    }


    /* ==========================================
       RETURN PROJECT VIEW DATA
    ========================================== */

    return {

        data: rows,

        keyword,

        company_id,

        status_id,


        total,

        page,

        totalPages,

        pageSize,


        pageSizeOptions:
            PAGE_SIZE_OPTIONS.map(size => ({

                value: size,

                selected:
                    size === pageSize

            })),


        pages,


        hasPrevious:
            page > 1,

        hasNext:
            page < totalPages,


        previousPage:
            page - 1,

        nextPage:
            page + 1,


        firstPage: 1,

        lastPage:
            totalPages,


        startRecord:
            total === 0
                ? 0
                : offset + 1,


        endRecord:
            Math.min(

                offset + pageSize,

                total

            )

    };

}


/* ==========================================
   PROJECT FORM AND VALIDATION
========================================== */

// Helper: read project form fields
function readProjectForm(body = {}) {

    const text = value =>
        typeof value === 'string'
            ? value.trim()
            : '';


    return {

        company_id:
            text(body.company_id),

        status_id:
            text(body.status_id),

        project_name:
            text(body.project_name),

        location:
            text(body.location),

        description:
            text(body.description),

        start_date:
            text(body.start_date),

        end_date:
            text(body.end_date)

    };

}


// Helper: validate project information
function validateProject(project) {

    const isDate = value => {

        if (
            !/^\d{4}-\d{2}-\d{2}$/.test(value)
        ) {

            return false;

        }


        const date = new Date(
            value + 'T00:00:00Z'
        );


        return (

            !Number.isNaN(date.getTime()) &&

            date.toISOString().slice(0, 10) === value &&

            Number(value.slice(0, 4)) >= 1000

        );

    };


    // Validate project name
    if (

        !project.project_name ||

        project.project_name.length > 50

    ) {

        return 'Project name is required (maximum 50 characters).';

    }


    // Validate company
    if (!project.company_id) {

        return 'Please select a company.';

    }


    // Validate project status
    if (!project.status_id) {

        return 'Please select a project status.';

    }


    // Validate project dates
    if (

        (project.start_date && !isDate(project.start_date)) ||

        (project.end_date && !isDate(project.end_date))

    ) {

        return 'Please enter valid project dates.';

    }


    // Validate project date range
    if (

        project.start_date &&

        project.end_date &&

        project.end_date < project.start_date

    ) {

        return 'End date cannot be earlier than start date.';

    }


    // Validate project location length
    if (

        Buffer.byteLength(
            project.location,
            'utf8'
        ) > 65535

    ) {

        return 'Project location is too long.';

    }


    // Validate project description length
    if (

        Buffer.byteLength(
            project.description,
            'utf8'
        ) > 65535

    ) {

        return 'Project description is too long.';

    }


    return null;

}


/* ==========================================
   DATABASE ERROR HANDLING
========================================== */

// Helper: friendly database error messages
function sendDatabaseError(res, err, action) {

    if (err.httpStatus) {

        return sendError(

            res,

            err.httpStatus,

            err.message

        );

    }


    console.error(
        'Error ' + action + ' project:',
        err
    );


    // Invalid foreign key reference
    if (

        err.code === 'ER_NO_REFERENCED_ROW_2' ||

        err.code === 'ER_NO_REFERENCED_ROW'

    ) {

        return sendError(

            res,

            400,

            'The selected company or status does not exist.'

        );

    }


    // Project is referenced by other records
    if (

        err.code === 'ER_ROW_IS_REFERENCED_2' ||

        err.code === 'ER_ROW_IS_REFERENCED'

    ) {

        return sendError(

            res,

            409,

            'This project is referenced by other records. Please change its status to Cancelled instead.'

        );

    }


    // Duplicate project code
    if (err.code === 'ER_DUP_ENTRY') {

        return sendError(

            res,

            409,

            'A project code conflict occurred. Please contact the administrator.'

        );

    }


    // Database constraint violation
    if (err.code === 'ER_CHECK_CONSTRAINT_VIOLATED') {

        return sendError(

            res,

            400,

            'The operation violates a database constraint.'

        );

    }


    // Concurrent database operation
    if (

        err.code === 'ER_LOCK_DEADLOCK' ||

        err.code === 'ER_LOCK_WAIT_TIMEOUT'

    ) {

        return sendError(

            res,

            409,

            'The project is currently being modified. Please try again.'

        );

    }


    return sendError(

        res,

        500,

        'Unable to ' + action + ' project.'

    );

}


/* ==========================================
   DATABASE TRANSACTION HELPER
========================================== */

// Helper: execute operations in an isolated transaction
async function withTransaction(operation) {

    let connection;

    let transactionStarted = false;


    try {

        connection = await mysql.createConnection(
            config.db
        );


        await connection.beginTransaction();

        transactionStarted = true;


        const result = await operation(
            connection
        );


        await connection.commit();

        transactionStarted = false;


        return result;


    } catch (err) {


        // Roll back incomplete transactions
        if (connection && transactionStarted) {

            try {

                await connection.rollback();

            } catch (rollbackError) {

                console.error(

                    'Project transaction rollback error:',

                    rollbackError

                );

            }

        }


        throw err;


    } finally {


        // Close the dedicated database connection
        if (connection) {

            try {

                await connection.end();

            } catch (closeError) {

                console.error(

                    'Project connection closing error:',

                    closeError

                );

            }

        }

    }

}


/* ==========================================
   PROJECT STATUS VALIDATION
========================================== */

// Helper: verify that the selected status belongs to Projects
async function validateProjectStatus(
    connection,
    status_id
) {

    const [rows] = await connection.execute(`

        SELECT status_id

        FROM statuses

        WHERE status_id = ?

          AND status_type = 'Project'

    `, [status_id]);


    if (rows.length === 0) {

        throw businessError(

            400,

            'Invalid project status.'

        );

    }

}


/* ==========================================
   COMPANY-SPECIFIC PROJECT NUMBERING
========================================== */

// Helper: allocate a project code for the selected company
async function allocateProjectCode(
    connection,
    company_id
) {

    /* ==========================================
       STEP 1 — LOCK DESTINATION COMPANY
    ========================================== */

    const [companyRows] = await connection.execute(`

        SELECT
            company_id,
            company_code,
            is_active

        FROM companies

        WHERE company_id = ?

        FOR UPDATE

    `, [company_id]);


    if (companyRows.length === 0) {

        throw businessError(

            404,

            'Selected company not found.'

        );

    }


    const company = companyRows[0];


    // Validate active company
    if (Number(company.is_active) !== 1) {

        throw businessError(

            409,

            'Projects cannot be assigned to an inactive company.'

        );

    }


    /* ==========================================
       STEP 2 — INITIALIZE PROJECT SEQUENCE
    ========================================== */

    // Existing sequence values will not be reset
    await connection.execute(`

        INSERT INTO project_code_sequence (

            company_id,

            last_number

        )

        VALUES (?, 0)

        ON DUPLICATE KEY UPDATE

            last_number = last_number

    `, [company.company_id]);


    /* ==========================================
       STEP 3 — LOCK COMPANY PROJECT SEQUENCE
    ========================================== */

    const [sequenceRows] = await connection.execute(`

        SELECT last_number

        FROM project_code_sequence

        WHERE company_id = ?

        FOR UPDATE

    `, [company.company_id]);


    const nextNumber =

        Number(sequenceRows[0].last_number) + 1;


    /* ==========================================
       STEP 4 — VALIDATE NUMBERING LIMIT
    ========================================== */

    if (nextNumber > 9999) {

        throw businessError(

            409,

            'This company has reached the project numbering limit.'

        );

    }


    /* ==========================================
       STEP 5 — GENERATE PROJECT CODE
    ========================================== */

    const project_code =

        'P' +

        String(nextNumber).padStart(4, '0');


    /* ==========================================
       STEP 6 — UPDATE PROJECT SEQUENCE
    ========================================== */

    await connection.execute(`

        UPDATE project_code_sequence

        SET last_number = ?

        WHERE company_id = ?

    `, [

        nextNumber,

        company.company_id

    ]);


    /* ==========================================
       STEP 7 — RETURN PROJECT NUMBERING
    ========================================== */

    return {

        company_id:
            company.company_id,

        project_code,

        project_reference:

            company.company_code +

            '-' +

            project_code

    };

}


/* ==========================================
   PROJECT LOCKING AND RELATIONSHIP VALIDATION
========================================== */

// Helper: lock and retrieve the current project
async function lockProject(
    connection,
    project_id
) {

    const [rows] = await connection.execute(`

        SELECT
            project_id,
            company_id,
            project_code

        FROM projects

        WHERE project_id = ?

        FOR UPDATE

    `, [project_id]);


    if (rows.length === 0) {

        throw businessError(

            404,

            'Project not found.'

        );

    }


    return rows[0];

}


// Helper: check project relationships using locking reads
async function hasLinkedRecords(
    connection,
    project_id
) {

    const tables = [

        'project_members',

        'project_activities',

        'purchase_orders'

    ];


    for (const table of tables) {

        const [rows] = await connection.execute(`

            SELECT project_id

            FROM ${table}

            WHERE project_id = ?

            LIMIT 1

            FOR UPDATE

        `, [project_id]);


        if (rows.length > 0) {

            return true;

        }

    }


    return false;

}


/* ==========================================
   READ — PROJECT MANAGEMENT MAIN PAGE
========================================== */

router.get('/', async (req, res) => {

    try {

        const options = await loadOptions();

        const result = await findProjects(
            req.query
        );


        return res.render('projects/index', {

            ...result,


            // Active companies for adding projects
            companies:
                options.companies,


            // Project statuses
            statuses:
                options.statuses,


            // Company filter options
            filterCompanies:
                options.filterCompanies.map(c => ({

                    ...c,

                    selected:
                        c.company_id ===
                        result.company_id

                })),


            // Status filter options
            filterStatuses:
                options.statuses.map(s => ({

                    ...s,

                    selected:
                        s.status_id ===
                        result.status_id

                }))

        });


    } catch (err) {

        console.error(
            'Error fetching projects:',
            err
        );


        return res.status(500).send(

            'Unable to retrieve projects.'

        );

    }

});


/* ==========================================
   READ — PAGINATED PROJECT RESULTS
========================================== */

router.get('/list', async (req, res) => {

    try {

        const result = await findProjects(
            req.query
        );


        return res.render(

            'projects/results',

            result

        );


    } catch (err) {

        return sendDatabaseError(

            res,

            err,

            'retrieve'

        );

    }

});


/* ==========================================
   CREATE — ADD A NEW PROJECT
========================================== */

router.post('/', async (req, res) => {

    const project = readProjectForm(
        req.body
    );


    const error = validateProject(
        project
    );


    if (error) {

        return sendError(

            res,

            400,

            error

        );

    }


    try {

        const result = await withTransaction(

            async connection => {


                // Validate Project status
                await validateProjectStatus(

                    connection,

                    project.status_id

                );


                // Allocate company-specific project code
                const numbering =
                    await allocateProjectCode(

                        connection,

                        project.company_id

                    );


                // Generate internal project identifier
                const project_id = randomUUID();


                // Insert project
                await connection.execute(`

                    INSERT INTO projects (

                        project_id,

                        company_id,

                        project_code,

                        project_name,

                        description,

                        location,

                        start_date,

                        end_date,

                        status_id

                    )

                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)

                `, [

                    project_id,

                    numbering.company_id,

                    numbering.project_code,

                    project.project_name,

                    project.description || null,

                    project.location || null,

                    project.start_date || null,

                    project.end_date || null,

                    project.status_id

                ]);


                return numbering;

            }

        );


        return sendSuccess(

            res,

            'Project added successfully! Project Reference: ' +

            result.project_reference

        );


    } catch (err) {

        return sendDatabaseError(

            res,

            err,

            'add'

        );

    }

});


/* ==========================================
   READ — INDIVIDUAL PROJECT DETAILS WORKSPACE

   B4.3.3b — PURCHASE ORDER NAVIGATION
   AND SUPPLIER COMPARISON PERSISTENCE
========================================== */

router.get('/:id/details', async (req, res) => {

    try {

        /* ==========================================
           STEP 1 — RETRIEVE PROJECT INFORMATION
        ========================================== */

        const project = await getProject(
            req.params.id
        );


        if (!project) {

            return res.status(404).send(

                'Project not found.'

            );

        }


        /* ==========================================
           STEP 2 — RESTORE ACTIVE PROJECT TAB
        ========================================== */

        const validTabs = [

            'overview',

            'activities',

            'members',

            'materials',

            'orders'

        ];


        const requestedTab = req.query.tab;


        const activeTab =
            validTabs.includes(requestedTab)

                ? requestedTab

                : 'overview';


        /* ==========================================
           STEP 3 — RESTORE SUPPLIER SELECTION
        ========================================== */

        // Supplier selection should only be restored
        // when the Purchase Orders tab is active.
        //
        // The actual PO ownership and Draft status
        // are validated by the Marketplace route.

        const supplierPO =

            activeTab === 'orders' &&

                poNav.isUUID(req.query.supplier_po)

                ? req.query.supplier_po

                : '';


        /* ==========================================
           STEP 4 — RESTORE SUPPLIER FILTERS
        ========================================== */

        // Convert workspace URL parameters into the
        // standard Marketplace supplier selection options.

        const options = poNav.selectionOptions({

            supplier_status:
                req.query.supplier_status,

            sort:
                req.query.supplier_sort,

            pageSize:
                req.query.supplier_page_size,

            page:
                req.query.supplier_page

        });


        /* ==========================================
           STEP 5 — RESTORE PURCHASE ORDER SEARCH
        ========================================== */

        // After supplier assignment or returning
        // from the Marketplace, preserve the
        // selected Purchase Order search.

        const poKeyword =

            activeTab === 'orders' &&

                typeof req.query.po_q === 'string'

                ? req.query.po_q.slice(0, 150)

                : '';


        /* ==========================================
           STEP 6 — DETERMINE INITIAL PO CONTENT
        ========================================== */

        // If supplier selection exists in the URL:
        // Load the exact supplier comparison page.
        //
        // Otherwise:
        // Load the normal Purchase Orders list.

        const poInitialUrl = supplierPO

            ? poNav.selectionUrl(

                project.project_id,

                supplierPO,

                options

            )

            : poNav.listUrl(

                project.project_id,

                poKeyword

            );


        /* ==========================================
           STEP 7 — RENDER PROJECT WORKSPACE
        ========================================== */

        return res.render('projects/details', {

            ...project,


            // Initial Purchase Orders content URL
            poInitialUrl,


            // Active project tab
            tab_overview:
                activeTab === 'overview',

            tab_activities:
                activeTab === 'activities',

            tab_members:
                activeTab === 'members',

            tab_materials:
                activeTab === 'materials',

            tab_orders:
                activeTab === 'orders'

        });


    } catch (err) {

        console.error(

            'Error fetching project details:',

            err

        );


        return res.status(500).send(

            'Unable to retrieve project details.'

        );

    }

});


/* ==========================================
   READ — PROJECT ROW OR EDIT FORM
========================================== */

router.get('/:id/:view', async (req, res) => {

    const view = req.params.view;


    // Validate requested partial view
    if (!['row', 'edit'].includes(view)) {

        return res.status(404).send(

            'Page not found.'

        );

    }


    try {

        const project = await getProject(
            req.params.id
        );


        if (!project) {

            return sendError(

                res,

                404,

                'Project not found.'

            );

        }


        /* ==========================================
           RETURN NORMAL PROJECT ROW
        ========================================== */

        if (view === 'row') {

            return res.render(

                'projects/row',

                project

            );

        }


        /* ==========================================
           PREPARE PROJECT EDIT FORM
        ========================================== */

        const options = await loadOptions();


        // Retain current company even when inactive
        project.companies = options.filterCompanies

            .filter(c =>

                Number(c.is_active) === 1 ||

                c.company_id === project.company_id

            )

            .map(c => ({

                ...c,

                selected:

                    c.company_id ===
                    project.company_id,

                inactive:

                    Number(c.is_active) !== 1

            }));


        // Project status options
        project.statuses = options.statuses.map(s => ({

            ...s,

            selected:

                s.status_id ===
                project.status_id

        }));


        return res.render(

            'projects/edit',

            project

        );


    } catch (err) {

        return sendDatabaseError(

            res,

            err,

            'retrieve'

        );

    }

});


/* ==========================================
   UPDATE — PROJECT DETAILS
   AND COMPANY ASSIGNMENT
========================================== */

router.put('/:id', async (req, res) => {

    const project = readProjectForm(
        req.body
    );


    const error = validateProject(
        project
    );


    if (error) {

        return sendError(

            res,

            400,

            error

        );

    }


    try {

        const result = await withTransaction(

            async connection => {


                /* ==========================================
                   STEP 1 — LOCK EXISTING PROJECT
                ========================================== */

                const current = await lockProject(

                    connection,

                    req.params.id

                );


                /* ==========================================
                   STEP 2 — VALIDATE PROJECT STATUS
                ========================================== */

                await validateProjectStatus(

                    connection,

                    project.status_id

                );


                /* ==========================================
                   STEP 3 — CHECK COMPANY CHANGE
                ========================================== */

                const companyChanged =

                    current.company_id.toLowerCase() !==

                    project.company_id.toLowerCase();


                let company_id =
                    current.company_id;

                let project_code =
                    current.project_code;

                let project_reference = null;


                /* ==========================================
                   STEP 4 — HANDLE COMPANY REASSIGNMENT
                ========================================== */

                if (companyChanged) {


                    // Prevent changing companies when
                    // the project has linked records.

                    const linked =
                        await hasLinkedRecords(

                            connection,

                            current.project_id

                        );


                    if (linked) {

                        throw businessError(

                            409,

                            'The project company cannot be changed because this project already has related members, activities or purchase orders.'

                        );

                    }


                    // Allocate destination company's
                    // next available project code.

                    const numbering =
                        await allocateProjectCode(

                            connection,

                            project.company_id

                        );


                    company_id =
                        numbering.company_id;


                    project_code =
                        numbering.project_code;


                    project_reference =
                        numbering.project_reference;

                }


                /* ==========================================
                   STEP 5 — UPDATE PROJECT INFORMATION
                ========================================== */

                // Preserve the internal project UUID.

                await connection.execute(`

                    UPDATE projects

                    SET

                        company_id = ?,

                        project_code = ?,

                        project_name = ?,

                        description = ?,

                        location = ?,

                        start_date = ?,

                        end_date = ?,

                        status_id = ?

                    WHERE project_id = ?

                `, [

                    company_id,

                    project_code,

                    project.project_name,

                    project.description || null,

                    project.location || null,

                    project.start_date || null,

                    project.end_date || null,

                    project.status_id,

                    current.project_id

                ]);


                /* ==========================================
                   STEP 6 — RETURN UPDATE RESULT
                ========================================== */

                return {

                    companyChanged,

                    project_reference

                };

            }

        );


        /* ==========================================
           STEP 7 — DISPLAY SUCCESS NOTIFICATION
        ========================================== */

        if (result.companyChanged) {

            return sendSuccess(

                res,

                'Project updated successfully! New Project Reference: ' +

                result.project_reference

            );

        }


        return sendSuccess(

            res,

            'Project updated successfully!'

        );


    } catch (err) {

        return sendDatabaseError(

            res,

            err,

            'update'

        );

    }

});


/* ==========================================
   DELETE — PROJECT WITHOUT LINKED RECORDS
========================================== */

router.delete('/:id', async (req, res) => {

    try {

        await withTransaction(

            async connection => {


                /* ==========================================
                   STEP 1 — LOCK EXISTING PROJECT
                ========================================== */

                const project = await lockProject(

                    connection,

                    req.params.id

                );


                /* ==========================================
                   STEP 2 — VALIDATE PROJECT RELATIONSHIPS
                ========================================== */

                const linked = await hasLinkedRecords(

                    connection,

                    project.project_id

                );


                if (linked) {

                    throw businessError(

                        409,

                        'This project has related records. Please change its status to Cancelled instead.'

                    );

                }


                /* ==========================================
                   STEP 3 — DELETE PROJECT
                ========================================== */

                await connection.execute(`

                    DELETE FROM projects

                    WHERE project_id = ?

                `, [project.project_id]);


                // Do not decrease or delete
                // the project numbering sequence.

            }

        );


        /* ==========================================
           STEP 4 — DISPLAY SUCCESS NOTIFICATION
        ========================================== */

        return sendSuccess(

            res,

            'Project deleted successfully!'

        );


    } catch (err) {

        return sendDatabaseError(

            res,

            err,

            'delete'

        );

    }

});


module.exports = router;