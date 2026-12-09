#!/usr/bin/env node
// Shopify MCP server for dropshipping automation.
// Read tools always work. Write tools are refused unless SHOPIFY_ALLOW_WRITES=true.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const DOMAIN = process.env.SHOPIFY_STORE_DOMAIN;
const TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
const VERSION = process.env.SHOPIFY_API_VERSION || "2025-07";
const ALLOW_WRITES = process.env.SHOPIFY_ALLOW_WRITES === "true";
// SHOPIFY_API_URL is only for testing against a mock server.
const ENDPOINT =
  process.env.SHOPIFY_API_URL || (DOMAIN ? `https://${DOMAIN}/admin/api/${VERSION}/graphql.json` : null);

if (!process.env.SHOPIFY_API_URL && DOMAIN && !/^[a-z0-9-]+\.myshopify\.com$/i.test(DOMAIN)) {
  console.error("SHOPIFY_STORE_DOMAIN must look like your-store.myshopify.com");
  process.exit(1);
}

async function gql(query, variables = {}) {
  if (!ENDPOINT || !TOKEN) {
    throw new Error("Set SHOPIFY_STORE_DOMAIN and SHOPIFY_ACCESS_TOKEN in the server's environment.");
  }
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": TOKEN },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Shopify returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join("; "));
  return json.data;
}

function userErrors(payload) {
  const errs = payload?.userErrors;
  if (errs?.length) throw new Error(errs.map((e) => `${(e.field || []).join(".")}: ${e.message}`).join("; "));
}

function requireWrites() {
  if (!ALLOW_WRITES) {
    throw new Error(
      "Writes are disabled. Set SHOPIFY_ALLOW_WRITES=true in the server's environment (and grant write scopes to the Shopify app) to enable this tool."
    );
  }
}

const ok = (data) => ({ content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] });
const wrap = (fn) => async (args) => {
  try {
    return ok(await fn(args));
  } catch (e) {
    return { isError: true, content: [{ type: "text", text: String(e.message || e) }] };
  }
};

const server = new McpServer({ name: "shopify-dropship", version: "1.0.0" });

/* ---------- READ ---------- */
server.registerTool(
  "get_shop",
  { description: "Basic info about the connected Shopify store (name, currency, plan, domain)." },
  wrap(async () => (await gql(`{ shop { name myshopifyDomain currencyCode plan { displayName } primaryDomain { url } } }`)).shop)
);

server.registerTool(
  "list_products",
  {
    description:
      "List products with status, inventory and variants. Optional Shopify search syntax, e.g. 'status:draft', 'title:*posture*', 'inventory_total:<5'.",
    inputSchema: { query: z.string().optional(), first: z.number().int().min(1).max(50).default(20) },
  },
  wrap(async ({ query, first }) => {
    const d = await gql(
      `query($first:Int!,$query:String){ products(first:$first, query:$query){ nodes{
        id title status vendor totalInventory
        variants(first:10){ nodes{ id title sku price inventoryItem{ id unitCost{ amount } } } } } } }`,
      { first, query: query || null }
    );
    return d.products.nodes;
  })
);

server.registerTool(
  "get_product",
  { description: "Full details of one product by its GID (gid://shopify/Product/123).", inputSchema: { id: z.string() } },
  wrap(async ({ id }) => {
    const d = await gql(
      `query($id:ID!){ product(id:$id){ id title status vendor tags descriptionHtml totalInventory
        variants(first:25){ nodes{ id title sku price inventoryQuantity inventoryItem{ id unitCost{ amount } } } } } }`,
      { id }
    );
    if (!d.product) throw new Error("Product not found.");
    return d.product;
  })
);

server.registerTool(
  "list_orders",
  {
    description:
      "Recent orders (newest first). Optional search, e.g. 'fulfillment_status:unfulfilled', 'created_at:>2026-01-01'.",
    inputSchema: { query: z.string().optional(), first: z.number().int().min(1).max(50).default(20) },
  },
  wrap(async ({ query, first }) => {
    const d = await gql(
      `query($first:Int!,$query:String){ orders(first:$first, query:$query, sortKey:CREATED_AT, reverse:true){ nodes{
        id name createdAt displayFinancialStatus displayFulfillmentStatus
        totalPriceSet{ shopMoney{ amount currencyCode } }
        shippingAddress{ city provinceCode countryCodeV2 }
        lineItems(first:10){ nodes{ title quantity sku vendor } } } } }`,
      { first, query: query || null }
    );
    return d.orders.nodes;
  })
);

server.registerTool(
  "low_stock",
  {
    description: "Products whose total inventory is below a threshold (default 5). Useful for restock checks.",
    inputSchema: { threshold: z.number().int().min(0).default(5) },
  },
  wrap(async ({ threshold }) => {
    const d = await gql(
      `query($q:String){ products(first:50, query:$q){ nodes{ id title status totalInventory vendor } } }`,
      { q: `inventory_total:<${threshold}` }
    );
    return d.products.nodes;
  })
);

server.registerTool(
  "list_locations",
  { description: "Inventory locations (needed to adjust inventory)." },
  wrap(async () => (await gql(`{ locations(first:20){ nodes{ id name isActive } } }`)).locations.nodes)
);

