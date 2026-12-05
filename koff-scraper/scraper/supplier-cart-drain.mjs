// Supplier-cart drain (pkg-supplier-carts, owner 2026-12-05).
//
// Puts the PhonePlay / Homescreen / Omax / LStar lines of the shop's orders
// into each supplier's cart - the same job koff-fulfillment-drain.mjs does for
// Koff. It runs right after the Koff drain in the same workflow, on the
// owner's computer, in a real Chrome window.
//
// IT NEVER PLACES AN ORDER. It only fills carts; the owner checks each cart
// and confirms the order on the supplier's site himself.
//
// Modes
//   SUPPLIER_CART_LIVE=true  - live: claims the waiting lines, fills the carts,
//                              reports per line back to the shop.
//   anything else            - DRY RUN: logs in and checks every waiting line
//                              (does the supplier know this code? is the cart
//                              readable?) without claiming a line or touching
//                              a cart.
//   SUPPLIER_CARTS=phoneplay,omax - optional: only these suppliers.
//   SUPPLIER_CART_PROBE=true - dry run with one known product per supplier
//                              instead of the queue (never in live mode).
//
// A supplier with no e-mail/password in GitHub Secrets is skipped; its lines
// simply wait (status "Изчаква" in the admin panel).

import { ConvexHttpClient } from "convex/browser";
import { pathToFileURL } from "node:url";
import { OWNED_CASEKING_CONVEX_URL } from "./koff-fulfillment-worker.mjs";
import { createSupplierBrowser } from "./supplier-carts/browser.mjs";
import { SupplierLoginError } from "./supplier-carts/common.mjs";
import phoneplay from "./supplier-carts/phoneplay.mjs";
import homescreen from "./supplier-carts/homescreen.mjs";
import omax from "./supplier-carts/omax.mjs";
import lstar from "./supplier-carts/lstar.mjs";

export const ADAPTERS = [phoneplay, homescreen, omax, lstar];
const BATCH = 200;
// 300+ line wholesale orders are a few batches; this only stops a runaway loop.
const MAX_BATCHES_PER_SUPPLIER = 25;

const OPERATIONS = new Set([
  "supplierFulfillments:peekPending",
  "supplierFulfillments:claimBatch",
  "supplierFulfillments:markWriteStarted",
  "supplierFulfillments:reportResults",
  "supplierFulfillments:releaseBatch",
  "supplierFulfillments:recoverExpiredClaims",
]);

export function createCaseKingSupplierClient({
  url = process.env.CASEKING_CONVEX_URL,
  syncSecret = process.env.CASEKING_SYNC_SECRET,
  convexClient,
} = {}) {
  if (url !== OWNED_CASEKING_CONVEX_URL) {
    throw new Error("CASEKING_CONVEX_URL must point to the owned production deployment");
  }
  if (typeof syncSecret !== "string" || syncSecret.length < 32 || syncSecret.length > 512
    || /^ck2_(admin|user)_/.test(syncSecret)) {
    throw new Error("CASEKING_SYNC_SECRET is required for the supplier-cart worker");
  }
  const convex = convexClient ?? new ConvexHttpClient(url);
  const call = (operation, args = {}) => {
    if (!OPERATIONS.has(operation)) throw new Error("Operation is not approved for the supplier-cart worker");
    const protectedArgs = { ...args, syncSecret };
    return operation === "supplierFulfillments:peekPending"
      ? convex.query(operation, protectedArgs)
      : convex.mutation(operation, protectedArgs);
  };
  return {
    peekPending: (args) => call("supplierFulfillments:peekPending", args),
    claimBatch: (args) => call("supplierFulfillments:claimBatch", args),
    markWriteStarted: (args) => call("supplierFulfillments:markWriteStarted", args),
    reportResults: (args) => call("supplierFulfillments:reportResults", args),
    releaseBatch: (args) => call("supplierFulfillments:releaseBatch", args),
    recoverExpiredClaims: () => call("supplierFulfillments:recoverExpiredClaims"),
  };
}

function errorText(error) {
  return String(error?.message ?? error ?? "неизвестна грешка").split("\n")[0].slice(0, 300);
}

/**
 * One supplier, start to finish. `openPage` gives a fresh browser page;
 * the page is opened only if there is at least one waiting line.
 */
