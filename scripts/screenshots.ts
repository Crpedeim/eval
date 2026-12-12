/**
 * Capture the landing-page screenshots of the UI with the installed Microsoft Edge
 * (playwright-core, no browser download), at 1280x800 CSS px and 2x pixel density.
 *
 *   BASE_URL=http://localhost:3131 [SESSION_COOKIE=authjs.session-token=…] [EVAL_RUN_PATH=/projects/…/rag/evals/…] \
 *     npx tsx scripts/screenshots.ts
 *
 * SESSION_COOKIE is only needed for EVAL_RUN_PATH when that run is not in the public demo.
 * Writes public/screenshots/ui-{overview,traces,trace,eval-run}.png.
 */
import { chromium, type Page } from "playwright-core";

const BASE = process.env.BASE_URL ?? "http://localhost:3131";
const OUT = "public/screenshots";

async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  // hide Next's dev-mode indicator when shooting a dev server
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.waitForTimeout(800); // chart animations
}

async function main() {
  const browser = await chromium.launch({ channel: "msedge" });
  const shot = async (name: string, path: string, scheme: "light" | "dark", prepare?: (p: Page) => Promise<void>, cookie?: string) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: scheme });
    if (cookie) {
      const [cname, ...rest] = cookie.split("=");
      await ctx.addCookies([{ name: cname, value: rest.join("="), url: BASE }]);
    }
    const page = await ctx.newPage();
    await page.goto(BASE + path);
    await settle(page);
    if (prepare) {
      await prepare(page);
      await settle(page);
    }
    await page.screenshot({ path: `${OUT}/${name}.png` });
    console.log(`${name}.png  <- ${path} (${scheme})`);
    await ctx.close();
  };

  await shot("ui-overview", "/demo", "dark");
  await shot("ui-traces", "/demo/traces", "light");

  // a multi-agent trace from the demo, on its Spans tab
  const probe = await browser.newPage();
  await probe.goto(`${BASE}/demo/traces?q=triage.run`);
  const href = await probe.locator('a[href^="/demo/traces/"]').first().getAttribute("href");
  await probe.close();
  if (!href) throw new Error("no triage.run trace in the demo");
  await shot("ui-trace", href, "dark", async (p) => {
    await p.getByRole("tab", { name: /Spans/ }).click();
  });

  const runPath = process.env.EVAL_RUN_PATH;
  if (runPath) {
    await shot("ui-eval-run", runPath, "light", async (p) => {
      await p.locator("details > summary").nth(1).click();
      await p.evaluate(() => window.scrollTo(0, 420));
    }, process.env.SESSION_COOKIE);
  }
  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
