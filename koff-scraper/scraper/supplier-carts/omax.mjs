// Omax (b2b.omax.bg).
//
// The code is Omax's product number (the one in /bg/product/<n>/ and in the
// site's own "add to cart" button, id="product-<n>"). The site adds products
// with ONE call for any number of lines - POST /rpc.php with data[<n>]=<qty> -
// the same call its own "add selected" button makes. It ADDS to the cart.
//
// Omax answers "Добавен (1)" even for a number it does not have, so the
// answer proves nothing. The cart page is read before and after instead: a
// line counts as added only when its quantity grew by exactly what was asked.

import { formLogin, groupByCode, request, verdictsFromCartDiff, SupplierSiteError } from "./common.mjs";

export const origin = "https://b2b.omax.bg";

async function isLoggedIn(page) {
  const r = await request(page, { path: "/bg/" });
  return /\/login\/logout/.test(r.text ?? "");
}

/**
 * Reads the cart page: Map(productNumber -> quantity). Every cart line has an
 * <input name="quantity[]" id="product-quantity-<n>" value="<qty>">
 * (checked on the live cart, 2026-12-05). Exported for tests.
 */
export function parseCartHtml(html) {
  const cart = new Map();
  for (const [tag] of String(html ?? "").matchAll(/<input[^>]*name="quantity\[\]"[^>]*>/gi)) {
    const id = /id="product-quantity-(\d+)"/i.exec(tag)?.[1];
    const qty = /value="(\d+)"/i.exec(tag)?.[1];
    if (!id || qty === undefined) continue;
    cart.set(id, (cart.get(id) ?? 0) + Number(qty));
  }
  return cart;
}

async function readCart(page) {
  const r = await request(page, { path: "/bg/cart/" });
  if (r.status !== 200) throw new SupplierSiteError(`Количката на Omax не се отвори (HTTP ${r.status}).`);
  if (!/\/login\/logout/.test(r.text ?? "")) throw new SupplierSiteError("Сесията в Omax изтече.");
  return parseCartHtml(r.text);
}

/** The form body for /rpc.php. Exported for tests. */
export function rpcBody(groups) {
  const params = new URLSearchParams();
  for (const g of groups) params.append(`data[${g.code}]`, String(g.quantity));
  params.append("paid", "0");
  return params.toString();
}

export default {
  // A real product of this supplier (seen 2026-12-05), for SUPPLIER_CART_PROBE.
  probeCode: "64988",
  id: "omax",
  label: "Omax",
  origin,
  envEmail: "OMAX_EMAIL",
  envPassword: "OMAX_PASSWORD",

  async login(page, { email, password }) {
    await formLogin(page, { label: "Omax", url: `${origin}/bg/login/`, email, password, isLoggedIn });
  },

  async prepare(page, rows) {
    const failed = [];
    const ready = [];
    for (const row of rows) {
      if (/^\d+$/.test(row.code)) ready.push(row);
      else failed.push({ id: row._id, outcome: "failed", message: "Невалиден номер на продукт при Omax." });
    }
    const before = ready.length ? await readCart(page) : new Map();
    return { ready, failed, plan: { before } };
  },

  async write(page, prepared) {
    const groups = groupByCode(prepared.ready);
    try {
      await request(page, {
        path: "/rpc.php",
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: rpcBody(groups),
      });
    } catch {
      // Unknown whether it arrived - the cart below decides.
    }
    let after;
    try {
      after = await readCart(page);
    } catch {
      return prepared.ready.map((row) => ({
        id: row._id, outcome: "needs_review", message: "Не успях да прочета количката на Omax след добавянето - провери я.",
      }));
    }
    return verdictsFromCartDiff(groups, prepared.plan.before, after, {
      refusedMessage: "Omax не прие продукта (изчерпан или спрян).",
    });
  },
};
