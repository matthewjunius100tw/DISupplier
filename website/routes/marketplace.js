const express = require("express");
const router = express.Router();

const {
    requireProjectAccess
} = require('../utils/project-access');

const poNav = require("../services/po-workspace-navigation");


/* ==========================================
   SHARED MARKETPLACE HELPERS
========================================== */

function marketplaceQuery(sql, params = []) {
  return new Promise((resolve, reject) => {
    router.connection.query(sql, params, (err, results) => {
      if (err) return reject(err);
      resolve(results);
    });
  });
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString("en-US");
}

function formatQuantity(value) {
  if (value === null || value === undefined) return "N/A";

  return Number(value).toLocaleString("en-US", {
    maximumFractionDigits: 3
  });
}

function formatPrice(value) {
  if (value === null || value === undefined) return "N/A";

  return Number(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function buildMarketplaceUrl(base, params) {
  const query = new URLSearchParams();

  Object.entries(params).forEach(([key, value]) => {
    if (
      value !== null &&
      value !== undefined &&
      value !== ""
    ) {
      query.set(key, String(value));
    }
  });

  return base + (query.toString() ? "?" + query.toString() : "");
}

function getMarketplacePageSize(value) {
  const size = Number(value);
  return [25, 50, 100].includes(size) ? size : 25;
}

function getRequestedPage(value) {
  const page = Number(value);

  return Number.isSafeInteger(page) && page > 0
    ? page
    : 1;
}

function buildMarketplacePagination(page, totalPages, urlBuilder) {
  const start = Math.max(
    1,
    Math.min(page - 2, totalPages - 4)
  );

  const end = Math.min(totalPages, start + 4);
  const pages = [];

  for (let i = start; i <= end; i++) {
    pages.push({
      number: i,
      url: urlBuilder(i),
      active: i === page
    });
  }

  return {
    pages,
    firstUrl: urlBuilder(1),
    previousUrl: urlBuilder(Math.max(1, page - 1)),
    nextUrl: urlBuilder(Math.min(totalPages, page + 1)),
    lastUrl: urlBuilder(totalPages),
    hasPrevious: page > 1,
    hasNext: page < totalPages
  };
}

function preparePagination(totalRecords, pageSize, requestedPage) {
  const totalPages = Math.max(
    1,
    Math.ceil(totalRecords / pageSize)
  );

  const page = Math.min(requestedPage, totalPages);
  const offset = (page - 1) * pageSize;

  return {
    page,
    totalPages,
    offset
  };
}

function preparePageSizes(pageSize) {
  return [25, 50, 100].map(size => ({
    value: size,
    selected: size === pageSize
  }));
}

function prepareSortOptions(options, sort) {
  return options.map(option => ({
    ...option,
    selected: option.value === sort
  }));
}

function prepareRecordInformation(totalRecords, pageSize, pagination) {
  return {
    totalRecords,
    totalRecordsDisplay: formatNumber(totalRecords),
    totalPages: pagination.totalPages,
    currentPage: pagination.page,
    startRecord:
      totalRecords === 0 ? 0 : pagination.offset + 1,
    endRecord:
      Math.min(
        pagination.offset + pageSize,
        totalRecords
      )
  };
}

function marketplaceError(res, error, context, message) {
  console.error(context, error);

  return res.status(500).send(
    '<div class="alert alert-danger">' +
    message +
    '</div>'
  );
}


// Shared supplier sorting options.
const SUPPLIER_SORT_OPTIONS = [
  { value: "price_asc", label: "Lowest Price" },
  { value: "price_desc", label: "Highest Price" },
  { value: "quantity_desc", label: "Highest Stock" },
  { value: "supplier", label: "Supplier Name" }
];

const SUPPLIER_SORT_CLAUSES = {
  price_asc: `
        CASE WHEN sm.unit_price IS NULL
            THEN 1 ELSE 0 END ASC,
        sm.unit_price ASC,
        s.supplier_name ASC
    `,

  price_desc: `
        CASE WHEN sm.unit_price IS NULL
            THEN 1 ELSE 0 END ASC,
        sm.unit_price DESC,
        s.supplier_name ASC
    `,

  quantity_desc: `
        CASE WHEN sm.available_quantity IS NULL
            THEN 1 ELSE 0 END ASC,
        sm.available_quantity DESC,
        s.supplier_name ASC
    `,

  supplier: "s.supplier_name ASC"
};


/* ==========================================
   MARKETPLACE MAIN PAGE
========================================== */

router.get("/", async (req, res) => {
  try {
    const rows = await marketplaceQuery(`
            SELECT
                COUNT(DISTINCT sm.material_id) AS total_materials,
                COUNT(DISTINCT sm.supplier_id) AS total_suppliers,
                COUNT(*) AS total_listings,

                SUM(
                    CASE
                        WHEN sm.is_available = 1
                         AND sm.available_quantity > 0
                         AND sm.unit_price IS NOT NULL
                        THEN 1 ELSE 0
                    END
                ) AS available_listings

            FROM supplier_materials sm

            INNER JOIN materials m
                ON sm.material_id = m.material_id

            INNER JOIN suppliers s
                ON sm.supplier_id = s.supplier_id

            WHERE m.is_active = 1
              AND s.is_active = 1
        `);

    const data = rows[0];

    return res.render("marketplace/index", {
      stats: {
        total_materials:
          formatNumber(data.total_materials),

        total_suppliers:
          formatNumber(data.total_suppliers),

        total_listings:
          formatNumber(data.total_listings),

        available_listings:
          formatNumber(data.available_listings)
      }
    });

  } catch (error) {
    return marketplaceError(
      res,
      error,
      "Marketplace error:",
      "Failed to load Marketplace."
    );
  }
});


/* ==========================================
   M2A — BROWSE MATERIALS
========================================== */

router.get("/materials", async (req, res) => {
  try {
    const search = String(req.query.search || "")
      .trim()
      .slice(0, 150);

    const categoryId = String(req.query.category || "")
      .trim()
      .slice(0, 36);

    const sort = ["name", "price", "suppliers"].includes(
      req.query.sort
    ) ? req.query.sort : "name";

    const pageSize = getMarketplacePageSize(
      req.query.pageSize
    );

    const requestedPage = getRequestedPage(
      req.query.page
    );

    const conditions = [
      "m.is_active = 1",
      "s.is_active = 1",
      "sm.is_available = 1",
      "sm.available_quantity > 0",
      "sm.unit_price IS NOT NULL"
    ];

    const params = [];

    if (search) {
      conditions.push(
        "(m.material_name LIKE ? OR m.material_id LIKE ?)"
      );

      params.push(`%${search}%`, `%${search}%`);
    }

    if (categoryId) {
      conditions.push("m.category_id = ?");
      params.push(categoryId);
    }

    const whereClause = conditions.join(" AND ");


    // Count unique materials.
    const countRows = await marketplaceQuery(`
            SELECT COUNT(*) AS total

            FROM (
                SELECT m.material_id

                FROM materials m

                INNER JOIN supplier_materials sm
                    ON sm.material_id = m.material_id

                INNER JOIN suppliers s
                    ON sm.supplier_id = s.supplier_id

                WHERE ${whereClause}

                GROUP BY m.material_id

            ) AS grouped_materials
        `, params);

    const totalRecords = Number(countRows[0].total);

    const pagination = preparePagination(
      totalRecords,
      pageSize,
      requestedPage
    );

    const sortClauses = {
      name: "m.material_name ASC, m.material_id ASC",
      price: "starting_price ASC, m.material_name ASC",
      suppliers: "supplier_count DESC, m.material_name ASC"
    };


    // Retrieve materials and their starting prices.
    const materials = await marketplaceQuery(`
            SELECT
                m.material_id,
                m.material_name,
                m.specification,
                m.unit,
                mc.category_name,

                COUNT(DISTINCT sm.supplier_id)
                    AS supplier_count,

                MIN(sm.unit_price)
                    AS starting_price

            FROM materials m

            INNER JOIN supplier_materials sm
                ON sm.material_id = m.material_id

            INNER JOIN suppliers s
                ON sm.supplier_id = s.supplier_id

            INNER JOIN material_categories mc
                ON m.category_id = mc.category_id

            WHERE ${whereClause}

            GROUP BY
                m.material_id,
                m.material_name,
                m.specification,
                m.unit,
                mc.category_name

            ORDER BY ${sortClauses[sort]}

            LIMIT ? OFFSET ?
        `, [
      ...params,
      pageSize,
      pagination.offset
    ]);

    const categories = await marketplaceQuery(`
            SELECT category_id, category_name
            FROM material_categories
            ORDER BY category_name ASC
        `);

    const urlBuilder = page =>
      buildMarketplaceUrl("/marketplace/materials", {
        search,
        category: categoryId,
        sort,
        pageSize,
        page
      });

    return res.render("marketplace/materials", {
      materials: materials.map(m => ({
        ...m,
        starting_price_display:
          formatPrice(m.starting_price),

        supplier_count_display:
          formatNumber(m.supplier_count),

        specification_display:
          m.specification || "No specification provided"
      })),

      categories: categories.map(c => ({
        ...c,
        selected: c.category_id === categoryId
      })),

      pageSizes: preparePageSizes(pageSize),

      sortOptions: prepareSortOptions([
        { value: "name", label: "Material Name" },
        { value: "price", label: "Lowest Starting Price" },
        { value: "suppliers", label: "Most Suppliers" }
      ], sort),

      search,
      categoryId,
      sort,
      pageSize,

      hasMaterials: totalRecords > 0,

      ...prepareRecordInformation(
        totalRecords,
        pageSize,
        pagination
      ),

      ...buildMarketplacePagination(
        pagination.page,
        pagination.totalPages,
        urlBuilder
      )
    });

  } catch (error) {
    return marketplaceError(
      res,
      error,
      "Marketplace Browse Materials Error:",
      "Failed to load Marketplace materials."
    );
  }
});


/* ==========================================
   M2B — MATERIAL SUPPLIER COMPARISON
========================================== */

router.get("/materials/:material_id", async (req, res) => {
  try {
    const materialId = req.params.material_id;

    const fromSupplier = String(
      req.query.fromSupplier || ""
    ).trim();

    const sort = Object.keys(
      SUPPLIER_SORT_CLAUSES
    ).includes(req.query.sort)
      ? req.query.sort
      : "price_asc";

    const pageSize = getMarketplacePageSize(
      req.query.pageSize
    );

    const requestedPage = getRequestedPage(
      req.query.page
    );


    // Retrieve the selected material.
    const materialRows = await marketplaceQuery(`
            SELECT
                m.material_id,
                m.material_name,
                m.specification,
                m.unit,
                mc.category_name

            FROM materials m

            INNER JOIN material_categories mc
                ON m.category_id = mc.category_id

            WHERE m.material_id = ?
              AND m.is_active = 1

            LIMIT 1
        `, [materialId]);

    if (!materialRows.length) {
      return res.status(404).send(
        '<div class="alert alert-warning">' +
        'Material not found or inactive.' +
        '</div>'
      );
    }

    const material = materialRows[0];


    // Preserve return navigation from Supplier Storefront.
    let backUrl = "/marketplace/materials";
    let backLabel = "Back to Materials";
    let backToStorefront = false;

    if (fromSupplier) {
      const sourceRows = await marketplaceQuery(`
                SELECT s.supplier_id

                FROM suppliers s

                INNER JOIN supplier_materials sm
                    ON s.supplier_id = sm.supplier_id

                WHERE s.supplier_id = ?
                  AND sm.material_id = ?
                  AND s.is_active = 1

                LIMIT 1
            `, [
        fromSupplier,
        materialId
      ]);

      if (sourceRows.length > 0) {
        backUrl =
          "/marketplace/suppliers/" +
          encodeURIComponent(fromSupplier);

        backLabel = "Back to Supplier Storefront";
        backToStorefront = true;
      }
    }


    // Count active suppliers.
    const countRows = await marketplaceQuery(`
            SELECT COUNT(*) AS total

            FROM supplier_materials sm

            INNER JOIN suppliers s
                ON sm.supplier_id = s.supplier_id

            WHERE sm.material_id = ?
              AND s.is_active = 1
        `, [materialId]);

    const totalRecords = Number(countRows[0].total);

    const pagination = preparePagination(
      totalRecords,
      pageSize,
      requestedPage
    );


    // Retrieve supplier listings.
    const suppliers = await marketplaceQuery(`
            SELECT
                sm.supplier_material_id,
                sm.supplier_id,
                sm.unit_price,
                sm.available_quantity,
                sm.is_available,

                s.supplier_name,
                s.email,
                s.phone,
                s.address,
                s.website

            FROM supplier_materials sm

            INNER JOIN suppliers s
                ON sm.supplier_id = s.supplier_id

            WHERE sm.material_id = ?
              AND s.is_active = 1

            ORDER BY
                ${SUPPLIER_SORT_CLAUSES[sort]},
                sm.supplier_material_id ASC

            LIMIT ? OFFSET ?
        `, [
      materialId,
      pageSize,
      pagination.offset
    ]);


    // Summary remains independent of pagination.
    const summaryRows = await marketplaceQuery(`
            SELECT
                MIN(sm.unit_price) AS lowest_price,
                COUNT(*) AS available_suppliers

            FROM supplier_materials sm

            INNER JOIN suppliers s
                ON sm.supplier_id = s.supplier_id

            WHERE sm.material_id = ?
              AND s.is_active = 1
              AND sm.is_available = 1
              AND sm.available_quantity > 0
              AND sm.unit_price IS NOT NULL
        `, [materialId]);

    const summary = summaryRows[0];

    const formattedSuppliers = suppliers.map(s => {
      const isAvailable =
        Number(s.is_available) === 1 &&
        Number(s.available_quantity) > 0 &&
        s.unit_price !== null;

      let statusLabel = "Unavailable";
      let statusClass = "bg-secondary";

      if (isAvailable) {
        statusLabel = "Available";
        statusClass = "bg-success";

      } else if (
        Number(s.is_available) === 1 &&
        Number(s.available_quantity) === 0
      ) {
        statusLabel = "Out of Stock";
        statusClass = "bg-warning text-dark";

      } else if (
        s.is_available === null ||
        s.available_quantity === null
      ) {
        statusLabel = "Unconfirmed";
      }

      return {
        ...s,
        unit_price_display: formatPrice(s.unit_price),
        quantity_display: formatQuantity(s.available_quantity),
        statusLabel,
        statusClass,
        isAvailable
      };
    });

    const baseUrl =
      "/marketplace/materials/" +
      encodeURIComponent(materialId);

    const urlBuilder = page =>
      buildMarketplaceUrl(baseUrl, {
        sort,
        pageSize,
        page,
        fromSupplier:
          backToStorefront ? fromSupplier : ""
      });

    return res.render("marketplace/material-details", {
      backUrl,
      backLabel,
      backToStorefront,

      fromSupplier:
        backToStorefront ? fromSupplier : "",

      material: {
        ...material,
        specification_display:
          material.specification ||
          "No specification provided"
      },

      suppliers: formattedSuppliers,

      sortOptions: prepareSortOptions(
        SUPPLIER_SORT_OPTIONS,
        sort
      ),

      pageSizes: preparePageSizes(pageSize),

      sort,
      pageSize,

      availableSuppliersDisplay:
        formatNumber(summary.available_suppliers),

      lowestPriceDisplay:
        formatPrice(summary.lowest_price),

      hasSuppliers: totalRecords > 0,

      ...prepareRecordInformation(
        totalRecords,
        pageSize,
        pagination
      ),

      ...buildMarketplacePagination(
        pagination.page,
        pagination.totalPages,
        urlBuilder
      )
    });

  } catch (error) {
    return marketplaceError(
      res,
      error,
      "Marketplace Comparison Error:",
      "Failed to load supplier comparison."
    );
  }
});


/* ==========================================
   M3A — BROWSE SUPPLIERS
========================================== */

router.get("/suppliers", async (req, res) => {
  try {
    const search = String(req.query.search || "")
      .trim()
      .slice(0, 150);

    const sort = ["name", "materials"].includes(
      req.query.sort
    ) ? req.query.sort : "name";

    const pageSize = getMarketplacePageSize(
      req.query.pageSize
    );

    const requestedPage = getRequestedPage(
      req.query.page
    );

    const conditions = ["s.is_active = 1"];
    const params = [];

    if (search) {
      conditions.push(`
                (
                    s.supplier_name LIKE ?
                    OR s.supplier_id LIKE ?
                )
            `);

      params.push(`%${search}%`, `%${search}%`);
    }

    const whereClause = conditions.join(" AND ");


    // Count suppliers with active material listings.
    const countRows = await marketplaceQuery(`
            SELECT COUNT(*) AS total

            FROM suppliers s

            WHERE ${whereClause}

              AND EXISTS (
                SELECT 1

                FROM supplier_materials sm

                INNER JOIN materials m
                    ON sm.material_id = m.material_id

                WHERE sm.supplier_id = s.supplier_id
                  AND m.is_active = 1
              )
        `, params);

    const totalRecords = Number(countRows[0].total);

    const pagination = preparePagination(
      totalRecords,
      pageSize,
      requestedPage
    );

    const sortClauses = {
      name: "s.supplier_name ASC, s.supplier_id ASC",
      materials: "total_materials DESC, s.supplier_name ASC"
    };


    // Aggregate supplier material listings.
    const suppliers = await marketplaceQuery(`
            SELECT
                s.supplier_id,
                s.supplier_name,
                s.address,
                s.website,

                COUNT(DISTINCT sm.material_id)
                    AS total_materials,

                COUNT(DISTINCT CASE
                    WHEN sm.is_available = 1
                     AND sm.available_quantity > 0
                     AND sm.unit_price IS NOT NULL
                    THEN sm.material_id
                    ELSE NULL
                END) AS available_materials

            FROM suppliers s

            INNER JOIN supplier_materials sm
                ON s.supplier_id = sm.supplier_id

            INNER JOIN materials m
                ON sm.material_id = m.material_id

            WHERE ${whereClause}
              AND m.is_active = 1

            GROUP BY
                s.supplier_id,
                s.supplier_name,
                s.address,
                s.website

            ORDER BY ${sortClauses[sort]}

            LIMIT ? OFFSET ?
        `, [
      ...params,
      pageSize,
      pagination.offset
    ]);

    const urlBuilder = page =>
      buildMarketplaceUrl("/marketplace/suppliers", {
        search,
        sort,
        pageSize,
        page
      });

    return res.render("marketplace/suppliers", {
      suppliers: suppliers.map(s => ({
        ...s,

        total_materials_display:
          formatNumber(s.total_materials),

        available_materials_display:
          formatNumber(s.available_materials),

        address_display:
          s.address || "Address not provided"
      })),

      search,
      sort,
      pageSize,

      sortOptions: prepareSortOptions([
        { value: "name", label: "Supplier Name" },
        { value: "materials", label: "Most Materials" }
      ], sort),

      pageSizes: preparePageSizes(pageSize),

      hasSuppliers: totalRecords > 0,

      ...prepareRecordInformation(
        totalRecords,
        pageSize,
        pagination
      ),

      ...buildMarketplacePagination(
        pagination.page,
        pagination.totalPages,
        urlBuilder
      )
    });

  } catch (error) {
    return marketplaceError(
      res,
      error,
      "Marketplace Browse Suppliers Error:",
      "Failed to load Marketplace suppliers."
    );
  }
});


/* ==========================================
   M3B — SUPPLIER STOREFRONT
========================================== */

router.get("/suppliers/:supplier_id", async (req, res) => {
  try {
    const supplierId = req.params.supplier_id;

    const search = String(req.query.search || "")
      .trim()
      .slice(0, 150);

    const categoryId = String(req.query.category || "")
      .trim()
      .slice(0, 36);

    const sort = [
      "name",
      "price_asc",
      "price_desc",
      "quantity_desc"
    ].includes(req.query.sort)
      ? req.query.sort
      : "name";

    const pageSize = getMarketplacePageSize(
      req.query.pageSize
    );

    const requestedPage = getRequestedPage(
      req.query.page
    );


    // Retrieve the selected active supplier.
    const supplierRows = await marketplaceQuery(`
            SELECT
                supplier_id,
                supplier_name,
                email,
                phone,
                address,
                website

            FROM suppliers

            WHERE supplier_id = ?
              AND is_active = 1

            LIMIT 1
        `, [supplierId]);

    if (!supplierRows.length) {
      return res.status(404).send(
        '<div class="alert alert-warning">' +
        'Supplier not found or inactive.' +
        '</div>'
      );
    }

    const supplier = supplierRows[0];


    // Retrieve categories offered by this supplier.
    const categories = await marketplaceQuery(`
            SELECT DISTINCT
                mc.category_id,
                mc.category_name

            FROM supplier_materials sm

            INNER JOIN materials m
                ON sm.material_id = m.material_id

            INNER JOIN material_categories mc
                ON m.category_id = mc.category_id

            WHERE sm.supplier_id = ?
              AND m.is_active = 1

            ORDER BY mc.category_name ASC
        `, [supplierId]);


    // Build material filters.
    const conditions = [
      "sm.supplier_id = ?",
      "m.is_active = 1"
    ];

    const params = [supplierId];

    if (search) {
      conditions.push(`
                (
                    m.material_name LIKE ?
                    OR m.material_id LIKE ?
                    OR mc.category_name LIKE ?
                )
            `);

      params.push(
        `%${search}%`,
        `%${search}%`,
        `%${search}%`
      );
    }

    if (categoryId) {
      conditions.push("m.category_id = ?");
      params.push(categoryId);
    }

    const whereClause = conditions.join(" AND ");


    // Count matching materials.
    const countRows = await marketplaceQuery(`
            SELECT COUNT(*) AS total

            FROM supplier_materials sm

            INNER JOIN materials m
                ON sm.material_id = m.material_id

            INNER JOIN material_categories mc
                ON m.category_id = mc.category_id

            WHERE ${whereClause}
        `, params);

    const totalRecords = Number(countRows[0].total);

    const pagination = preparePagination(
      totalRecords,
      pageSize,
      requestedPage
    );

    const sortClauses = {
      name: `
                m.material_name ASC,
                m.material_id ASC
            `,

      price_asc: `
                CASE WHEN sm.unit_price IS NULL
                    THEN 1 ELSE 0 END ASC,
                sm.unit_price ASC,
                m.material_name ASC
            `,

      price_desc: `
                CASE WHEN sm.unit_price IS NULL
                    THEN 1 ELSE 0 END ASC,
                sm.unit_price DESC,
                m.material_name ASC
            `,

      quantity_desc: `
                CASE WHEN sm.available_quantity IS NULL
                    THEN 1 ELSE 0 END ASC,
                sm.available_quantity DESC,
                m.material_name ASC
            `
    };


    // Retrieve current supplier-specific listings.
    const materials = await marketplaceQuery(`
            SELECT
                sm.supplier_material_id,
                sm.material_id,
                sm.unit_price,
                sm.available_quantity,
                sm.is_available,

                m.material_name,
                m.specification,
                m.unit,
                mc.category_name

            FROM supplier_materials sm

            INNER JOIN materials m
                ON sm.material_id = m.material_id

            INNER JOIN material_categories mc
                ON m.category_id = mc.category_id

            WHERE ${whereClause}

            ORDER BY ${sortClauses[sort]}

            LIMIT ? OFFSET ?
        `, [
      ...params,
      pageSize,
      pagination.offset
    ]);


    // Storefront summary is independent of filters.
    const summaryRows = await marketplaceQuery(`
            SELECT
                COUNT(*) AS total_materials,

                SUM(
                    CASE
                        WHEN sm.is_available = 1
                         AND sm.available_quantity > 0
                         AND sm.unit_price IS NOT NULL
                        THEN 1 ELSE 0
                    END
                ) AS available_materials

            FROM supplier_materials sm

            INNER JOIN materials m
                ON sm.material_id = m.material_id

            WHERE sm.supplier_id = ?
              AND m.is_active = 1
        `, [supplierId]);

    const summary = summaryRows[0];


    // Format material availability.
    const formattedMaterials = materials.map(m => {
      const isAvailable =
        Number(m.is_available) === 1 &&
        m.available_quantity !== null &&
        Number(m.available_quantity) > 0 &&
        m.unit_price !== null;

      let statusLabel = "Unavailable";
      let statusClass = "bg-secondary";

      if (isAvailable) {
        statusLabel = "Available";
        statusClass = "bg-success";

      } else if (
        Number(m.is_available) === 1 &&
        m.available_quantity !== null &&
        Number(m.available_quantity) === 0
      ) {
        statusLabel = "Out of Stock";
        statusClass = "bg-warning text-dark";

      } else if (
        m.is_available === null ||
        m.available_quantity === null ||
        m.unit_price === null
      ) {
        statusLabel = "Unconfirmed";
      }

      return {
        ...m,

        price_display:
          formatPrice(m.unit_price),

        quantity_display:
          formatQuantity(m.available_quantity),

        specification_display:
          m.specification ||
          "No specification provided",

        statusLabel,
        statusClass,
        isAvailable
      };
    });

    const baseUrl =
      "/marketplace/suppliers/" +
      encodeURIComponent(supplierId);

    const urlBuilder = page =>
      buildMarketplaceUrl(baseUrl, {
        search,
        category: categoryId,
        sort,
        pageSize,
        page
      });

    return res.render("marketplace/supplier-details", {
      categories: categories.map(c => ({
        ...c,
        selected: c.category_id === categoryId
      })),

      categoryId,

      supplier: {
        ...supplier,
        email_display: supplier.email || "Not provided",
        phone_display: supplier.phone || "Not provided",
        address_display: supplier.address || "Not provided",
        website_display: supplier.website || "Not provided"
      },

      materials: formattedMaterials,

      summary: {
        total_materials:
          formatNumber(summary.total_materials),

        available_materials:
          formatNumber(summary.available_materials)
      },

      search,
      sort,
      pageSize,

      sortOptions: prepareSortOptions([
        { value: "name", label: "Material Name" },
        { value: "price_asc", label: "Lowest Price" },
        { value: "price_desc", label: "Highest Price" },
        { value: "quantity_desc", label: "Highest Stock" }
      ], sort),

      pageSizes: preparePageSizes(pageSize),

      hasMaterials: totalRecords > 0,

      ...prepareRecordInformation(
        totalRecords,
        pageSize,
        pagination
      ),

      ...buildMarketplacePagination(
        pagination.page,
        pagination.totalPages,
        urlBuilder
      )
    });

  } catch (error) {
    return marketplaceError(
      res,
      error,
      "Marketplace Supplier Storefront Error:",
      "Failed to load supplier storefront."
    );
  }
});


/* ==========================================
   B4.3 — PURCHASE ORDER SUPPLIER SELECTION

   B4.4 REVISION:
   Detect price changes and permit supplier
   reselection only for Draft Purchase Orders.
========================================== */

router.get(
  "/purchase-orders/:projectId/:poId",
  requireProjectAccess,
  async (req, res) => {
    const projectId = req.params.projectId;
    const poId = req.params.poId;

    const options = poNav.selectionOptions(req.query);

    const {
      status,
      sort,
      pageSize
    } = options;

    let backUrl = poNav.listUrl(
      projectId,
      "",
      true
    );

    const renderError = message =>
      res.render("marketplace/po-supplier-selection", {
        layout: false,
        errorMessage: message,
        backUrl
      });


    // Validate internal identifiers.
    if (
      !poNav.isUUID(projectId) ||
      !poNav.isUUID(poId)
    ) {
      return res.status(400).send(
        "Invalid Project or Purchase Order ID."
      );
    }


    // Direct browser navigation loads the full workspace.
    if (!req.get("HX-Request")) {
      return res.redirect(
        poNav.workspaceUrl(
          projectId,
          poId,
          options
        )
      );
    }


    try {

      /* ==========================================
         STEP 1 — RETRIEVE PURCHASE ORDER CONTEXT
      ========================================== */

      const contextRows = await marketplaceQuery(`
                SELECT
                    po.purchase_order_id,
                    po.po_number,
                    po.project_id,
                    po.supplier_id,

                    st.status_name,
                    st.status_type,

                    poi.po_item_id,
                    poi.requirement_id,
                    poi.supplier_material_id,
                    poi.ordered_quantity,

                    poi.agreed_unit_price,

                    pmr.material_id,
                    pmr.required_quantity,

                    DATE_FORMAT(
                        pmr.required_date,
                        '%d/%m/%Y'
                    ) AS required_date_display,

                    (
                        pa.project_id = po.project_id
                    ) AS requirement_in_project,

                    (
                        poi.ordered_quantity =
                        pmr.required_quantity
                    ) AS quantity_matches,

                    m.material_name,
                    m.specification,
                    m.unit,
                    m.is_active AS material_is_active,

                    mc.category_name

                FROM purchase_orders po

                INNER JOIN statuses st
                    ON po.status_id = st.status_id

                LEFT JOIN purchase_order_items poi
                    ON po.purchase_order_id =
                       poi.purchase_order_id

                LEFT JOIN project_materials_requirements pmr
                    ON poi.requirement_id =
                       pmr.requirement_id

                LEFT JOIN project_activities pa
                    ON pmr.activity_id = pa.activity_id

                LEFT JOIN materials m
                    ON pmr.material_id = m.material_id

                LEFT JOIN material_categories mc
                    ON m.category_id = mc.category_id

                WHERE po.purchase_order_id = ?
                  AND po.project_id = ?
            `, [
        poId,
        projectId
      ]);

      if (!contextRows.length) {
        return renderError(
          "Purchase Order not found in this project."
        );
      }

      const order = contextRows[0];

      backUrl = poNav.listUrl(
        projectId,
        order.po_number,
        true
      );


      /* ==========================================
         STEP 2 — VALIDATE DRAFT STATUS
      ========================================== */

      // Issued and Confirmed POs cannot reopen
      // the supplier selection interface.
      if (
        order.status_type !== "Purchase Order" ||
        order.status_name !== "Draft"
      ) {
        res.set(
          "HX-Replace-Url",
          poNav.workspaceUrl(
            projectId,
            "",
            null,
            order.po_number
          )
        );

        return renderError(
          "Supplier and agreed price are locked. " +
          "Only Draft Purchase Orders can select suppliers."
        );
      }

      if (
        contextRows.length !== 1 ||
        !order.po_item_id ||
        !order.requirement_id
      ) {
        return renderError(
          "This Purchase Order must contain exactly " +
          "one valid material requirement."
        );
      }

      if (
        Number(order.requirement_in_project) !== 1
      ) {
        return renderError(
          "The material requirement does not belong to this project."
        );
      }

      if (
        !order.material_id ||
        Number(order.material_is_active) !== 1
      ) {
        return renderError(
          "The required material is inactive or unavailable."
        );
      }

      if (
        Number(order.ordered_quantity) <= 0 ||
        Number(order.quantity_matches) !== 1
      ) {
        return renderError(
          "The Purchase Order quantity does not match " +
          "the original requirement."
        );
      }

      const materialId = order.material_id;
      const orderedQuantity = String(order.ordered_quantity);


      /* ==========================================
         STEP 3 — SUPPLIER ELIGIBILITY
      ========================================== */

      const eligibilitySQL = `
                sm.is_available = 1

                AND sm.available_quantity >=
                    CAST(? AS DECIMAL(15,3))

                AND sm.unit_price IS NOT NULL

                AND sm.unit_price >= 0
            `;


      /* ==========================================
         STEP 4 — SUPPLIER SUMMARY
      ========================================== */

      // Summary is calculated across all active
      // suppliers, independently of the status filter.
      const summaryRows = await marketplaceQuery(`
                SELECT
                    COUNT(*) AS total_suppliers,

                    COALESCE(
                        SUM(
                            CASE
                                WHEN ${eligibilitySQL}
                                THEN 1 ELSE 0
                            END
                        ),
                        0
                    ) AS eligible_suppliers,

                    MIN(
                        CASE
                            WHEN ${eligibilitySQL}
                            THEN sm.unit_price
                            ELSE NULL
                        END
                    ) AS lowest_eligible_price

                FROM supplier_materials sm

                INNER JOIN suppliers s
                    ON sm.supplier_id = s.supplier_id

                WHERE sm.material_id = ?
                  AND s.is_active = 1
            `, [
        orderedQuantity,
        orderedQuantity,
        materialId
      ]);

      const summary = summaryRows[0];

      const totalSuppliers = Number(
        summary.total_suppliers
      );

      const eligibleSuppliers = Number(
        summary.eligible_suppliers
      );

      const totalRecords =
        status === "eligible"

          ? eligibleSuppliers

          : status === "ineligible"

            ? totalSuppliers - eligibleSuppliers

            : totalSuppliers;


      /* ==========================================
         STEP 5 — SUPPLIER STATUS FILTER
      ========================================== */

      const filterSQL = status === "all"

        ? ""

        : `
                    AND (
                        CASE
                            WHEN ${eligibilitySQL}
                            THEN 1 ELSE 0
                        END
                    ) = ${status === "eligible" ? 1 : 0}
                `;

      const filterParams = status === "all"
        ? []
        : [orderedQuantity];

      const pagination = preparePagination(
        totalRecords,
        pageSize,
        options.page
      );


      /* ==========================================
         STEP 6 — RETRIEVE SUPPLIERS

         Compare current listed price with
         the saved Draft agreed unit price.
      ========================================== */

      const supplierRows = await marketplaceQuery(`
                SELECT
                    sm.supplier_material_id,
                    sm.supplier_id,
                    sm.unit_price,
                    sm.available_quantity,
                    sm.is_available,

                    s.supplier_name,
                    s.email,
                    s.phone,
                    s.address,
                    s.website,

                    CASE
                        WHEN ${eligibilitySQL}
                        THEN 1 ELSE 0
                    END AS eligible,

                    CASE
                        WHEN sm.unit_price =
                            CAST(? AS DECIMAL(15,2))
                        THEN 1 ELSE 0
                    END AS agreed_price_matches,

                    FORMAT(
                        sm.unit_price,
                        2,
                        'en_US'
                    ) AS unit_price_display,

                    FORMAT(
                        sm.unit_price *
                        CAST(? AS DECIMAL(15,3)),
                        2,
                        'en_US'
                    ) AS estimated_total_display

                FROM supplier_materials sm

                INNER JOIN suppliers s
                    ON sm.supplier_id = s.supplier_id

                WHERE sm.material_id = ?
                  AND s.is_active = 1

                  ${filterSQL}

                ORDER BY
                    ${SUPPLIER_SORT_CLAUSES[sort]},
                    sm.supplier_material_id ASC

                LIMIT ? OFFSET ?
            `, [
        orderedQuantity,

        order.agreed_unit_price === null
          ? null
          : String(order.agreed_unit_price),

        orderedQuantity,

        materialId,

        ...filterParams,

        pageSize,
        pagination.offset
      ]);


      /* ==========================================
         STEP 7 — FORMAT SUPPLIER SELECTION
      ========================================== */

      const suppliers = supplierRows.map(s => {
        const isEligible =
          Number(s.eligible) === 1;

        // Identify the currently assigned supplier.
        const isCurrentSupplier =
          s.supplier_material_id ===
          order.supplier_material_id &&

          s.supplier_id === order.supplier_id;

        const priceMatches =
          order.agreed_unit_price !== null &&

          Number(s.agreed_price_matches) === 1;

        // Selected button remains disabled only
        // if the supplier AND agreed price match.
        const isSelected =
          isCurrentSupplier && priceMatches;

        const hasCurrentValidPrice =
          s.unit_price !== null &&
          Number(s.unit_price) >= 0;

        const hasPriceChanged =
          isCurrentSupplier &&
          order.agreed_unit_price !== null &&
          hasCurrentValidPrice &&
          !priceMatches;

        // Same supplier can be selected again
        // at the current listed price while Draft.
        const canReselect =
          isCurrentSupplier &&
          isEligible &&
          !priceMatches;


        let statusLabel = "Unavailable";
        let statusClass = "bg-secondary";

        if (isEligible) {
          statusLabel = "Eligible";
          statusClass = "bg-success";

        } else if (
          s.is_available === null
        ) {
          statusLabel = "Unconfirmed";

        } else if (
          Number(s.is_available) !== 1
        ) {
          statusLabel = "Unavailable";

        } else if (
          s.available_quantity === null ||
          s.unit_price === null
        ) {
          statusLabel = "Unconfirmed";

        } else if (
          Number(s.unit_price) < 0
        ) {
          statusLabel = "Invalid Price";
          statusClass = "bg-danger";

        } else {
          statusLabel = "Insufficient Stock";
          statusClass = "bg-warning text-dark";
        }

        return {
          ...s,

          isEligible,
          isCurrentSupplier,
          isSelected,
          hasPriceChanged,
          canReselect,

          statusLabel,
          statusClass,

          previousAgreedPriceDisplay:
            isCurrentSupplier
              ? formatPrice(order.agreed_unit_price)
              : "",

          unit_price_display:
            s.unit_price_display || "N/A",

          quantity_display:
            formatQuantity(s.available_quantity),

          estimated_total_display:
            hasCurrentValidPrice

              ? s.estimated_total_display

              : "N/A",

          selectionLabel:
            canReselect
              ? "Reselect"
              : "Select",

          selectionConfirmation:
            canReselect

              ? "Reselect this supplier at the current listed price? The Purchase Order remains Draft."

              : "Assign this supplier to the Draft Purchase Order?"
        };
      });


      /* ==========================================
         STEP 8 — PRESERVE WORKSPACE NAVIGATION
      ========================================== */

      const baseUrl = poNav.selectionUrl(
        projectId,
        poId
      );

      const currentOptions = {
        ...options,
        page: pagination.page
      };

      const urlBuilder = page =>
        poNav.selectionUrl(
          projectId,
          poId,
          {
            ...currentOptions,
            page
          }
        );

      res.set(
        "HX-Replace-Url",

        poNav.workspaceUrl(
          projectId,
          poId,
          currentOptions
        )
      );


      /* ==========================================
         STEP 9 — RENDER SUPPLIER COMPARISON
      ========================================== */

      return res.render(
        "marketplace/po-supplier-selection",
        {
          layout: false,

          baseUrl,
          backUrl,

          purchaseOrder: {
            poNumber: order.po_number,
            projectId,
            purchaseOrderId: poId,

            quantity:
              formatQuantity(
                order.ordered_quantity
              ),

            requiredDate:
              order.required_date_display,

            status:
              order.status_name
          },

          material: {
            material_id:
              order.material_id,

            material_name:
              order.material_name,

            category_name:
              order.category_name,

            specification:
              order.specification ||
              "No specification provided",

            unit:
              order.unit
          },

          suppliers,

          supplierStatusOptions:
            prepareSortOptions([
              {
                value: "all",
                label: "All Suppliers"
              },
              {
                value: "eligible",
                label: "Eligible Only"
              },
              {
                value: "ineligible",
                label: "Ineligible Only"
              }
            ], status),

          supplierStatus: status,

          sort,

          pageSize,

          sortOptions: prepareSortOptions(
            SUPPLIER_SORT_OPTIONS,
            sort
          ),

          pageSizes:
            preparePageSizes(pageSize),

          totalSuppliersDisplay:
            formatNumber(totalSuppliers),

          eligibleSuppliersDisplay:
            formatNumber(eligibleSuppliers),

          lowestPriceDisplay:
            formatPrice(
              summary.lowest_eligible_price
            ),

          hasSuppliers:
            totalRecords > 0,

          hasEligibleSuppliers:
            eligibleSuppliers > 0,

          showPagination:
            pagination.totalPages > 1,

          emptyMessage:
            totalSuppliers === 0

              ? "No active suppliers currently offer the required material."

              : "No suppliers match the selected status filter.",

          ...prepareRecordInformation(
            totalRecords,
            pageSize,
            pagination
          ),

          ...buildMarketplacePagination(
            pagination.page,
            pagination.totalPages,
            urlBuilder
          )
        }
      );

    } catch (error) {

      console.error(
        "PO Marketplace Supplier Selection Error:",
        error
      );

      return renderError(
        "Unable to load suppliers for this Purchase Order. " +
        "Check the server terminal."
      );
    }
  }
);


module.exports = router;