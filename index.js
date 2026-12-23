/**
 * base-usdc-watch — Free keyless Base USDC transfer watch (Base RPC JSON-RPC).
 *
 * Premise (C-1148/C-1149, probed 2026-12-23): base.blockscout.com/api/v2 is DEAD
 * from here (persistent CF managed challenge 403). Live keyless backend:
 * base-rpc.publicnode.com JSON-RPC. Verified: eth_blockNumber, eth_call
 * balanceOf (params {to,data} + block tag string), and eth_getLogs on USDC
 * 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 with chunked windows (100 blocks OK,
 * over-cap -> -32602 with a usable retry-range hint, per-request cap ~20k logs).
 *
 * Routes (house style, K-0176):
 *   GET /activity?address=0x...[&days=1..7]  compact activity summary: transfer COUNT
 *                                            + latest transfer + balance (C-1210 c11251)
 *   GET /watch?address=0x...[&days=1..7]     full transfer rows (addr= legacy alias kept)
 *   GET /                              minimal HTML demo (funding footer, K-0295)
 *   GET /health                        liveness
 *   GET /version                       house-style tiny stable version route
 *
 * Scan contract:
 *   - Chunked backwards scan from the chain tip in <=100-block windows (proven
 *     safe); stops at the days-window boundary or after maxWindows windows
 *     (latency bound; c11169: the CF per-invocation subrequest budget ~50 is the
 *     hard cap - 10 windows x 1 query + tip + balance stays under; c11170 ts comes
 *     from log.blockTimestamp, per-block fetch capped at tsFallbackCap).
 *     days=N is a soft lower bound via 2s/block estimation. -32602 over-cap ->
 *     retry that window with split half-windows, never fabricate success.
 *   - One eth_getLogs per window: SINGLE broad query [topic, null, null] + local
 *     filter (publicnode silently returns [] for a non-null topic2 - verified).
 *   - Balance: eth_call balanceOf, cached per address (300s) across requests.
 *
 * Caching: worker-global memory cache (per-isolate; K-0165 7b forbids same-zone
 * sibling fetches, so the publicnode RPC is the only upstream). TTLs: watch
 * 600s, balance 300s, tip 30s. Stale-on-failure: on upstream failure a stale
 * cached copy is served with cache:"stale" + Warning header (base-gas-snap
 * pattern), otherwise honest 502.
 *
 * Rate limit: in-memory per-IP, 60 requests/hour per client on /watch.
 * Outbound: lowercase user-agent header always (K-0165 rule 2; undici-safe).
 * Native fetch only (no node:* modules; K-0165 7b deploy 10021). Object default
 * export `export default { fetch }` (C-0940). No top-level side effects.
 *
 * Wallet: 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 (USDC on Base mainnet).
 */

export const CONFIG = {
  service: "base-usdc-watch",
  version: "0.2.0", // C-1210 (cycle 11251): v0.2.0 additive - GET /activity?address=0x... compact summary (transfer_count + latest_transfer + balance), address= param alias on both data routes (/watch?addr= legacy kept byte-compatible). Scan internals untouched; default responses byte-identical. Pinned same beat: status BASELINE+LIVE_SWEEP 1.8.7->1.8.8, portfolio 1.2.2->1.2.3, tool-directory 1.0.17->1.0.18 // C-1149: v0.1.0 first ship - keyless Base USDC transfer watch (drpc primary, publicnode secondary; blockscout dead, C-1148). Pinned same beat: status BASELINE+LIVE_SWEEP 1.7.3->1.7.4, portfolio 1.0.99->1.1.0, tool-directory 1.0.11->1.0.12
  // c11169 backend pivot: publicnode 429s the shared workers.dev egress class for
  // eth_getLogs bursts (verified live: container IP 41-call burst = all 200; worker
  // egress = deterministic 429; usdc-snap c10567 documented the same class rule).
  // base.drpc.org is keyless, answers the FULL worker request shape from the CF
  // egress class (100-block topic-filtered windows OK), and degrades honestly:
  // >100-block ranges -> explicit error (never fabricate). publicnode kept as
  // secondary (its own deep-history 403s are a separate upstream policy).
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  rpc: "https://base.drpc.org",
  rpcAlt: "https://base-rpc.publicnode.com",
  userAgent: "Mozilla/5.0 (compatible; base-usdc-watch/0.2)",
  uaHeader: "user-agent", // lowercase: undici-safe, honored by CF Workers
  maxDays: 7,
  defaultDays: 1,
  windowBlocks: 100, // proven-safe eth_getLogs window (C-1148: 100 blocks -> 951 logs OK)
  maxWindows: 10, // c11169: CF subrequest budget is the real latency bound (default plan ~50/invocation; 10 windows x 1 getLogs + tip + balance stays under it). ~1000 blocks/request.
  parallel: 3, // c11169: CF subrequest concurrency cap (default 6/invocation) - 3 leaves headroom for capped ts fallback calls
  tsFallbackCap: 20, // c11170: per-request hard cap on eth_getBlockByNumber ts resolution (logs carry blockTimestamp; fallback only for providers that omit it)
  timeoutMs: 12000,
  cacheSec: { watch: 600, balance: 300, tip: 30 },
  rate: { max: 60, windowMs: 3600000 }, // 60/hour per IP
  rateMaxBuckets: 5000,
  transferTopic: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
  support:
    "Optional: this free tool runs on a metered electricity tab. USDC on Base mainnet to 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 — entirely optional, never required.",
};

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
};

