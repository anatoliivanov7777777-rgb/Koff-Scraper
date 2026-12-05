import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { groupByCode, verdictsFromCartDiff, SupplierLoginError } from "../supplier-carts/common.mjs";
import { verdictFromAddResponse } from "../supplier-carts/phoneplay.mjs";
import { parseCartHtml, rpcBody } from "../supplier-carts/omax.mjs";
import { matchFound, verdictsFromBulk } from "../supplier-carts/homescreen.mjs";
import { buildImportWorkbook, parseCartWorkbook } from "../supplier-carts/lstar.mjs";
import { drainAllSuppliers, drainSupplier, createCaseKingSupplierClient } from "../supplier-cart-drain.mjs";

const row = (id, code, quantity, extra = {}) => ({ _id: id, orderNumber: `CK-${id}`, orderItemIndex: 0, code, quantity, ...extra });

test("cart diff: exact growth is added, no growth is failed, anything else needs review", () => {
  const groups = groupByCode([row("a", "1", 2), row("b", "1", 1), row("c", "2", 1), row("d", "3", 4)]);
  assert.deepEqual(groups.map((g) => [g.code, g.quantity]), [["1", 3], ["2", 1], ["3", 4]]);
  const before = new Map([["1", 5]]);
  const after = new Map([["1", 8], ["3", 2]]);
  const verdicts = Object.fromEntries(verdictsFromCartDiff(groups, before, after).map((r) => [r.id, r.outcome]));
  assert.deepEqual(verdicts, { a: "added", b: "added", c: "failed", d: "needs_review" });
});

test("PhonePlay: OpenCart cart/add answers", () => {
  assert.equal(verdictFromAddResponse(200, '{"success":"Добавихте <a>X</a>","total":"1"}').outcome, "added");
  assert.equal(verdictFromAddResponse(200, "[]").outcome, "failed");
  const err = verdictFromAddResponse(200, '{"error":{"option":{"227":"Изберете цвят"}}}');
  assert.equal(err.outcome, "failed");
  assert.equal(verdictFromAddResponse(200, '{"redirect":"https://phoneplay.bg/x"}').outcome, "failed");
  assert.equal(verdictFromAddResponse(500, "").outcome, "needs_review");
  assert.equal(verdictFromAddResponse(200, "<html>").outcome, "needs_review");
});

test("Omax: cart page quantities and the one-call body", () => {
  const html = `
    <input name="quantity[]" class="x" id="product-quantity-" value="1">
    <a href="/bg/product/65850/XO/">XO</a><input name="quantity[]" class="qty" name="quantity" id="product-quantity-65850" value="2" type="text" >
    <input name="quantity[]" id="product-quantity-54968" value="1">
    <input name="quantity[]" id="product-quantity-65850" value="3">`;
  assert.deepEqual([...parseCartHtml(html)], [["65850", 5], ["54968", 1]]);
  assert.equal(decodeURIComponent(rpcBody(groupByCode([row("a", "64988", 2), row("b", "1", 1)]))), "data[64988]=2&data[1]=1&paid=0");
});

test("Homescreen: matched by reference, then EAN, stock checked", () => {
  const found = [
    { id_product: 110632, id_product_attribute: 0, reference: "MCR281", ean: "MCR281", stock_quantity: 21, name: "Mercury" },
    { id_product: 134177, id_product_attribute: 0, reference: "3MK17922", ean: "5903108754293", stock_quantity: 1, name: "3mk" },
  ];
  const { ready, failed } = matchFound([
    row("a", "MCR281", 2),
    row("b", "NOPE", 1, { altCode: "5903108754293" }),
    row("c", "3MK17922", 5),
    row("d", "MISSING", 1),
  ], found);
  assert.deepEqual(ready.map((r) => [r._id, r.product.id_product]), [["a", 110632], ["b", 134177]]);
  assert.deepEqual(failed.map((f) => f.id), ["c", "d"]);
  const verdicts = verdictsFromBulk(ready, 200, JSON.stringify({ failed: [{ productId: 134177, error: "Product is no longer available" }] }));
  assert.deepEqual(verdicts.map((v) => [v.id, v.outcome]), [["a", "added"], ["b", "failed"]]);
  assert.equal(verdictsFromBulk(ready, 502, "")[0].outcome, "needs_review");
});

test("LStar: an exported cart is read by its SKU column, and the import file holds targets", () => {
  const sheet = XLSX.utils.aoa_to_sheet([["Артикул", "SKU", "Цена", "Количество"], ["Hoco J172A", "5777621", "13.70", "2"], ["Other", "111", "1", "1"]]);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "Cart");
  const cart = parseCartWorkbook(XLSX.write(book, { type: "buffer", bookType: "xlsx" }));
  assert.deepEqual([...cart], [["5777621", 2], ["111", 1]]);
  const round = parseCartWorkbook(buildImportWorkbook([{ code: "5777621", quantity: 3 }]));
  assert.deepEqual([...round], [["5777621", 3]]);

  const odd = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(odd, XLSX.utils.aoa_to_sheet([["a", "b"], ["1", "2"]]), "X");
  assert.throws(() => parseCartWorkbook(XLSX.write(odd, { type: "buffer", bookType: "xlsx" })));
});

