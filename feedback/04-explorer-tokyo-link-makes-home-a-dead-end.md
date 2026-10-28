# Explorer: one visit to a `/tokyo` link turns the explorer's home page into an empty "no public RPC" screen, and it stays that way
Severity: normal
Area: explorer — https://new.explorer.somnia.network

**In one line:** visiting any `new.explorer.somnia.network/tokyo/...` URL saves "Tokyo" as the selected chain in `localStorage`; from then on, `new.explorer.somnia.network/` redirects to `/tokyo`, a chain with no public RPC, so the home page shows no blocks, no feed and no data until the user finds the chain picker or clears site data.

## Why it matters
- **Easy to hit.** There are two "Tokyo"s: the Tokyo Regional Subchain (lives on this domain at `/tokyo`, RPC "on request") and **Tokyo testnet** (chain 50383, open RPC, but on a different domain: `explorer.testnet.somnia.network/tokyo`). Every dreamDEX perps builder is on Tokyo testnet. Swapping `explorer.testnet` for `new.explorer` in a link, or following a `/tokyo` link someone shared, lands on the subchain.
- **It sticks.** A single visit changes what the bare home page shows on every later visit. Nothing on the empty screen says it's because of a remembered choice.

## Steps to reproduce (clean browser profile)
1. Open https://new.explorer.somnia.network/ — the Global home page loads with live blocks (screenshot 1).
2. Open a Tokyo-prefixed link, e.g. https://new.explorer.somnia.network/tokyo/tx/0x99626aab83b6d936090fe4cbb155d5b981c3e367323446a4590b8d339bff1730 — "Tokyo has no public RPC yet" (screenshot 2).
3. Open https://new.explorer.somnia.network/ again.

## Expected
Step 3 shows the same Global home page as step 1. A chain the explorer can't read shouldn't become the remembered default.

## Actual
Step 3 redirects to `https://new.explorer.somnia.network/tokyo` and shows **"Tokyo has no public RPC yet — The live feed reads blocks and events straight from a chain's WebSocket endpoint. Switch to Global or Global testnet in the chain picker to watch them."** (screenshot 3). `localStorage` now holds `{"somnia-chain":"tokyo"}`; removing that key restores the Global home page.

| 1. Home before | 2. The `/tokyo` link | 3. Home after: redirected, empty |
|---|---|---|
| ![](img/04-1-home-before.png) | ![](img/04-2-tokyo-link.png) | ![](img/04-3-home-after.png) |

## Suggested fix
1. Don't persist a chain whose RPC isn't available (or don't redirect `/` to it).
2. On `/tokyo/tx/<hash>` and `/tokyo/address/<addr>`, offer "View on Tokyo testnet" linking the same path on `explorer.testnet.somnia.network/tokyo/…`. For the transaction above, that page exists and resolves: https://explorer.testnet.somnia.network/tokyo/tx/0x99626aab83b6d936090fe4cbb155d5b981c3e367323446a4590b8d339bff1730

## Evidence
- Reproduced twice on 2026-10-28: manually in Chromium, then by script in a fresh Playwright/Chromium profile at 1440×900 ([`tools/explorer-shots.mjs`](../tools/explorer-shots.mjs), which logs `url https://new.explorer.somnia.network/tokyo localStorage {"somnia-chain":"tokyo"}` after step 3).
- The Networks page (https://new.explorer.somnia.network/networks) lists Tokyo as "ON REQUEST · COMING SOON" and Tokyo testnet (50383) as "OPEN", with its Explore link pointing to `explorer.testnet.somnia.network/tokyo`.

## Environment
new.explorer.somnia.network, 2026-10-28, Chromium (Playwright) on Linux and Chromium on Windows.
