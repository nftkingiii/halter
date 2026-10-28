// Screenshots for the explorer feedback reports (feedback/04-06), each from a clean browser profile.
//   node tools/explorer-shots.mjs <out-dir>     needs playwright (any project that has it installed)
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const out = process.argv[2] ?? "feedback/img";
mkdirSync(out, { recursive: true });
const NEW = "https://new.explorer.somnia.network";
const TEST = "https://explorer.testnet.somnia.network/tokyo";
const browser = await chromium.launch();
const fresh = () => browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1.5 });
const settle = (p, ms = 6000) => p.waitForLoadState("networkidle").catch(() => {}).then(() => p.waitForTimeout(ms));

// 04: one /tokyo visit makes the home page a dead end
{
  const ctx = await fresh(), p = await ctx.newPage();
  await p.goto(`${NEW}/`); await settle(p, 9000);
  await p.screenshot({ path: `${out}/04-1-home-before.png` });
  await p.goto(`${NEW}/tokyo/tx/0x99626aab83b6d936090fe4cbb155d5b981c3e367323446a4590b8d339bff1730`); await settle(p);
  await p.screenshot({ path: `${out}/04-2-tokyo-link.png` });
  await p.goto(`${NEW}/`); await settle(p, 9000);
  console.log("04 after: url", p.url(), "localStorage", await p.evaluate(() => JSON.stringify(localStorage)));
  await p.screenshot({ path: `${out}/04-3-home-after.png` });
  await ctx.close();
}
// 05: type-4 transaction without its authorization list; the delegated address page that does show delegation
{
  const ctx = await fresh(), p = await ctx.newPage();
  await p.goto(`${TEST}/tx/0x6553036aa9cf628a6d1950ab91fd32b9dcfd731ada069fc200897a5377e5d8ff`); await settle(p);
  await p.screenshot({ path: `${out}/05-1-type4-tx.png`, fullPage: true });
  console.log("05 tx page mentions authorization:", await p.evaluate(() => /authori[sz]ation/i.test(document.body.innerText)));
  await p.goto(`${TEST}/address/0xb4Ae094b053B2E6B1E572281d245368D8269E55b`); await settle(p);
  await p.screenshot({ path: `${out}/05-2-delegated-address.png` });
  await ctx.close();
}
// 06: a Reactivity callback shown as a legacy transaction "from" the subscription owner
{
  const ctx = await fresh(), p = await ctx.newPage();
  await p.goto(`${TEST}/tx/0x00bebe2b7347ef74c2caac25d320f309ad1289a6e0e9305d5ba35ff4da00e4c6`); await settle(p);
  await p.screenshot({ path: `${out}/06-1-callback-tx.png`, fullPage: true });
  await ctx.close();
}
await browser.close();
