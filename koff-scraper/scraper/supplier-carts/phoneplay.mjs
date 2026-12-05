// PhonePlay (phoneplay.bg) - an OpenCart shop with a B2B dealer account.
//
// The code is PhonePlay's own product_id (the feed's g:id). A product goes in
// with OpenCart's standard cart call, the same one the site's "Купи" button
// makes: POST index.php?route=checkout/cart/add (product_id, quantity). It
// ADDS to what is already in the cart and answers JSON:
//   {"success": "..."}                   -> in the cart, at the dealer price
//   {"error": {...}} / {"redirect": ...} -> not added (options, out of stock)
//   []                                   -> no such product
// Dealer prices (−30 %) apply to anything added while signed in.

import { formLogin, parseJson, pageRequest, request, shortMessage } from "./common.mjs";

export const origin = "https://phoneplay.bg";

async function isLoggedIn(page) {
  const r = await pageRequest(page, { path: "/index.php?route=account/account" });
  return Boolean(r.ok && r.status === 200 && !/route=account\/login/.test(r.url));
}

/** Reads one cart/add answer. Exported for tests. */
export function verdictFromAddResponse(status, text) {
  if (status !== 200) return { outcome: "needs_review", message: `PhonePlay отговори с HTTP ${status} - провери количката.` };
  const json = parseJson(text);
  if (json && typeof json === "object" && !Array.isArray(json)) {
    if (json.success) return { outcome: "added" };
    if (json.error) {
      const parts = typeof json.error === "object" ? Object.values(json.error) : [json.error];
      return { outcome: "failed", message: shortMessage(parts.join(" "), "PhonePlay не прие продукта.") };
    }
    if (json.redirect) return { outcome: "failed", message: "Продуктът има избор (цвят/модел) - сложи го ръчно." };
  }
  if (Array.isArray(json) && json.length === 0) return { outcome: "failed", message: "PhonePlay няма такъв продукт (спрян е)." };
  return { outcome: "needs_review", message: "Неясен отговор от PhonePlay - провери количката." };
}

export default {
  // A real product of this supplier (seen 2026-12-05), for SUPPLIER_CART_PROBE.
  probeCode: "61767",
  id: "phoneplay",
  label: "PhonePlay",
  origin,
  envEmail: "PHONEPLAY_EMAIL",
  envPassword: "PHONEPLAY_PASSWORD",

  async login(page, { email, password }) {
    await formLogin(page, {
      label: "PhonePlay",
      url: `${origin}/index.php?route=account/login`,
      email, password, isLoggedIn,
    });
  },

  // Read-only: the product page must exist. A missing one fails here, before
  // anything is written.
  async prepare(page, rows) {
    const ready = [];
    const failed = [];
    for (const row of rows) {
      if (!/^\d+$/.test(row.code)) {
        failed.push({ id: row._id, outcome: "failed", message: "Невалиден номер на продукт при PhonePlay." });
        continue;
      }
      const r = await pageRequest(page, { path: `/index.php?route=product/product&product_id=${row.code}` });
      if (r.ok && r.status === 404) {
        failed.push({ id: row._id, outcome: "failed", message: "PhonePlay вече няма този продукт." });
        continue;
      }
      ready.push(row);
    }
    return { ready, failed, plan: null };
  },

  // One call per line. A transport error after the call may have reached
  // PhonePlay, so it is needs_review, never a silent retry.
  async write(page, prepared) {
    const results = [];
    for (const row of prepared.ready) {
      let r;
      try {
        r = await request(page, {
          path: "/index.php?route=checkout/cart/add",
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "X-Requested-With": "XMLHttpRequest",
          },
          body: `product_id=${encodeURIComponent(row.code)}&quantity=${row.quantity}`,
        });
      } catch {
        results.push({ id: row._id, outcome: "needs_review", message: "Връзката с PhonePlay прекъсна - провери количката." });
        continue;
      }
      results.push({ id: row._id, ...verdictFromAddResponse(r.status, r.text) });
    }
    return results;
  },
};
