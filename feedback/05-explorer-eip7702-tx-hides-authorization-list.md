# Explorer: EIP-7702 (type-4) transaction pages don't show the authorization list, so you can't see which account was delegated, to what code
Severity: normal
Area: explorer — Somnia explorer, Tokyo testnet (`explorer.testnet.somnia.network/tokyo`, the page the new explorer's Tokyo testnet entry opens)

**In one line:** a type-4 transaction is labelled "EIP-7702 (4)", but its page never shows the authorization list (authority, delegate contract, chain ID, nonce), although the RPC returns it; the one thing that makes a type-4 transaction different is invisible.

## Why it matters
An EIP-7702 authorization gives an account code. Anyone checking an account's history (a user, an auditor, a judge) needs to see *which* account was delegated, *to which* contract, and *who* signed it. Today the page looks like an ordinary call to the `To` address. The explorer already knows about delegation on address pages, so the transaction that *created* the delegation is the missing half.

## Steps to reproduce
1. Open https://explorer.testnet.somnia.network/tokyo/tx/0x6553036aa9cf628a6d1950ab91fd32b9dcfd731ada069fc200897a5377e5d8ff (a type-4 transaction that installs a Halter contract's code on `0xb4Ae…E55b` and calls `initialize`).
2. Read the Details tab, then Internal calls and Logs.

## Expected
An "Authorizations" section listing, for each entry: **authority** (recovered from the signature), **delegates to**, **chain ID**, **nonce**, with links. For this transaction:

| Authority | Delegates to | Chain ID | Nonce |
|---|---|---|---|
| `0xb4Ae094b053B2E6B1E572281d245368D8269E55b` | `0x5a186a5b9e4c671d91f72ebb91c541e69ba24113` | 50383 | 0 |

## Actual
Type "EIP-7702 (4)" and the decoded `initialize(address)` call are shown; there is no authorization anywhere on the page (screenshot 1; a text search of the rendered page for "authoriz" finds nothing).

Meanwhile the address page for the same account shows the result correctly, "Account with EIP-7702 delegation · Delegates to 0x5A186A5B…4113" (screenshot 2), so the explorer already handles delegation, just not on the transaction.

| 1. Type-4 transaction: no authorization list | 2. Address page: delegation shown |
|---|---|
| ![](img/05-1-type4-tx.png) | ![](img/05-2-delegated-address.png) |

## The data is in the RPC the explorer reads
```
$ curl -s https://api.hideki2.infra.testnet.somnia.network -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionByHash","params":["0x6553036aa9cf628a6d1950ab91fd32b9dcfd731ada069fc200897a5377e5d8ff"]}'
… "type": "0x4",
  "authorizationList": [{
    "chainId": "0xc4cf", "address": "0x5a186a5b9e4c671d91f72ebb91c541e69ba24113", "nonce": "0x0",
    "yParity": "0x0",
    "r": "0xd446111dea01cbe86287455458d35e5af9fcf040884250cd7a9881bf3865cbe1",
    "s": "0x18bb74c016449ce7d80f710138e26408e66500a699eaba33517f75135024cbca" }] …

$ eth_getCode(0xb4Ae094b053B2E6B1E572281d245368D8269E55b) = 0xef01005a186a5b9e4c671d91f72ebb91c541e69ba24113
```
The authority isn't a field: it's recovered from the signature over `keccak256(0x05 || rlp([chainId, address, nonce]))`, e.g. with viem's `recoverAuthorizationAddress`. It recovers to `0xb4Ae…E55b` here.

## Suggested fix
For `type == 0x4`, render `authorizationList` with the recovered authority and the delegate, each linked to its address page. Flag entries whose authority's nonce didn't match (those are skipped by the protocol) if that's cheap to compute.

## Evidence
- Pages checked 2026-10-28; screenshots from a fresh Chromium profile at 1440×900 ([`tools/explorer-shots.mjs`](../tools/explorer-shots.mjs)).
- RPC output above, from the public Tokyo testnet RPC on 2026-10-28.
- Background on this delegation: https://github.com/nftkingiii/halter#a-real-dreamdex-app-wallet-through-a-keyless-operator

## Environment
explorer.testnet.somnia.network/tokyo, Somnia Tokyo testnet (chain 50383), 2026-10-28.