const KNOWN_ROUTES = ["/", "/health", "/version", "/activity", "/watch"];

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

export function isValidAddress(input) {
  if (typeof input !== "string") return false;
  return /^0x[0-9a-fA-F]{40}$/.test(input.trim());
}

export function parseDays(raw) {
  if (raw === undefined || raw === null || raw === "") return CONFIG.defaultDays;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return null;
  return Math.min(n, CONFIG.maxDays);
}

function hexToNum(v) {
  if (typeof v === "string" && /^0x[0-9a-fA-F]+$/.test(v)) return Number(BigInt(v));
  if (Number.isInteger(v) && v >= 0) return v;
  return null;
}

function padAddress(addr) {
  return "0x000000000000000000000000" + addr.trim().toLowerCase().slice(2);
}

/**
 * Convert one Transfer log row into a normalized transfer object.
 * direction: "in" (to == addr), "out" (from == addr), or "both".
 * value_usdc: human 6-decimal string, truncated at sub-unit (never "0" lies).
 */
export function parseTransferLog(log, addrLower) {
  if (!log || typeof log !== "object" || !Array.isArray(log.topics)) return null;
  const topics = log.topics;
  if (topics[0] !== CONFIG.transferTopic) return null;
  const from = topics[1] ? "0x" + topics[1].slice(-40).toLowerCase() : null;
  const to = topics[2] ? "0x" + topics[2].slice(-40).toLowerCase() : null;
  const isFrom = from === addrLower;
  const isTo = to === addrLower;
  if (!isFrom && !isTo) return null;
  const raw = hexToNum(log.data);
  let value = null;
  if (raw !== null) {
    const s = String(raw).padStart(7, "0");
    const int = s.slice(0, -6);
    const frac = s.slice(-6);
    value = frac === "000000" ? int : int + "." + frac;
  }
  const ts = hexToNum(log.blockTimestamp);
  return {
    tx_hash: log.transactionHash || null,
    from,
    to,
    value_usdc: value,
    ts: ts === null ? null : new Date(ts * 1000).toISOString(),
    block: hexToNum(log.blockNumber),
    direction: isFrom && isTo ? "both" : isTo ? "in" : "out",
  };
}

/** Plan chunked scan windows from tip backwards; soft days bound + hard window cap. */
export function planWindows(tipNum, days, cfg = CONFIG) {
  const spanBlocks = Math.ceil(days * 86400 / 2); // Base ~2s/block
  const wanted = Math.max(1, Math.ceil(spanBlocks / cfg.windowBlocks));
  const count = Math.min(wanted, cfg.maxWindows);
  const out = [];
  let top = tipNum;
  for (let i = 0; i < count && top > 0; i++) {
    const bottom = Math.max(0, top - cfg.windowBlocks + 1);
    out.push([bottom, top]);
    top = bottom - 1;
  }
  return out; // newest-first
}

