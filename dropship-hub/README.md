# Dropship Hub

Claude as an automation hub for a dropshipping store: **research → margins → copy → store (via MCP)**.

| Part | What it does |
|---|---|
| `index.html` | Dashboard: Claude product research, product/margin tracker, copywriter (descriptions, ads, emails, scripts, SEO), MCP setup guide, pre-launch checklist. Uses Claude's built-in `sample` capability, so it works as a published artifact. Data is saved in the browser (localStorage). |
| `mcp-server/` | A Shopify MCP server so Claude can read and update your store. |

## Shopify MCP server

```bash
cd mcp-server && npm install && npm test        # test runs against a mock Shopify API
claude mcp add shopify \
  -e SHOPIFY_STORE_DOMAIN=your-store.myshopify.com \
  -e SHOPIFY_ACCESS_TOKEN=shpat_xxx \
  -- node "$(pwd)/server.js"
```

Create the token in Shopify admin: **Settings → Apps and sales channels → Develop apps**. Start with `read_products, read_orders, read_inventory`.

**Tools:** `get_shop`, `list_products`, `get_product`, `list_orders`, `low_stock`, `list_locations`, `calculate_margin`
**Write tools:** `create_draft_product`, `update_product_description`, `update_variant_price`, `adjust_inventory`

Safety: writes are refused unless `SHOPIFY_ALLOW_WRITES=true`, and new products are always created as drafts. Optional: `SHOPIFY_API_VERSION` (default `2025-07`).

**Status:** tested against a mock Shopify API only, not a live store. Try read-only against a dev store first.

## Reality check
Claude has no live sales data. Product ideas are unverified; confirm demand, supplier prices and compliance yourself (see the checklist tab).
