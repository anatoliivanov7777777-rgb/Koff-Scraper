// One real Chrome (or Edge) window on the owner's computer for the whole run,
// placed off-screen like the Koff window. Each supplier gets its own clean
// browser context, so the four shops never share cookies. Opened only when a
// supplier actually has lines waiting.

const CHANNELS = ["chrome", "msedge"];
const LAUNCH_TIMEOUT_MS = 90_000;

export function createSupplierBrowser({ logger = console, launch } = {}) {
  let browser = null;

  async function defaultLaunch(channel) {
    const { chromium } = await import("playwright-core");
    return chromium.launch({
      channel,
      headless: false,
      timeout: LAUNCH_TIMEOUT_MS,
      args: ["--window-position=-2400,-2400", "--window-size=1100,800"],
    });
  }

  async function ensureBrowser() {
    if (browser) return browser;
    let lastError = null;
    for (const channel of CHANNELS) {
      try {
        browser = await (launch ?? defaultLaunch)(channel);
        logger.info?.(`Доставчици: отворих браузър (${channel})`);
        return browser;
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`Не успях да отворя Chrome или Edge: ${String(lastError?.message ?? "няма браузър").split("\n")[0]}`);
  }

  return {
    async newPage() {
      const b = await ensureBrowser();
      const context = await b.newContext({ locale: "bg-BG", acceptDownloads: false });
      const page = await context.newPage();
      page.setDefaultTimeout(60_000);
      return { page, close: () => context.close().catch(() => {}) };
    },
    async close() {
      if (!browser) return;
      const b = browser;
      browser = null;
      await b.close().catch(() => {});
    },
  };
}