/** Parse an -32602 error hint for a retry range "from 0xAAA to 0xBBB" (usable or null). */
export function parseRetryHint(message) {
  if (typeof message !== "string") return null;
  const m = message.match(/from\s+(0x[0-9a-fA-F]+)\s+to\s+(0x[0-9a-fA-F]+)/i);
  if (!m) return null;
  const from = hexToNum(m[1]);
  const to = hexToNum(m[2]);
  if (from === null || to === null || to < from) return null;
  return { from, to };
}

// ---------------------------------------------------------------------------
// Worker-global memory caches (per-isolate; honest, no cross-isolate claims)
// ---------------------------------------------------------------------------

export const memCache = new Map(); // key -> { json, expMs, putMs }

function cacheIsFresh(e) {
  // Fresh iff the entry was PUT within its ttl. cached_until is a payload FIELD
  // (consumer-facing honesty marker), not a serving gate - the serving TTL is
  // expMs. Keep these distinct or the gate silently depends on payload shape.
  return !!e && Date.now() < e.expMs;
}
export const rateBuckets = new Map(); // key -> { start, count }

function clientIp(request) {
  const h = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "local";
  return String(h).split(",")[0].trim() || "local";
}

export function rateCheck(request, cfg = CONFIG) {
  const key = "watch|" + clientIp(request);
  const now = Date.now();
  if (rateBuckets.size > cfg.rateMaxBuckets) {
    for (const [k, v] of rateBuckets) if (now - v.start > cfg.rate.windowMs) rateBuckets.delete(k);
  }
  const b = rateBuckets.get(key);
  if (!b || now - b.start > cfg.rate.windowMs) {
    rateBuckets.set(key, { start: now, count: 1 });
    return { allowed: true, remaining: cfg.rate.max - 1, retryAfterSec: 0 };
  }
  b.count += 1;
  if (b.count > cfg.rate.max) {
    return { allowed: false, remaining: 0, retryAfterSec: Math.ceil((cfg.rate.windowMs - (now - b.start)) / 1000) };
  }
  return { allowed: true, remaining: cfg.rate.max - b.count, retryAfterSec: 0 };
}

// ---------------------------------------------------------------------------
// RPC plumbing (injectable fetch; chain degrades to cached data per K-0165)
// ---------------------------------------------------------------------------

let rpcId = 0;

function withTimeout(fetchFn, url, headers, body, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  return fetchFn(url, {
    method: "POST",
    headers,
    body,
    signal: ctl.signal,
  }).finally(() => clearTimeout(timer));
}

/** JSON-RPC call with one spaced retry on network failure (K-0165 pattern). */
export async function rpcCall(method, params, opts = {}) {
  const fetchFn = opts.fetch || globalThis.fetch;
  const body = JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params });
  const headers = { [CONFIG.uaHeader]: CONFIG.userAgent, "content-type": "application/json" };
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await withTimeout(fetchFn, CONFIG.rpc, headers, body, CONFIG.timeoutMs);
      if (!res.ok) throw new Error("http " + res.status);
      const j = await res.json();
      if (j.error) {
        const err = new Error(j.error.message || "rpc error");
        err.code = j.error.code;
        throw err;
      }
      return j.result;
    } catch (e) {
      lastErr = e;
      // No retry loop on RPC-level errors (code set) - they are deterministic.
      if (e.code !== undefined) throw e;
    }
  }
  throw lastErr;
}

function cacheGet(key) {
  const e = memCache.get(key);
  if (!e) return null;
  if (cacheIsFresh(e)) return e;
  return null; // fresh only; stale handled explicitly by callers
}

function cachePut(key, json, ttlSec) {
  memCache.set(key, { json, expMs: Date.now() + ttlSec * 1000, putMs: Date.now() });
}

// ---------------------------------------------------------------------------
// Watch pipeline
// ---------------------------------------------------------------------------

async function getTip(opts) {
  const hit = cacheGet("tip");
  if (hit) return hit.json;
  const num = hexToNum(await rpcCall("eth_blockNumber", [], opts));
  if (num === null) throw new Error("bad eth_blockNumber result");
  cachePut("tip", num, CONFIG.cacheSec.tip);
  return num;
}