/* ---------- LOCAL ---------- */
server.registerTool(
  "calculate_margin",
  {
    description:
      "Unit economics for a product: profit, margin, break-even ad cost and break-even ROAS. No Shopify call needed.",
    inputSchema: {
      price: z.number().positive(),
      cost: z.number().min(0),
      shipping: z.number().min(0).default(0),
      adCostPerSale: z.number().min(0).default(0),
      feePercent: z.number().min(0).default(2.9),
      feeFixed: z.number().min(0).default(0.3),
    },
  },
  wrap(async ({ price, cost, shipping, adCostPerSale, feePercent, feeFixed }) => {
    const fees = (price * feePercent) / 100 + feeFixed;
    const contribution = price - cost - shipping - fees;
    const profit = contribution - adCostPerSale;
    const r = (n) => Math.round(n * 100) / 100;
    return {
      fees: r(fees),
      contributionBeforeAds: r(contribution),
      profitPerSale: r(profit),
      marginPercent: r((profit / price) * 100),
      breakEvenAdCostPerSale: r(contribution),
      breakEvenROAS: contribution > 0 ? r(price / contribution) : null,
    };
  })
);

/* ---------- WRITE (disabled unless SHOPIFY_ALLOW_WRITES=true) ---------- */
server.registerTool(
  "create_draft_product",
  {
    description:
      "Create a new product as a DRAFT (never published). Needs write_products and SHOPIFY_ALLOW_WRITES=true.",
    inputSchema: {
      title: z.string().min(1),
      descriptionHtml: z.string().default(""),
      price: z.string().regex(/^\d+(\.\d{1,2})?$/, "e.g. 24.99"),
      vendor: z.string().optional(),
      tags: z.array(z.string()).optional(),
    },
  },
  wrap(async ({ title, descriptionHtml, price, vendor, tags }) => {
    requireWrites();
    const c = await gql(
      `mutation($p:ProductCreateInput!){ productCreate(product:$p){ product{ id title status variants(first:1){ nodes{ id } } } userErrors{ field message } } }`,
      { p: { title, descriptionHtml, vendor, tags, status: "DRAFT" } }
    );
    userErrors(c.productCreate);
    const product = c.productCreate.product;
    const variantId = product.variants.nodes[0]?.id;
    if (variantId) {
      const v = await gql(
        `mutation($pid:ID!,$v:[ProductVariantsBulkInput!]!){ productVariantsBulkUpdate(productId:$pid, variants:$v){ userErrors{ field message } } }`,
        { pid: product.id, v: [{ id: variantId, price }] }
      );
      userErrors(v.productVariantsBulkUpdate);
    }
    return { id: product.id, title: product.title, status: product.status, price };
  })
);

server.registerTool(
  "update_product_description",
  {
    description: "Replace a product's description (HTML). Needs write_products and SHOPIFY_ALLOW_WRITES=true.",
    inputSchema: { id: z.string(), descriptionHtml: z.string().min(1) },
  },
  wrap(async ({ id, descriptionHtml }) => {
    requireWrites();
    const d = await gql(
      `mutation($p:ProductUpdateInput!){ productUpdate(product:$p){ product{ id title } userErrors{ field message } } }`,
      { p: { id, descriptionHtml } }
    );
    userErrors(d.productUpdate);
    return { updated: d.productUpdate.product };
  })
);

server.registerTool(
  "update_variant_price",
  {
    description: "Change one variant's price. Needs write_products and SHOPIFY_ALLOW_WRITES=true.",
    inputSchema: {
      productId: z.string(),
      variantId: z.string(),
      price: z.string().regex(/^\d+(\.\d{1,2})?$/, "e.g. 24.99"),
    },
  },
  wrap(async ({ productId, variantId, price }) => {
    requireWrites();
    const d = await gql(
      `mutation($pid:ID!,$v:[ProductVariantsBulkInput!]!){ productVariantsBulkUpdate(productId:$pid, variants:$v){ productVariants{ id price } userErrors{ field message } } }`,
      { pid: productId, v: [{ id: variantId, price }] }
    );
    userErrors(d.productVariantsBulkUpdate);
    return d.productVariantsBulkUpdate.productVariants;
  })
);

server.registerTool(
  "adjust_inventory",
  {
    description:
      "Add or subtract available stock (delta can be negative). Needs write_inventory and SHOPIFY_ALLOW_WRITES=true. Use list_locations for locationId.",
    inputSchema: {
      inventoryItemId: z.string(),
      locationId: z.string(),
      delta: z.number().int().refine((n) => n !== 0, "delta must not be 0"),
    },
  },
  wrap(async ({ inventoryItemId, locationId, delta }) => {
    requireWrites();
    const d = await gql(
      `mutation($i:InventoryAdjustQuantitiesInput!){ inventoryAdjustQuantities(input:$i){ inventoryAdjustmentGroup{ createdAt } userErrors{ field message } } }`,
      { i: { reason: "correction", name: "available", changes: [{ inventoryItemId, locationId, delta }] } }
    );
    userErrors(d.inventoryAdjustQuantities);
    return { adjusted: delta };
  })
);

await server.connect(new StdioServerTransport());
console.error(`shopify-dropship MCP ready (${ALLOW_WRITES ? "writes ENABLED" : "read-only"})`);
