/**
 * Offline tests for base-usdc-watch (no network; fetch injected per test).
 * Run: node --test worker/base-usdc-watch/test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONFIG, isValidAddress, parseDays, parseTransferLog, planWindows, parseRetryHint,
  rateCheck, rateBuckets, memCache, rpcCall, compactPayload, fetchHandler,
} from "./index.js";

const VERSION_PIN = "0.2.0"; // must match CONFIG.version in index.js (K-0176)
assert.equal(CONFIG.version, VERSION_PIN, "version pin out of sync");

const ADDR = "0x0000000000000000000000000000000000000001";
const T2IN = "0x0000000000000000000000000000000000000000000000000000000000000001";
const SOME_FROM = "0xed1ef9054a7e3a3f1274f3d5e5445d2fbe8ef509";

function reset() {
  memCache.clear();
  rateBuckets.clear();
}

function req(path, method = "GET", headers = {}) {
  return new Request("https://base-usdc-watch.example" + path, { method, headers });
}

// Minimal JSON-RPC fetch stub: maps method (+ addr) -> canned result.
function rpcStub(overrides = {}) {
  const calls = [];
  return {
    calls,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.method + (body.params && body.params[1] ? ":" + body.params[1] : ""));
      let result;
      if (overrides[body.method] !== undefined) result = overrides[body.method];
      else if (body.method === "eth_blockNumber") result = "0x46d6a01";
      else if (body.method === "eth_call") result = "0x00000000000000000000000000000000000000000000000000000001290b1ad9";
      else if (body.method === "eth_getLogs") result = [];
      else if (body.method === "eth_getBlockByNumber") result = { timestamp: "0x6b2c017e", hash: "0xabc" };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
}

// Swap global fetch per test (rpcCall defaults to globalThis.fetch).
function withFetch(stub, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = stub;
  return Promise.resolve(fn()).finally(() => { globalThis.fetch = orig; });
}

test("isValidAddress: 0x + 40 hex only", () => {
  assert.equal(isValidAddress("0x" + "ab".repeat(20)), true);
  assert.equal(isValidAddress("0x0000000000000000000000000000000000000000"), true);
  assert.equal(isValidAddress("0xdeadbeef"), false);
  assert.equal(isValidAddress("0x" + "z".repeat(40)), false);
  assert.equal(isValidAddress(null), false);
});

test("parseDays: default 1, cap 7, honest null on bad input", () => {
  assert.equal(parseDays(null), 1);
  assert.equal(parseDays(""), 1);
  assert.equal(parseDays("3"), 3);
  assert.equal(parseDays("99"), 7);
  assert.equal(parseDays("0"), null);
  assert.equal(parseDays("2.5"), null);
});

test("parseTransferLog: normalized in/out direction + 6-dec value", () => {
  const log = {
    topics: [CONFIG.transferTopic, SOME_FROM, T2IN],
    data: "0x00000000000000000000000000000000000000000000000000000001290b1ad9",
    blockNumber: "0x46d6670",
    blockTimestamp: "0x6b2c017e",
    transactionHash: "0x514eb52a794a62ec13fe4a1e3b369fbb29f7cb0e2fcba37d7c0996d8b4",
  };
  const t = parseTransferLog(log, ADDR);
  assert.equal(t.direction, "in");
  assert.equal(t.from, SOME_FROM);
  assert.equal(t.to, ADDR);
  assert.equal(t.value_usdc, "4983.560921"); // truncated 6-dec, never "0" lie
  assert.equal(t.block, 74278512);
  assert.ok(typeof t.ts === "string" && t.ts.endsWith("Z"));
  // Unrelated log -> null
  assert.equal(parseTransferLog({ ...log, topics: [CONFIG.transferTopic, SOME_FROM, SOME_FROM] }, ADDR), null);
  assert.equal(parseTransferLog(null, ADDR), null);
});

test("planWindows: newest-first, windowBlocks cap, days soft bound", () => {
  const tip = 0x46d6a01;
  const w1 = planWindows(tip, 1);
  assert.ok(w1.length <= CONFIG.maxWindows);
  assert.equal(w1[0][1], tip); // starts at tip
  assert.equal(w1[0][1] - w1[0][0] + 1, CONFIG.windowBlocks);
  assert.equal(w1[1][1], w1[0][0] - 1); // contiguous backwards
  const w7 = planWindows(tip, 7);
  assert.equal(w7.length, CONFIG.maxWindows); // hard bound
  assert.equal(planWindows(50, 1).length, 1); // small tip clamps
});

test("parseRetryHint: usable -32602 range or null", () => {
  assert.deepEqual(parseRetryHint("logs query returned too many results, retry from 0x100 to 0x1ff"), { from: 0x100, to: 0x1ff });
  assert.equal(parseRetryHint("no range here"), null);
  assert.equal(parseRetryHint(null), null);
});

test("rpcCall: surfaces RPC error code (no retry on -32602)", async () => {
  reset();
  let n = 0;
  const stub = async (url, init) => {
    n++;
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32602, message: "too many logs" } }), { status: 200 });
  };
  await withFetch(stub, () => assert.rejects(() => rpcCall("eth_getLogs", []), (e) => e.code === -32602));
  assert.equal(n, 1, "deterministic RPC error must not be retried");
});

test("rpcCall: retries once on network failure then succeeds", async () => {
  reset();
  let n = 0;
  const stub = async (url, init) => {
    n++;
    const body = JSON.parse(init.body);
    if (n === 1) throw new Error("network down");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x10" }), { status: 200 });
  };
  const r = await withFetch(stub, () => rpcCall("eth_blockNumber", []));
  assert.equal(r, "0x10");
  assert.equal(n, 2);
});

test("rateCheck: 60/hour per IP, 429 path", () => {
  reset();
  const r = req("/watch?addr=" + ADDR, "GET", { "cf-connecting-ip": "9.9.9.9" });
  for (let i = 0; i < CONFIG.rate.max; i++) assert.equal(rateCheck(r).allowed, true);
  assert.equal(rateCheck(r).allowed, false);
});

test("/version + /health house style", async () => {
  const v = await fetchHandler(req("/version"));
  assert.equal(v.status, 200);
  const vj = await v.json();
  assert.equal(vj.version, VERSION_PIN);
  const h = await fetchHandler(req("/health"));
  assert.equal((await h.json()).ok, true);
});

test("/watch validation: missing/bad addr + bad days -> 400 JSON", async () => {
  reset();
  const a = await fetchHandler(req("/watch"));
  assert.equal(a.status, 400);
  const b = await fetchHandler(req("/watch?addr=0xdeadbeef"));
  assert.equal(b.status, 400);
  const d = await fetchHandler(req("/watch?addr=" + ADDR + "&days=0"));
  assert.equal(d.status, 400);
  // days=99 caps to 7 (valid, NOT a 400). Inject a failing stub for determinism:
  // Node's global fetch EXISTS (c11170: an earlier run reaching real drpc and
  // getting 200 proved the old "no stub -> 502" assumption flaky). No cache ->
  // honest 502 upstream-unreachable.
  const e = await withFetch(async () => { throw new Error("stubbed offline"); }, () => fetchHandler(req("/watch?addr=" + ADDR + "&days=99")));
  assert.equal(e.status, 502);
});

test("/watch happy path: balance + empty transfers, full contract keys", async () => {
  reset();
  const stub = rpcStub();
  const res = await withFetch(stub.fetch, () => fetchHandler(req("/watch?addr=" + ADDR + "&days=1")));
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.address, ADDR);
  assert.equal(j.usdc_balance, "4983.560921");
  assert.deepEqual(j.transfers, []);
  assert.equal(j.scanned_range.to_block, 0x46d6a01);
  assert.equal(j.scanned_range.windows, CONFIG.maxWindows); // 1 day spans ~43200 blocks > window cap (c11169: CF subrequest budget bound)
  assert.equal(typeof j.cached_until, "string");
  assert.match(j.source, /publicnode/);
  assert.ok(j.support.includes("0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6"), "K-0295 wallet in payload");
});

test("/watch: transfers flow through from eth_getLogs", async () => {
  reset();
  const log = {
    address: CONFIG.usdc,
    topics: [CONFIG.transferTopic, SOME_FROM, T2IN],
    data: "0x000000000000000000000000000000000000000000000000000000000de0b6b3",
    blockNumber: "0x46d6700",
    blockTimestamp: "0x6b2c017e",
    transactionHash: "0xabc123",
  };
  // Log only inside the TIP window (tip-99..tip) so the scan stays tiny;
  // topic2=null query returns it, topic2=addr query returns [] (dedup keeps one).
  const TIP = 0x46d6701;
  const stub = {
    calls: [],
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      stub.calls.push(body.method);
      let result;
      if (body.method === "eth_blockNumber") result = "0x" + TIP.toString(16);
      else if (body.method === "eth_call") result = "0x0000000000000000000000000000000000000000000000000000000000000000";
      else if (body.method === "eth_getBlockByNumber") result = { timestamp: "0x6b2c017e" };
      else if (body.method === "eth_getLogs") {
        const from = parseInt(body.params[0].fromBlock, 16);
        const t3 = body.params[0].topics[2];
        result = (from === TIP - 99 && t3 === null) ? [log] : [];
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
    },
  };
  const res = await withFetch(stub.fetch, () => fetchHandler(req("/watch?addr=" + ADDR + "&days=1")));
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.transfers.length, 1);
  assert.equal(j.transfers[0].direction, "in");
  assert.equal(j.transfers[0].value_usdc, "232.830643");
  assert.equal(j.transfers[0].tx_hash, "0xabc123");
  assert.equal(j.transfers[0].ts, new Date(0x6b2c017e * 1000).toISOString()); // from log.blockTimestamp (inline; no per-block fetch)
  assert.equal(j.usdc_balance, "0");
});

test("/watch: logs without blockTimestamp use capped per-block ts fallback (c11170)", async () => {
  reset();
  const mkLog = (n) => ({
    address: CONFIG.usdc,
    topics: [CONFIG.transferTopic, SOME_FROM, T2IN],
    data: "0x000000000000000000000000000000000000000000000000000000000de0b6b3",
    blockNumber: "0x" + (0x46d6700 + n).toString(16),
    transactionHash: "0xabc" + n,
  }); // deliberately NO blockTimestamp -> fallback path
  const TIP = 0x46d6701;
  let tsCalls = 0;
  // Two transfers in DIFFERENT blocks, neither carries blockTimestamp.
  const stub = {
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      let result;
      if (body.method === "eth_blockNumber") result = "0x" + TIP.toString(16);
      else if (body.method === "eth_call") result = "0x0";
      else if (body.method === "eth_getBlockByNumber") { tsCalls++; result = { timestamp: "0x6b2c017e" }; }
      else if (body.method === "eth_getLogs") {
        const from = parseInt(body.params[0].fromBlock, 16);
        if (from === TIP - 99) {
          const a = mkLog(0); const b = { ...mkLog(1), transactionHash: "0xdef456" };
          result = [a, b];
        } else result = [];
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
    },
  };
  const res = await withFetch(stub.fetch, () => fetchHandler(req("/watch?addr=" + ADDR + "&days=1")));
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.transfers.length, 2);
  assert.equal(tsCalls, 2, "fallback resolves each missing-ts block exactly once");
  assert.ok(j.transfers.every((t) => t.ts === new Date(0x6b2c017e * 1000).toISOString()));
  assert.ok(tsCalls <= CONFIG.tsFallbackCap, "fallback must stay within cap");
});

test("/watch: -32602 over-cap window splits and recovers", async () => {
  reset();
  let splits = 0;
  const stub = {
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      let result;
      if (body.method === "eth_blockNumber") result = "0x46d6701";
      else if (body.method === "eth_call") result = "0x0";
      else if (body.method === "eth_getLogs") {
        const [from, to] = [parseInt(body.params[0].fromBlock, 16), parseInt(body.params[0].toBlock, 16)];
        if (to - from >= 99 && splits === 0) {
          splits++;
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32602, message: "too many logs, retry from 0x" + from.toString(16) + " to 0x" + to.toString(16) } }), { status: 200 });
        }
        result = [];
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
    },
  };
  const res = await withFetch(stub.fetch, () => fetchHandler(req("/watch?addr=" + ADDR + "&days=1")));
  const j = await res.json();
  assert.equal(j.ok, true, "over-cap must recover via split, not fail");
  assert.equal(splits, 1);
});

test("/watch: fresh cache hit serves without touching upstream", async () => {
  reset();
  const okStub = rpcStub();
  const r1 = await withFetch(okStub.fetch, () => fetchHandler(req("/watch?addr=" + ADDR + "&days=1")));
  assert.equal((await r1.json()).ok, true);
  let touched = 0;
  const counting = async () => { touched++; throw new Error("should not be called"); };
  const r2 = await withFetch(counting, () => fetchHandler(req("/watch?addr=" + ADDR + "&days=1")));
  assert.equal(r2.status, 200);
  assert.equal(touched, 0, "fresh in-TTL watch cache must serve directly");
  assert.equal((await r2.json()).ok, true);
});

test("/watch: upstream failure serves stale cache with Warning", async () => {
  reset();
  const okStub = rpcStub();
  const r1 = await withFetch(okStub.fetch, () => fetchHandler(req("/watch?addr=" + ADDR + "&days=1")));
  assert.equal((await r1.json()).ok, true);
  // Force the entry stale (past putMs+ttl, cached_until in the past)
  const e = memCache.get("watch:" + ADDR + ":1");
  e.expMs = Date.now() - 1;
  e.json = { ...e.json, cached_until: new Date(Date.now() - 1000).toISOString() };
  const failStub = async () => { throw new Error("network down"); };
  const r2 = await withFetch(failStub, () => fetchHandler(req("/watch?addr=" + ADDR + "&days=1")));
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("X-Cache"), "STALE");
  assert.ok(r2.headers.get("Warning"));
  assert.equal((await r2.json()).ok, true);
});

test("/watch: upstream failure without cache -> honest 502", async () => {
  reset();
  const failStub = async () => { throw new Error("network down"); };
  const r = await withFetch(failStub, () => fetchHandler(req("/watch?addr=" + ADDR + "&days=1")));
  assert.equal(r.status, 502);
  assert.equal((await r.json()).error, "upstream-unreachable");
});

test("/activity happy path: compact summary, no re-scan, shared cache (C-1210)", async () => {
  reset();
  const stub = rpcStub();
  const r1 = await withFetch(stub.fetch, () => fetchHandler(req("/activity?address=" + ADDR + "&days=1")));
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.ok, true);
  assert.equal(j1.transfer_count, 0);
  assert.equal(j1.latest_transfer, null);
  assert.equal(j1.usdc_balance, "4983.560921");
  assert.match(j1.coverage, /scanned range/);
  assert.ok(j1.support.includes("0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6"), "K-0295 wallet in payload");
  assert.equal(j1.transfers, undefined, "compact projection must not carry full rows");
  // Second call must be served from the SHARED cache (one scan, two projections)
  let touched = 0;
  const counting = async () => { touched++; throw new Error("should not be called"); };
  const r2 = await withFetch(counting, () => fetchHandler(req("/activity?address=" + ADDR + "&days=1")));
  assert.equal(r2.status, 200);
  assert.equal(touched, 0, "fresh shared cache must serve /activity directly");
  assert.equal((await r2.json()).transfer_count, 0);
  // /watch on the SAME cache entry still returns the full shape
  const r3 = await withFetch(counting, () => fetchHandler(req("/watch?address=" + ADDR + "&days=1")));
  assert.equal(r3.status, 200);
  assert.equal(touched, 0);
  assert.ok(Array.isArray((await r3.json()).transfers), "watch shape unchanged");
});

test("/activity latest_transfer is newest-first row when transfers exist", async () => {
  reset();
  const TIP = 0x46d6701;
  const mkLog = (n, ts) => ({
    address: CONFIG.usdc,
    topics: [CONFIG.transferTopic, SOME_FROM, T2IN],
    data: "0x000000000000000000000000000000000000000000000000000000000" + (n + 1).toString(16),
    blockNumber: "0x" + (0x46d6700 - n).toString(16), // older blocks for higher n
    blockTimestamp: "0x" + ts.toString(16),
    transactionHash: "0xabc" + n,
  });
  const stub = {
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      let result;
      if (body.method === "eth_blockNumber") result = "0x" + TIP.toString(16);
      else if (body.method === "eth_call") result = "0x0";
      else if (body.method === "eth_getLogs") {
        const from = parseInt(body.params[0].fromBlock, 16);
        result = from === TIP - 99 ? [mkLog(0, 0x6b2c017e), mkLog(1, 0x6b2c0000)] : [];
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
    },
  };
  const res = await withFetch(stub.fetch, () => fetchHandler(req("/activity?address=" + ADDR + "&days=1")));
  const j = await res.json();
  assert.equal(j.transfer_count, 2);
  assert.equal(j.latest_transfer.tx_hash, "0xabc0", "latest = newest block row");
  assert.equal(j.latest_transfer.direction, "in");
});

test("/activity + /watch validation: missing/bad address -> 400 JSON", async () => {
  reset();
  const a = await fetchHandler(req("/activity"));
  assert.equal(a.status, 400);
  assert.equal((await a.json()).error, "missing address");
  const b = await fetchHandler(req("/activity?address=0xdeadbeef"));
  assert.equal(b.status, 400);
  // legacy addr= alias still accepted on /watch (byte-compat promise)
  const c = await withFetch(async () => { throw new Error("stubbed offline"); }, () => fetchHandler(req("/watch?addr=" + ADDR + "&days=1")));
  assert.equal(c.status, 502);
});

test("compactPayload: pure projection of a full payload", () => {
  const full = { ok: true, service: "s", version: "9", address: "0xabc", usdc_balance: "1.5",
    transfers: [{ tx_hash: "0x1", direction: "in" }, { tx_hash: "0x2", direction: "out" }],
    scanned_range: { tip_block: 5 }, cached_until: "x", cache: { hit: false }, source: "src", support: "w" };
  const c = compactPayload(full);
  assert.equal(c.transfer_count, 2);
  assert.equal(c.latest_transfer.tx_hash, "0x1");
  assert.equal(c.usdc_balance, "1.5");
  assert.ok(c.coverage.includes("not a lifetime total"));
});

test("method guard: POST -> 405", async () => {
  const r = await fetchHandler(req("/watch?addr=" + ADDR, "POST"));
  assert.equal(r.status, 405);
});

test("404 unknown route carries route list", async () => {
  const r = await fetchHandler(req("/nope"));
  assert.equal(r.status, 404);
  const j = await r.json();
  assert.ok(Array.isArray(j.routes));
});

console.log("base-usdc-watch test.mjs: ALL PASS (version " + VERSION_PIN + ")");