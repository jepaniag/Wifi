// Runs the server against a mock Shopify GraphQL API and talks to it as a real MCP client.
import http from "node:http";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const seen = [];
const mock = http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    const { query, variables } = JSON.parse(b);
    seen.push({ token: req.headers["x-shopify-access-token"], query, variables });
    let data = {};
    if (query.includes("shop {")) data = { shop: { name: "Test Store", currencyCode: "USD" } };
    else if (query.includes("productCreate")) data = { productCreate: { product: { id: "gid://p/1", title: variables.p.title, status: variables.p.status, variants: { nodes: [{ id: "gid://v/1" }] } }, userErrors: [] } };
    else if (query.includes("productVariantsBulkUpdate")) data = { productVariantsBulkUpdate: { productVariants: [{ id: "gid://v/1", price: "9.99" }], userErrors: [] } };
    else if (query.includes("products(")) data = { products: { nodes: [{ id: "gid://p/1", title: "Widget", totalInventory: 2 }] } };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data }));
  });
});
await new Promise((r) => mock.listen(0, r));
const url = `http://127.0.0.1:${mock.address().port}/graphql`;

async function session(extraEnv) {
  const t = new StdioClientTransport({ command: "node", args: ["server.js"], env: { ...process.env, SHOPIFY_API_URL: url, SHOPIFY_ACCESS_TOKEN: "tok", ...extraEnv } });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(t);
  return c;
}
const text = (r) => r.content[0].text;

// read-only mode
let c = await session({});
const names = (await c.listTools()).tools.map((t) => t.name);
for (const n of ["get_shop", "list_products", "list_orders", "low_stock", "calculate_margin", "create_draft_product", "adjust_inventory"]) assert.ok(names.includes(n), "missing " + n);
assert.match(text(await c.callTool({ name: "get_shop", arguments: {} })), /Test Store/);
assert.equal(seen.at(-1).token, "tok");
assert.match(text(await c.callTool({ name: "low_stock", arguments: { threshold: 3 } })), /Widget/);
assert.equal(seen.at(-1).variables.q, "inventory_total:<3");
const m = JSON.parse(text(await c.callTool({ name: "calculate_margin", arguments: { price: 30, cost: 8, shipping: 3, adCostPerSale: 10 } })));
assert.equal(m.profitPerSale, 7.83); assert.equal(m.marginPercent, 26.1);
const before = seen.length;
const refused = await c.callTool({ name: "create_draft_product", arguments: { title: "X", price: "9.99" } });
assert.equal(refused.isError, true); assert.match(text(refused), /Writes are disabled/);
assert.equal(seen.length, before, "no Shopify call may happen while writes are disabled");
await c.close();

// writes enabled
c = await session({ SHOPIFY_ALLOW_WRITES: "true" });
const made = JSON.parse(text(await c.callTool({ name: "create_draft_product", arguments: { title: "Widget", price: "9.99", descriptionHtml: "<p>hi</p>" } })));
assert.equal(made.status, "DRAFT");
assert.ok(seen.some((s) => s.variables?.p?.status === "DRAFT"));
await c.close();
mock.close();
console.log("all tests passed");