export async function drainSupplier({ adapter, client, openPage, credentials, live, probe = false, logger = console }) {
  const label = adapter.label;
  let session = null;

  async function ensureSession() {
    if (session) return session;
    session = await openPage();
    await adapter.login(session.page, credentials);
    logger.log?.(`${label}: влязох в профила`);
    return session;
  }

  try {
    if (!live) {
      // PROBE: one known product of the supplier instead of the queue, to test
      // the login and the lookups before any real order line is waiting.
      const rows = probe && adapter.probeCode
        ? [{ _id: `probe-${adapter.id}`, orderNumber: "ПРОБА", orderItemIndex: 0, code: adapter.probeCode, quantity: 1 }]
        : await client.peekPending({ supplier: adapter.id, limit: BATCH });
      if (rows.length === 0) return { supplier: adapter.id, status: "idle" };
      await ensureSession();
      const prepared = await adapter.prepare(session.page, rows);
      logger.log?.(`${label} (ПРОБА, нищо не е добавено): ${prepared.ready.length} реда биха влезли в количката, ${prepared.failed.length} не`);
      for (const row of prepared.ready) logger.log?.(`  ✔ ${row.orderNumber} ред ${row.orderItemIndex + 1}: код ${row.code} × ${row.quantity}`);
      for (const f of prepared.failed) {
        const row = rows.find((r) => r._id === f.id);
        logger.log?.(`  ✖ ${row?.orderNumber} ред ${(row?.orderItemIndex ?? 0) + 1}: код ${row?.code} - ${f.message}`);
      }
      return { supplier: adapter.id, status: "dry_run", ready: prepared.ready.length, failed: prepared.failed.length };
    }

    const totals = { added: 0, failed: 0, needs_review: 0 };
    for (let batch = 0; batch < MAX_BATCHES_PER_SUPPLIER; batch++) {
      const claim = await client.claimBatch({ supplier: adapter.id, limit: BATCH });
      const rows = claim.rows ?? [];
      if (rows.length === 0) return { supplier: adapter.id, status: batch === 0 ? "idle" : "done", ...totals };
      const ids = rows.map((r) => r._id);

      let prepared;
      try {
        await ensureSession();
        prepared = await adapter.prepare(session.page, rows);
      } catch (error) {
        // Nothing has been written yet: the lines go back to the queue.
        await client.releaseBatch({ claimToken: claim.claimToken, ids, message: `${label}: ${errorText(error)}` });
        logger.error?.(`${label}: спрях преди количката - ${errorText(error)}`);
        return { supplier: adapter.id, status: error instanceof SupplierLoginError ? "login_failed" : "site_error", ...totals };
      }

      let written = [];
      if (prepared.ready.length > 0) {
        await client.markWriteStarted({ claimToken: claim.claimToken, ids: prepared.ready.map((r) => r._id) });
        try {
          written = await adapter.write(session.page, prepared);
        } catch (error) {
          written = prepared.ready.map((row) => ({
            id: row._id, outcome: "needs_review", message: `${label}: прекъсване при добавянето - провери количката (${errorText(error)})`,
          }));
        }
      }

      // Every claimed line gets exactly one verdict; a line the adapter forgot
      // is never left hanging.
      const byId = new Map();
      for (const r of [...prepared.failed, ...written]) if (!byId.has(r.id)) byId.set(r.id, r);
      const results = rows.map((row) => {
        const r = byId.get(row._id) ?? { id: row._id, outcome: "needs_review", message: `${label}: няма резултат за реда - провери количката.` };
        return { id: row._id, outcome: r.outcome, ...(r.message ? { message: r.message } : {}) };
      });
      const counts = await client.reportResults({ claimToken: claim.claimToken, results });
      for (const key of Object.keys(totals)) totals[key] += counts?.[key] ?? 0;
      logger.log?.(`${label}: в количката ${counts?.added ?? 0}, не са приети ${counts?.failed ?? 0}, за проверка ${counts?.needs_review ?? 0}`);
    }
    return { supplier: adapter.id, status: "max_batches", ...totals };
  } finally {
    if (session) await session.close();
  }
}

export async function drainAllSuppliers({ client, browser, env = process.env, adapters = ADAPTERS, logger = console }) {
  const live = env.SUPPLIER_CART_LIVE === "true";
  const probe = !live && env.SUPPLIER_CART_PROBE === "true";
  const only = String(env.SUPPLIER_CARTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  logger.log?.(live ? "Кошници на доставчиците: РЕАЛНО пускане" : "Кошници на доставчиците: ПРОБА (нищо не се добавя)");
  if (live) {
    const recovered = await client.recoverExpiredClaims();
    if (recovered?.pending || recovered?.needsReview) {
      logger.log?.(`Прекъснати от миналия път: ${recovered.pending} обратно в опашката, ${recovered.needsReview} за проверка`);
    }
  }
  const summary = [];
  for (const adapter of adapters) {
    if (only.length && !only.includes(adapter.id)) continue;
    const credentials = { email: env[adapter.envEmail], password: env[adapter.envPassword] };
    if (!credentials.email || !credentials.password) {
      logger.log?.(`${adapter.label}: няма ${adapter.envEmail}/${adapter.envPassword} в GitHub Secrets - пропускам (редовете чакат).`);
      summary.push({ supplier: adapter.id, status: "no_credentials" });
      continue;
    }
    try {
      summary.push(await drainSupplier({ adapter, client, openPage: () => browser.newPage(), credentials, live, probe, logger }));
    } catch (error) {
      logger.error?.(`${adapter.label}: ${errorText(error)}`);
      summary.push({ supplier: adapter.id, status: "error" });
    }
  }
  return summary;
}

async function main() {
  const client = createCaseKingSupplierClient();
  const browser = createSupplierBrowser();
  let summary;
  try {
    summary = await drainAllSuppliers({ client, browser });
  } finally {
    await browser.close();
  }
  const bad = summary.filter((s) => ["login_failed", "site_error", "error"].includes(s.status));
  process.exitCode = bad.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("Supplier-cart drain stopped:", errorText(err));
    process.exitCode = 1;
  });
}
