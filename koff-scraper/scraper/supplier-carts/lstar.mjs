// LStar / EKOPHONE (lstarbg.com).
//
// LStar's cart has "Импорт на количката": an .xlsx with the article number
// (SKU, e.g. 5777621 - NOT the product id or the EAN) and a quantity. The
// import SETS the quantity of each listed article; it does not add to it. So:
//   1. export the current cart (GET /api/cart/export; 409 = empty cart),
//   2. target = what is already there + what the orders need,
//   3. upload a file with the targets through the cart page's own import,
//   4. export again: a line counts as added only if it now holds the target.
// Articles not in the file are not touched by the import.

import * as XLSX from "xlsx";
import { formLogin, groupByCode, pageRequest, request, verdictsFromCartDiff, SupplierSiteError } from "./common.mjs";

export const origin = "https://lstarbg.com";
const UPLOAD_TIMEOUT_MS = 120_000;

async function isLoggedIn(page) {
  const r = await pageRequest(page, { path: "/account" });
  return Boolean(r.ok && r.status === 200 && !/\/sign-in/.test(r.url));
}

const SKU_HEADER = /sku|артикул|арт\.?\s*№|код|model|модел/i;
const QTY_HEADER = /количеств|кол\.|qty|quantity|брой|бр\./i;

/**
 * Reads an exported cart (.xlsx bytes) into Map(sku -> quantity).
 * Throws when the sheet has data but no recognisable SKU/quantity columns -
 * guessing here could overwrite the owner's cart. Exported for tests.
 */
export function parseCartWorkbook(bytes) {
  const book = XLSX.read(bytes, { type: "buffer" });
  const cart = new Map();
  for (const name of book.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(book.Sheets[name], { header: 1, raw: false, defval: "" });
    const nonEmpty = rows.filter((r) => r.some((c) => String(c).trim()));
    if (nonEmpty.length === 0) continue;
    let headerAt = -1;
    let skuCol = -1;
    let qtyCol = -1;
    for (let i = 0; i < Math.min(rows.length, 15) && headerAt < 0; i++) {
      const cells = rows[i].map((c) => String(c).trim());
      // A column literally called SKU wins over looser names such as "Артикул",
      // which may be the product name.
      const exact = cells.findIndex((c) => /^\s*sku\b/i.test(c));
      const s = exact >= 0 ? exact : cells.findIndex((c) => SKU_HEADER.test(c));
      const q = cells.findIndex((c) => QTY_HEADER.test(c));
      if (s >= 0 && q >= 0 && s !== q) { headerAt = i; skuCol = s; qtyCol = q; }
    }
    if (headerAt < 0) throw new SupplierSiteError("Не разпознах файла с количката на LStar.");
    for (const row of rows.slice(headerAt + 1)) {
      const sku = String(row[skuCol] ?? "").trim();
      const qty = Number.parseInt(String(row[qtyCol] ?? "").replace(/\s/g, ""), 10);
      if (!sku || !Number.isInteger(qty)) continue;
      cart.set(sku, (cart.get(sku) ?? 0) + qty);
    }
  }
  return cart;
}

/** The file the import reads: SKU + the TARGET quantity. Exported for tests. */
export function buildImportWorkbook(targets) {
  const sheet = XLSX.utils.aoa_to_sheet([["SKU", "Количество"], ...targets.map((t) => [t.code, t.quantity])]);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "Количка");
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" });
}

async function exportCart(page) {
  const r = await request(page, { path: "/api/cart/export" });
  if (r.status === 409) return new Map(); // their answer for an empty cart
  if (r.status !== 200 || !r.base64) throw new SupplierSiteError(`Количката на LStar не се изтегли (HTTP ${r.status}).`);
  return parseCartWorkbook(Buffer.from(r.base64, "base64"));
}

export default {
  // A real product of this supplier (seen 2026-12-05), for SUPPLIER_CART_PROBE.
  probeCode: "5777621",
  id: "lstar",
  label: "LStar",
  origin,
  envEmail: "LSTAR_EMAIL",
  envPassword: "LSTAR_PASSWORD",

  async login(page, { email, password }) {
    await formLogin(page, { label: "LStar", url: `${origin}/sign-in`, email, password, isLoggedIn });
  },

  async prepare(page, rows) {
    const ready = [];
    const failed = [];
    for (const row of rows) {
      if (/^[A-Za-z0-9._/-]{2,40}$/.test(row.code)) ready.push(row);
      else failed.push({ id: row._id, outcome: "failed", message: "Невалиден артикулен номер при LStar." });
    }
    const before = ready.length ? await exportCart(page) : new Map();
    return { ready, failed, plan: { before } };
  },

  async write(page, prepared) {
    const groups = groupByCode(prepared.ready);
    const targets = groups.map((g) => ({ code: g.code, quantity: (prepared.plan.before.get(g.code) ?? 0) + g.quantity }));
    const file = buildImportWorkbook(targets);

    try {
      await page.goto(`${origin}/cart`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      const input = page.locator("input.sk-cart-transfer__input");
      await input.waitFor({ state: "attached", timeout: 60_000 });
      await input.setInputFiles({
        name: "caseking-orders.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: file,
      });
      // The import shows a summary (or an error) when it is done.
      await page.locator(".sk-cart-transfer__message").first().waitFor({ state: "visible", timeout: UPLOAD_TIMEOUT_MS });
    } catch {
      // Unknown whether it went through - the export below decides.
    }

    let after;
    try {
      after = await exportCart(page);
    } catch {
      return prepared.ready.map((row) => ({
        id: row._id, outcome: "needs_review", message: "Не успях да прочета количката на LStar след импорта - провери я.",
      }));
    }
    return verdictsFromCartDiff(groups, prepared.plan.before, after, {
      refusedMessage: "LStar не прие артикула (изчерпан или спрян).",
      partialMessage: "В количката на LStar влязоха {got} от {want} бр. (наличност) - провери количката.",
    });
  },
};