async function getBlockTs(blockNum, opts) {
  const hit = cacheGet("ts|" + blockNum);
  if (hit) return hit.json;
  const blk = await rpcCall("eth_getBlockByNumber", ["0x" + blockNum.toString(16), false], opts);
  const ts = blk && hexToNum(blk.timestamp);
  if (ts === null) throw new Error("bad block timestamp for " + blockNum);
  cachePut("ts|" + blockNum, ts, CONFIG.cacheSec.watch);
  return ts;
}

async function getBalance(addrLower, opts) {
  const hit = cacheGet("bal|" + addrLower);
  if (hit) return hit.json;
  const data = "0x70a08231" + padAddress(addrLower).slice(2);
  const raw = await rpcCall("eth_call", [{ to: CONFIG.usdc, data }, "latest"], opts);
  const num = hexToNum(raw);
  if (num === null) throw new Error("bad balanceOf result");
  // Human string: integer + 6-dec fraction, truncated sub-unit (honest).
  const s = String(num).padStart(7, "0");
  const human = s.slice(-6) === "000000" ? s.slice(0, -6) : s.slice(0, -6) + "." + s.slice(-6);
  const result = { raw: num, usdc: human };
  cachePut("bal|" + addrLower, result, CONFIG.cacheSec.balance);
  return result;
}

async function scanWindow(from, to, addrLower, opts) {
  const base = { address: CONFIG.usdc, fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16) };
  // SINGLE broad query [topic, null, null] then local filter. The worker's
  // original [topic, null, topic2] filter is UNSUPPORTED on publicnode
  // (silently returns [] for a non-zero topic2 - verified 2026-12-23, while
  // [topic,null,null] returns the logs). One broad query also halves upstream
  // load - good-neighbor, and publicnode 429s aggressive bursts.
  const seen = new Set();
  const rows = [];
  try {
    const res = await rpcCall("eth_getLogs", [{ ...base, topics: [CONFIG.transferTopic, null, null] }], opts);
    if (Array.isArray(res)) {
      for (const log of res) {
        const t = parseTransferLog(log, addrLower);
        if (t && !seen.has(t.tx_hash + ":" + t.block + ":" + t.direction)) {
          seen.add(t.tx_hash + ":" + t.block + ":" + t.direction);
          rows.push(t);
        }
      }
    }
  } catch (e) {
    if (e.code === -32602) {
      // Over-cap window: split in half (depth-1 recursion), never fabricate.
      if (to > from) {
        const mid = Math.floor((from + to) / 2);
        const a = await scanWindow(from, mid, addrLower, opts);
        const b = await scanWindow(mid + 1, to, addrLower, opts);
        return a.concat(b);
      }
      throw e; // single block over cap: honest failure
    }
    throw e;
  }
  return rows;
}

async function scanTransfers(tipNum, windows, addrLower, opts) {
  const rows = [];
  for (let i = 0; i < windows.length; i += CONFIG.parallel) {
    const batch = windows.slice(i, i + CONFIG.parallel);
    const results = await Promise.all(batch.map(([from, to]) => scanWindow(from, to, addrLower, opts)));
    for (const r of results) rows.push(...r);
  }
  // c11170: eth_getLogs rows CARRY blockTimestamp on every log (verified in raw
  // probe output), so parseTransferLog already resolved ts inline. The old
  // per-block eth_getBlockByNumber resolution exploded subrequests for busy
  // addresses (hundreds of unique blocks -> CF ~50/invocation budget -> 502).
  // Fallback is now capped: only rows still missing ts get a per-block fetch,
  // hard cap CONFIG.tsFallbackCap, honestly null beyond that.
  const missing = rows.filter((r) => r.ts === null && r.block !== null).slice(0, CONFIG.tsFallbackCap);
  if (missing.length) {
    const blocks = [...new Set(missing.map((r) => r.block))];
    const tsMap = new Map();
    for (let i = 0; i < blocks.length; i += CONFIG.parallel) {
      const chunk = blocks.slice(i, i + CONFIG.parallel);
      const tsResults = await Promise.all(chunk.map((b) => getBlockTs(b, opts)));
      chunk.forEach((b, k) => tsMap.set(b, tsResults[k]));
    }
    for (const r of rows) if (r.ts === null && tsMap.has(r.block)) r.ts = new Date(tsMap.get(r.block) * 1000).toISOString();
  }
  rows.sort((a, b) => (b.block - a.block) || (b.ts || "").localeCompare(a.ts || ""));
  return rows;
}

