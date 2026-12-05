// Shared pieces of the supplier-cart worker (pkg-supplier-carts, 2026-12-05).
//
// The owner's orders contain lines from PhonePlay, Homescreen, Omax and LStar
// as well as Koff. Koff has its own worker; this one puts the other four
// suppliers' lines into THEIR carts. It never places an order: the owner
// checks each cart and confirms the order himself.

export class SupplierLoginError extends Error {}
export class SupplierSiteError extends Error {}

/** A row the worker got from the shop: one order line for one supplier. */
// { _id, orderNumber, orderItemIndex, code, altCode?, quantity }

/** Sums quantities per supplier code, keeping the rows behind each code. */
export function groupByCode(rows) {
  const groups = new Map();
  for (const row of rows) {
    const code = String(row.code ?? "").trim();
    const group = groups.get(code) ?? { code, quantity: 0, rows: [] };
    group.quantity += row.quantity;
    group.rows.push(row);
    groups.set(code, group);
  }
  return [...groups.values()];
}

/**
 * Compares a cart before and after the write.
 * before/after: Map(code -> quantity). Codes missing from a map count as 0.
 * Returns one result per row:
 *   - the cart grew by exactly what was asked  -> added
 *   - the cart did not change for that code    -> failed (the supplier refused)
 *   - anything else                            -> needs_review (owner checks)
 */
export function verdictsFromCartDiff(groups, before, after, { refusedMessage, partialMessage } = {}) {
  const results = [];
  for (const group of groups) {
    const delta = (after.get(group.code) ?? 0) - (before.get(group.code) ?? 0);
    if (delta === group.quantity) {
      for (const row of group.rows) results.push({ id: row._id, outcome: "added" });
    } else if (delta === 0) {
      for (const row of group.rows) {
        results.push({ id: row._id, outcome: "failed", message: refusedMessage ?? "Доставчикът не прие продукта (изчерпан или спрян)." });
      }
    } else {
      const message = (partialMessage ?? "В количката влязоха {got} от {want} бр. - провери количката.")
        .replace("{got}", String(Math.max(delta, 0)))
        .replace("{want}", String(group.quantity));
      for (const row of group.rows) results.push({ id: row._id, outcome: "needs_review", message });
    }
  }
  return results;
}

/** A short, safe text for the admin panel (no HTML, no credentials). */
export function shortMessage(value, fallback = "") {
  const text = String(value ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return fallback;
  if (/(?:password|парола|cookie|token|secret|bearer)/i.test(text)) return fallback || "Доставчикът върна грешка.";
  return text.slice(0, 300);
}

export function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Runs inside the supplier's page: a same-origin request with its cookies. */
export async function pageRequest(page, { path, method = "GET", headers = {}, body, bodyBase64 }) {
  return page.evaluate(async ({ path, method, headers, body, bodyBase64 }) => {
    try {
      let payload = body;
      if (bodyBase64) payload = Uint8Array.from(atob(bodyBase64), (c) => c.charCodeAt(0));
      const response = await fetch(path, { method, headers, body: payload, credentials: "include", redirect: "follow" });
      const contentType = response.headers.get("content-type") || "";
      if (/spreadsheet|octet-stream/.test(contentType)) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return { ok: true, status: response.status, url: response.url, contentType, base64: btoa(binary) };
      }
      return { ok: true, status: response.status, url: response.url, contentType, text: await response.text() };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  }, { path, method, headers, body, bodyBase64 });
}

/** Same as pageRequest, but a network failure is an exception. */
export async function request(page, init) {
  const result = await pageRequest(page, init);
  if (!result.ok) throw new SupplierSiteError(`Заявката към ${init.path} не мина: ${result.error}`);
  return result;
}

export function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * A cookie banner can sit over the login button. Declines the optional cookies
 * (the privacy-preserving choice) if such a banner is showing; otherwise does
 * nothing.
 */
export async function declineCookieBanner(page) {
  const button = page.getByRole("button", { name: /^(reject all|odrzuć wszystkie|odrzuć|откажи всички|отказвам|откажи|отхвърли)$/i }).first();
  try {
    if (await button.isVisible({ timeout: 2000 })) await button.click({ timeout: 5000 });
  } catch {
    // No banner, or it went away by itself.
  }
}

/**
 * Logs in through the site's own form in a real browser page, the way the
 * owner does. Waits until isLoggedIn() says so. Never opens a logout link.
 */
export async function formLogin(page, { label, url, email, password, isLoggedIn, timeoutMs = 60_000 }) {
  if (!email || !password) throw new SupplierLoginError(`Няма имейл/парола за ${label} в GitHub Secrets.`);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
  if (await isLoggedIn(page)) return;
  await declineCookieBanner(page);
  const form = page.locator('form:has(input[type="password"]):visible').first();
  try {
    await form.waitFor({ state: "visible", timeout: timeoutMs });
  } catch {
    throw new SupplierLoginError(`Не намерих формата за вход на ${label}.`);
  }
  await form.locator('input[type="email"], input[name*="mail" i], input[name*="login" i], input[name*="user" i]').first().fill(email);
  await form.locator('input[type="password"]').first().fill(password);
  await form.locator('button[type="submit"], input[type="submit"], button:not([type])').first().click();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1500);
    try {
      if (await isLoggedIn(page)) return;
    } catch {
      // The page may be navigating right now - ask again.
    }
  }
  throw new SupplierLoginError(`Входът в ${label} не успя (провери имейла и паролата в GitHub Secrets).`);
}
