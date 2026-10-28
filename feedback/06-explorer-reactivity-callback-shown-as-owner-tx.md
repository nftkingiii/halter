# Explorer: a Somnia Reactivity callback is shown as an ordinary Legacy transaction "From" the subscription owner, with a 15-digit nonce and no sign that the chain sent it
Severity: normal
Area: explorer — Somnia explorer, Tokyo testnet (`explorer.testnet.somnia.network/tokyo`)

**In one line:** the transaction the chain sends to run a Reactivity handler is displayed as if the subscription owner signed and sent it (From = owner, Type = Legacy, Nonce = 530,747,211,382,785); nothing says "Reactivity callback" or "sent by the chain", so a reader concludes the owner sent a transaction they never sent.

## Why it matters
Reactivity's selling point is that **the chain** calls your contract, with no keeper and no bot. On the explorer, that proof looks like the opposite: a normal transaction from the owner's wallet. Anyone auditing an account sees transactions "from" it that its key never signed, with a nonce that has nothing to do with the account's real nonce. Builders showing Reactivity to users or judges have to explain it away.

## Steps to reproduce
1. Open https://explorer.testnet.somnia.network/tokyo/tx/0x00bebe2b7347ef74c2caac25d320f309ad1289a6e0e9305d5ba35ff4da00e4c6 (an `EpochTick` callback into a Halter contract, subscription `17779455`).
2. Read From, Nonce, Type and Method.

## Expected
The page identifies it as a **Reactivity callback**: a badge or row such as "Sent by Somnia Reactivity for subscription #17779455 (owner 0xa777…b580)", with Type shown as a system/Reactivity transaction, and the nonce either hidden or labelled as a system nonce.

## Actual
| Field | Shown | What it really is |
|---|---|---|
| From | `0xa7770b44…b580` | the **subscription owner**; their key never signed this (their account nonce is 34, see below) |
| Nonce | `530747211382785` | a system nonce, not the owner's |
| Type | `Legacy (0)` | a chain-generated callback |
| Method | `onEvent(address, bytes32[], bytes)` | the Reactivity handler entry point |

The only hint is in the decoded input: `arg0 = 0x…0100` is tagged "Reactivity precompile" (screenshot). The page header, From row and Type row all read as an owner-sent transaction.

![Reactivity callback shown as a Legacy transaction from the owner](img/06-1-callback-tx.png)

## Why the explorer can tell: the signals are in the RPC
The explorer shows what the RPC returns, which is understandable; but the RPC also gives clear markers that this isn't a user transaction:
```
eth_getTransactionByHash(0x00bebe2b…e4c6):
  from  0xa7770b44a07f3a931cb30ae2601a52d01f16b580
  nonce 530747211382785      type 0x0
  r 0x1   s 0x1               (placeholder signature: no key signed this)
  to    0xb4ae…e55b, input = onEvent(0x0000…0100, …)

eth_getTransactionCount(0xa7770b44…b580, latest) = 0x22   (34)
```
Any one of these is enough to label it: `r == s == 0x1`, a nonce far above the sender's `eth_getTransactionCount`, or an `onEvent` call whose first argument is the Reactivity precompile `0x…0100`. The new explorer already has a "Reactivity" product on its mainnet home feed, so the label exists; it just isn't applied to the callback itself.

## Suggested fix
Detect callbacks (`r == s == 0x1`, or `onEvent` with `arg0 == 0x…0100`) and show a "Reactivity callback" badge with the subscription ID and owner (from the precompile's `SubscriptionCreated` event, or the emitter/topic in `arg1`). Rename From to "Paid by (subscription owner)" for these, and hide or label the system nonce.

## Evidence
- Page checked 2026-10-28; screenshot from a fresh Chromium profile at 1440×900 ([`tools/explorer-shots.mjs`](../tools/explorer-shots.mjs)).
- RPC values above, read 2026-10-28 from https://api.hideki2.infra.testnet.somnia.network.
- Another callback with the same pattern (the guard firing): https://explorer.testnet.somnia.network/tokyo/tx/0x99626aab83b6d936090fe4cbb155d5b981c3e367323446a4590b8d339bff1730 (From `0xa777…b580`, nonce 488,619,622,006,784, Legacy).
- Context: https://github.com/nftkingiii/halter#the-guard-called-by-the-chain-v2

## Environment
explorer.testnet.somnia.network/tokyo, Somnia Tokyo testnet (chain 50383), 2026-10-28.