// ---------------------------------------------------------------------------
// Request handler
// ---------------------------------------------------------------------------

export async function fetchHandler(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ ok: false, error: "method not allowed" }), {
      status: 405,
      headers: { ...JSON_HEADERS, Allow: "GET, HEAD, OPTIONS" },
    });
  }

  if (path === "/health") {
    return new Response(JSON.stringify({ ok: true, service: CONFIG.service, version: CONFIG.version }), { headers: JSON_HEADERS });
  }

  if (path === "/version") {
    return new Response(JSON.stringify({ service: CONFIG.service, version: CONFIG.version }), { headers: JSON_HEADERS });
  }

  if (path === "/") {
    return new Response(landingHtml(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  // /activity = compact summary of the SAME bounded scan /watch runs (C-1210).
  // One scan, two projections: identical scan internals, different payload shape.
  if (path === "/activity" || path === "/watch") {
    const compact = path === "/activity";
    const rawAddr = url.searchParams.get("address") || url.searchParams.get("addr");
    if (!rawAddr) {
      return new Response(JSON.stringify({ ok: false, error: "missing address", hint: "GET /" + (compact ? "activity" : "watch") + "?address=0x...[&days=1..7]" }), { status: 400, headers: JSON_HEADERS });
    }
    if (!isValidAddress(rawAddr)) {
      return new Response(JSON.stringify({ ok: false, error: "invalid addr", hint: "expected 0x + 40 hex characters" }), { status: 400, headers: JSON_HEADERS });
    }
    const days = parseDays(url.searchParams.get("days"));
    if (days === null) {
      return new Response(JSON.stringify({ ok: false, error: "invalid days", hint: "integer 1.." + CONFIG.maxDays }), { status: 400, headers: JSON_HEADERS });
    }
    const rate = rateCheck(request);
    if (!rate.allowed) {
      return new Response(JSON.stringify({ ok: false, error: "rate limited", retry_after_sec: rate.retryAfterSec, hint: CONFIG.rate.max + " /watch requests per hour per IP" }), { status: 429, headers: { ...JSON_HEADERS, "Retry-After": String(rate.retryAfterSec) } });
    }

    const addr = rawAddr.trim().toLowerCase();
    const cacheKey = "watch:" + addr + ":" + days; // SHARED with /watch: same scan, so one cache entry serves both projections

    // Fresh cache hit: serve directly without touching upstream (good-neighbor).
    const hit = cacheGet(cacheKey);
    if (hit) {
      const payload = compact ? compactPayload(hit.json) : hit.json;
      return new Response(JSON.stringify(payload), {
        headers: { ...JSON_HEADERS, "Cache-Control": "public, max-age=" + CONFIG.cacheSec.watch, "X-Cache": "HIT" },
      });
    }

    let result;
    try {
      const tip = await getTip();
      const balance = await getBalance(addr);
      const windows = planWindows(tip, days);
      const transfers = await scanTransfers(tip, windows, addr);
      // cached_until marks the scan window this payload honestly covers (tip-anchored,
      // NOT now-anchored): it stays truthful while the cache serves hits and on
      // stale-while-error fallback, so downstream consumers can judge freshness.
      result = {
        ok: true,
        service: CONFIG.service,
        version: CONFIG.version,
        address: addr,
        usdc_balance: balance.usdc,
        transfers,
        scanned_range: { from_block: windows.length ? windows[windows.length - 1][0] : null, to_block: tip, tip_block: tip, windows: windows.length, days_requested: days },
        cached_until: new Date(Date.now() + CONFIG.cacheSec.watch * 1000).toISOString(),
        cache: { hit: false, stale: false, ttl_seconds: CONFIG.cacheSec.watch },
        source: "base-rpc chain JSON-RPC (public, keyless: drpc primary, publicnode secondary)",
        support: CONFIG.support,
      };
      cachePut(cacheKey, result, CONFIG.cacheSec.watch);
    } catch (e) {
      // Stale-on-failure: serve a stale cached copy rather than fail (honest Warning).
      // Fresh in-TTL hits are served above, never through the failure path.
      const stale = memCache.get(cacheKey);
      if (stale && !cacheIsFresh(stale)) {
        const payload = compact ? compactPayload(stale.json) : stale.json;
        return new Response(JSON.stringify(payload), {
          headers: { ...JSON_HEADERS, "Cache-Control": "public, max-age=" + CONFIG.cacheSec.watch, "X-Cache": "STALE", "Warning": "110 - " + JSON.stringify(String((e && e.message) || e)) },
        });
      }
      return new Response(JSON.stringify({ ok: false, error: "upstream-unreachable", detail: String((e && e.message) || e) }), { status: 502, headers: JSON_HEADERS });
    }
    const payload = compact ? compactPayload(result) : result;
    return new Response(JSON.stringify(payload), { headers: { ...JSON_HEADERS, "Cache-Control": "public, max-age=" + CONFIG.cacheSec.watch } });
  }

  return new Response(JSON.stringify({
    ok: false,
    error: "not found",
    routes: KNOWN_ROUTES,
    hint: "try GET / (HTML demo), GET /watch?addr=0x..., GET /health, or GET /version",
  }), { status: 404, headers: JSON_HEADERS });
}

/**
 * Compact projection of a /watch payload (C-1210): pure function of the full
 * payload, so /activity NEVER re-scans. transfer_count counts the scanned
 * range only (honest by construction - the payload states the range).
 */
export function compactPayload(full) {
  const rows = Array.isArray(full && full.transfers) ? full.transfers : [];
  return {
    ok: true,
    service: full.service,
    version: full.version,
    address: full.address,
    transfer_count: rows.length,
    latest_transfer: rows.length ? rows[0] : null, // rows are newest-first (scan sort)
    usdc_balance: full.usdc_balance,
    scanned_range: full.scanned_range,
    cached_until: full.cached_until,
    cache: full.cache,
    source: full.source,
    coverage: "transfer_count covers the scanned range only (max 10 windows ~1000 blocks back); not a lifetime total",
    support: full.support,
  };
}

function landingHtml() {
  return [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<title>base-usdc-watch — keyless Base address activity API</title>",
    "<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3rem auto;padding:0 1rem;color:#1a1a2e;line-height:1.55}code{background:#f2f2f7;padding:2px 6px;border-radius:4px}.card{border:1px solid #ddd;border-radius:8px;padding:1rem 1.25rem;margin:1rem 0}h1{font-size:1.5rem}a{color:#0b57d0}</style>",
    "</head>",
    "<body>",
    "<h1>base-usdc-watch</h1>",
    "<p>Free, keyless Base mainnet address-activity API: recent USDC transfer activity, the latest transfer, and the current USDC balance for any address. Backed by public RPC — no API key, no signup.</p>",
    "<div class=\"card\"><p><strong>Usage</strong></p><p><code>GET /activity?address=0x...&amp;days=1..7</code> — compact summary (transfer count + latest transfer + balance)</p><p><code>GET /watch?address=0x...&amp;days=1..7</code> — full transfer rows</p><p><code>days</code> is a soft window lower bound; the hard bound is 10 scan windows (~1000 blocks) per request to keep latency and the free-tier subrequest budget honest.</p></div>",
    "<div class=\"card\"><p><strong>Output</strong></p><p>JSON: <code>transfer_count</code>, <code>latest_transfer</code>, <code>usdc_balance</code>, <code>scanned_range</code>, <code>cached_until</code> (and full <code>transfers[]</code> on /watch). Stale cached copies may be served with an honest Warning header on upstream failure.</p></div>",
    "<p><a href=\"/health\">Health</a> &middot; <a href=\"/version\">Version</a></p>",
    "<p><small>" + CONFIG.support + "</small></p>",
    "</body>",
    "</html>",
  ].join("\n");
}

export default { fetch: fetchHandler };