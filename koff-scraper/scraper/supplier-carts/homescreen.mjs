// Homescreen (b2b.homescreen.pl).
//
// Their "CSV Import" page works in two steps, and so does this adapter:
//   1. POST /api/products/by-ean {eans:[codes]} - finds products by EAN or
//      reference (SKU); answers {found:[{id_product, id_product_attribute,
//      ean, reference, name, stock_quantity}], notFound:[codes]}. Read-only.
//   2. POST /api/cart/bulk {items:[{productId, productAttributeId, quantity,
//      productName}]} - adds them; answers {failed:[{productId, error}]}.
// The code is Homescreen's reference (from the shop's sourceKey); the EAN is
// the fallback when the reference is not found.

import { chunk, formLogin, groupByCode, parseJson, request, shortMessage, SupplierSiteError } from "./common.mjs";

export const origin = "https://b2b.homescreen.pl";
const BULK_CHUNK = 200; // their own page sends 200 per call

async function isLoggedIn(page) {
  // /api/orders lists the signed-in customer's orders; signed out it is refused.
  const r = await request(page, { path: "/api/orders" });
  const json = parseJson(r.text);
  return r.status === 200 && json?.success === true && Array.isArray(json.orders);
}

/**
 * Matches each row to a found product: by reference, then EAN, then altCode.
 * Exported for tests.
 */
export function matchFound(rows, found) {
  const byKey = new Map();
  for (const p of found ?? []) {
    for (const key of [p.reference, p.ean]) {
      const k = String(key ?? "").trim().toLowerCase();
      if (k && !byKey.has(k)) byKey.set(k, p);
    }
  }
  const ready = [];
  const failed = [];
  for (const row of rows) {
    const product = byKey.get(String(row.code).trim().toLowerCase())
      ?? (row.altCode ? byKey.get(String(row.altCode).trim().toLowerCase()) : undefined);
    if (!product) {
      failed.push({ id: row._id, outcome: "failed", message: "Homescreen не намери продукта по код/EAN (спрян е)." });
      continue;
    }
    const stock = Number(product.stock_quantity ?? NaN);
    if (Number.isFinite(stock) && stock <= 0) {
      failed.push({ id: row._id, outcome: "failed", message: "Изчерпан при Homescreen." });
      continue;
    }
    if (Number.isFinite(stock) && stock < row.quantity) {
      failed.push({ id: row._id, outcome: "failed", message: `Homescreen има само ${stock} бр. - поръчай този ред на ръка.` });
      continue;
    }
    ready.push({ ...row, product });
  }
  return { ready, failed };
}

/** Turns the bulk answer into verdicts. Exported for tests. */
export function verdictsFromBulk(ready, status, text) {
  if (status !== 200) {
    return ready.map((row) => ({ id: row._id, outcome: "needs_review", message: `Homescreen отговори с HTTP ${status} - провери количката.` }));
  }
  const json = parseJson(text);
  if (!json || typeof json !== "object") {
    return ready.map((row) => ({ id: row._id, outcome: "needs_review", message: "Неясен отговор от Homescreen - провери количката." }));
  }
  const failedById = new Map();
  for (const f of Array.isArray(json.failed) ? json.failed : []) {
    if (f && f.productId !== undefined) failedById.set(Number(f.productId), f.error);
  }
  return ready.map((row) => {
    const id = Number(row.product.id_product);
    if (failedById.has(id)) {
      return { id: row._id, outcome: "failed", message: shortMessage(failedById.get(id), "Homescreen не прие продукта.") };
    }
    return { id: row._id, outcome: "added" };
  });
}

export default {
  // A real product of this supplier (seen 2026-12-05), for SUPPLIER_CART_PROBE.
  probeCode: "MCR281",
  id: "homescreen",
  label: "Homescreen",
  origin,
  envEmail: "HOMESCREEN_EMAIL",
  envPassword: "HOMESCREEN_PASSWORD",

  async login(page, { email, password }) {
    await formLogin(page, { label: "Homescreen", url: `${origin}/en/login`, email, password, isLoggedIn });
  },

  async prepare(page, rows) {
    const codes = [...new Set(rows.flatMap((r) => [r.code, r.altCode]).filter(Boolean).map(String))];
    const found = [];
    for (const part of chunk(codes, 200)) {
      const r = await request(page, {
        path: "/api/products/by-ean",
        method: "POST",
        headers: { "Content-Type": "application/json", "x-locale": "en" },
        body: JSON.stringify({ eans: part }),
      });
      const json = parseJson(r.text);
      if (r.status !== 200 || !json || !Array.isArray(json.found)) {
        throw new SupplierSiteError(`Търсенето по код в Homescreen не мина (HTTP ${r.status}).`);
      }
      found.push(...json.found);
    }
    const { ready, failed } = matchFound(rows, found);
    return { ready, failed, plan: null };
  },

  async write(page, prepared) {
    // Lines of the same product (two orders) go in as one line with the sum.
    const groups = groupByCode(prepared.ready.map((row) => ({ ...row, code: String(row.product.id_product) + ":" + String(row.product.id_product_attribute ?? 0) })));
    const results = [];
    for (const part of chunk(groups, BULK_CHUNK)) {
      const items = part.map((g) => ({
        productId: g.rows[0].product.id_product,
        productAttributeId: g.rows[0].product.id_product_attribute ?? 0,
        quantity: g.quantity,
        productName: g.rows[0].product.name ?? "",
      }));
      let r;
      try {
        r = await request(page, {
          path: "/api/cart/bulk",
          method: "POST",
          headers: { "Content-Type": "application/json", "x-locale": "en" },
          body: JSON.stringify({ items }),
        });
      } catch {
        for (const g of part) for (const row of g.rows) {
          results.push({ id: row._id, outcome: "needs_review", message: "Връзката с Homescreen прекъсна - провери количката." });
        }
        continue;
      }
      results.push(...verdictsFromBulk(part.flatMap((g) => g.rows), r.status, r.text));
    }
    return results;
  },
};