function fakeClient(rows) {
  const calls = [];
  let queue = [...rows];
  return {
    calls,
    peekPending: async () => { calls.push(["peek"]); return rows; },
    claimBatch: async () => { calls.push(["claim"]); const out = queue; queue = []; return { claimToken: "tok", rows: out }; },
    markWriteStarted: async (a) => { calls.push(["started", a.ids]); },
    reportResults: async (a) => {
      calls.push(["report", a.results]);
      const counts = { added: 0, failed: 0, needs_review: 0 };
      for (const r of a.results) counts[r.outcome]++;
      return counts;
    },
    releaseBatch: async (a) => { calls.push(["release", a.ids, a.message]); return { pending: a.ids.length, needsReview: 0 }; },
    recoverExpiredClaims: async () => ({ pending: 0, needsReview: 0 }),
  };
}

function fakeAdapter(overrides = {}) {
  return {
    id: "omax", label: "Omax", envEmail: "OMAX_EMAIL", envPassword: "OMAX_PASSWORD",
    login: async () => {},
    prepare: async (_page, rows) => ({ ready: rows.filter((r) => r.code !== "bad"), failed: rows.filter((r) => r.code === "bad").map((r) => ({ id: r._id, outcome: "failed", message: "x" })), plan: null }),
    write: async (_page, prepared) => prepared.ready.map((r) => ({ id: r._id, outcome: "added" })),
    ...overrides,
  };
}

const openPage = async () => ({ page: {}, close: async () => {} });

test("live: claim -> mark written -> report one verdict per line", async () => {
  const client = fakeClient([row("a", "1", 1), row("b", "bad", 1)]);
  const result = await drainSupplier({ adapter: fakeAdapter(), client, openPage, credentials: { email: "e", password: "p" }, live: true, logger: {} });
  assert.equal(result.status, "done");
  assert.deepEqual(client.calls.find((c) => c[0] === "started")[1], ["a"]);
  const report = client.calls.find((c) => c[0] === "report")[1];
  assert.deepEqual(report.map((r) => [r.id, r.outcome]), [["a", "added"], ["b", "failed"]]);
});

test("live: a failed login gives the lines back untouched", async () => {
  const client = fakeClient([row("a", "1", 1)]);
  const adapter = fakeAdapter({ login: async () => { throw new SupplierLoginError("Входът не успя"); } });
  const result = await drainSupplier({ adapter, client, openPage, credentials: { email: "e", password: "p" }, live: true, logger: {} });
  assert.equal(result.status, "login_failed");
  assert.equal(client.calls.some((c) => c[0] === "started"), false);
  assert.deepEqual(client.calls.find((c) => c[0] === "release")[1], ["a"]);
});

test("live: a crash while writing means needs_review, never a silent retry", async () => {
  const client = fakeClient([row("a", "1", 1), row("b", "2", 1)]);
  const adapter = fakeAdapter({ write: async () => { throw new Error("browser closed"); } });
  await drainSupplier({ adapter, client, openPage, credentials: { email: "e", password: "p" }, live: true, logger: {} });
  const report = client.calls.find((c) => c[0] === "report")[1];
  assert.deepEqual(report.map((r) => r.outcome), ["needs_review", "needs_review"]);
});

test("dry run never claims or writes", async () => {
  const client = fakeClient([row("a", "1", 1)]);
  let wrote = false;
  const adapter = fakeAdapter({ write: async () => { wrote = true; return []; } });
  const result = await drainSupplier({ adapter, client, openPage, credentials: { email: "e", password: "p" }, live: false, logger: {} });
  assert.equal(result.status, "dry_run");
  assert.equal(wrote, false);
  assert.deepEqual(client.calls.map((c) => c[0]), ["peek"]);
});

test("no browser is opened when nothing waits, and a supplier without a password is skipped", async () => {
  let opened = 0;
  const browser = { newPage: async () => { opened++; return { page: {}, close: async () => {} }; } };
  const summary = await drainAllSuppliers({
    client: fakeClient([]),
    browser,
    env: { SUPPLIER_CART_LIVE: "true", OMAX_EMAIL: "e", OMAX_PASSWORD: "p" },
    adapters: [fakeAdapter(), fakeAdapter({ id: "lstar", label: "LStar", envEmail: "LSTAR_EMAIL", envPassword: "LSTAR_PASSWORD" })],
    logger: {},
  });
  assert.deepEqual(summary.map((s) => s.status), ["idle", "no_credentials"]);
  assert.equal(opened, 0);
});

test("the worker only talks to the owned deployment with a real sync secret", () => {
  assert.throws(() => createCaseKingSupplierClient({ url: "https://evil.convex.cloud", syncSecret: "x".repeat(40) }));
  assert.throws(() => createCaseKingSupplierClient({ url: "https://aware-toucan-771.eu-west-1.convex.cloud", syncSecret: "short" }));
});

test("probe checks one known product and never touches the queue", async () => {
  const client = fakeClient([]);
  let seen = null;
  const adapter = fakeAdapter({ probeCode: "64988", prepare: async (_p, rows) => { seen = rows; return { ready: rows, failed: [], plan: null }; } });
  const result = await drainSupplier({ adapter, client, openPage, credentials: { email: "e", password: "p" }, live: false, probe: true, logger: {} });
  assert.equal(result.status, "dry_run");
  assert.equal(seen[0].code, "64988");
  assert.deepEqual(client.calls, []);
});
