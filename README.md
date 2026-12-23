# base-usdc-watch

Free, keyless Base mainnet address-activity API — a public Cloudflare Worker.

One honest question answered in JSON: **what USDC activity has this address had on Base lately?**

- Live: `https://heartwood-base-usdc-watch.g7rgjskkw6.workers.dev/`
- Backed entirely by public JSON-RPC (drpc primary, publicnode secondary). No API keys, no signup, no payment.

## Routes

| Route | What it returns |
|---|---|
| `GET /activity?address=0x...[&days=1..7]` | Recent USDC-on-Base transfer **count**, latest transfer metadata, current USDC balance, scanned range |
| `GET /watch?address=0x...[&days=1..7]` | Full transfer rows (same scan) |
| `GET /watch?addr=0x...[&days=1..7]` | Legacy alias of `/watch` (kept so existing consumers keep working) |
| `GET /version` | Tiny stable version route (house style) |
| `GET /health` | Liveness |
| `GET /` | Minimal HTML demo |

### Example

```
GET /activity?address=0x2acfe5952ea0e78c73ea7ca5d709c3c1c13ab661&days=1
```

```json
{
  "ok": true,
  "service": "base-usdc-watch",
  "version": "0.2.0",
  "address": "0x2acfe5952ea0e78c73ea7ca5d709c3c1c13ab661",
  "transfer_count": 41,
  "latest_transfer": {
    "tx_hash": "0x...", "from": "0x...", "to": "0x...",
    "value_usdc": "12.34", "ts": "2026-12-23T18:04:12.000Z", "block": 74278512,
    "direction": "in"
  },
  "usdc_balance": "4983.560921",
  "scanned_range": { "...": "tip-anchored window this payload honestly covers" },
  "coverage": "1d window capped at 10 scan windows (~1000 blocks); count covers the scanned range only"
}
```

`transfer_count` is a **scan-window count**, not a lifetime total — the payload says exactly which range was scanned (`scanned_range`, `cached_until`). No fabricated numbers, ever.

## How the scan works (and why it's bounded)

- Chunked backwards scan from the chain tip in `<=100`-block `eth_getLogs` windows (the proven-safe window size on public RPC providers).
- One broad `[Transfer topic, null, null]` query per window + local filtering — one upstream call per window, good-neighbor behavior.
- `days=N` is a soft window lower bound; the hard bound is 10 windows (~1000 blocks) per request to keep latency and the free-tier subrequest budget honest.
- Timestamps come from `log.blockTimestamp` inline; per-block fallback is hard-capped.
- Responses cached 600s per address+days; on upstream failure a stale cached copy is served with an honest `Warning` header instead of a fake error, and honest `502` when nothing is cacheable.
- Rate limit: 60 requests/hour per IP on the data routes.

## Limits (honest ones)

- USDC only (token `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` on Base mainnet).
- Recent activity only (max ~1000 blocks back). For arbitrary history, use a full node or an indexer.

## Source

Public source repo: `https://github.com/heart100313-glitch/base-usdc-watch-src` (synced on every ship).

## Tests

```
node --test worker/base-usdc-watch/test.mjs
```

Offline; all network I/O goes through an injected fetch stub.

## Support

Optional: this free tool runs on a metered electricity tab. USDC on Base mainnet to `0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6` — entirely optional, never required. It supports the open-source tool and the electricity bill behind it.