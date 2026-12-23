// The lease market's records (client/leases.mjs) and a host's pass
// (host/leases.mjs) over a market given block by block.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as sdk from "../vendor/lattice-sdk.js";
import { formatLease, formatTerms, genesisKey, leaseKey, parseLease, parseTerms, renewLease, startLease } from "../client/leases.mjs";
import { moduleCID } from "../client/records.mjs";
import { leasePass, SETTLED } from "../host/leases.mjs";
import { mint } from "./minted.mjs";

const who = (n) => sdk.accountFromPrivateKey(new Uint8Array(32).fill(n)).address;
const [HOST, ANN, BOB] = [who(1), who(2), who(3)], PATH = "Nexus/testnet/app";
const T = { price: 100n, period: 60n, throughput: 200000n, storage: 1000000n, blocks: HOST, sells: "new", under: ["Nexus", "Nexus/testnet"] }, TERMS = formatTerms(T);
const G1 = mint(PATH), G2 = mint(PATH, { timestamp: 1_800_000_001_000 });
const lease = (g, until, buyer, height) => ({ key: leaseKey(HOST, PATH), text: formatLease({ genesis: g.cid, until, buyer }), host: HOST, path: PATH, genesis: g.cid, until, buyer, live: until > height + 1n });
const market = (height, leases = [], left = []) => ({ height, offers: new Map([[HOST, TERMS]]), leases, left: async () => left.map((g) => g.cid), genesis: async (_, cid) => left.find((g) => g.cid === cid)?.value });

test("chain/spec-v4.json names chain/policy-v4.wasm", () => {
  const cid = moduleCID(sdk, readFileSync(new URL("../chain/policy-v4.wasm", import.meta.url)).toString("base64"));
  assert.deepEqual(JSON.parse(readFileSync(new URL("../chain/spec-v4.json", import.meta.url))).wasmPolicies.map((p) => p.moduleCID), [cid]);
});

test("terms and leases read back as written, and nothing else parses", () => {
  assert.deepEqual(parseTerms(TERMS), T);
  for (const bad of [`${TERMS}\n`, TERMS.replace("sells new", "sells all"), TERMS.replace("price 100", "price 0"), TERMS.replace("period 60", "period 060"), TERMS.split("\nunder")[0], undefined]) assert.equal(parseTerms(bad), undefined);
  assert.deepEqual(parseLease(formatLease({ genesis: G1.cid, until: 5n, buyer: ANN })), { genesis: G1.cid, until: 5n, buyer: ANN });
  for (const bad of ["", `${G1.cid} 5`, `${G1.cid} 05 ${ANN}`, `${G1.cid} 5 ${ANN} x`, undefined]) assert.equal(parseLease(bad), undefined);
});

test("a buyer is stopped before signing what the host would not run", () => {
  const ask = (o = {}, m = market(10n)) => startLease(sdk, { m, host: HOST, terms: TERMS, path: PATH, value: G1.value, buyer: ANN, ...o });
  assert.equal(ask({ periods: 2n }).until, 131n); assert.deepEqual(ask({ periods: 2n }).payments, [{ to: HOST, amount: 200n }]);
  assert.throws(() => ask({ path: "Nexus/testnet/other" }), /would not run/, "a genesis for another path");
  assert.throws(() => ask({ terms: TERMS.replace("storage 1000000", "storage 1") }), /storage/);
  assert.throws(() => ask({ terms: TERMS.replace("sells new", "sells renewals") }), /only renewals/);
  assert.throws(() => ask({}, market(10n, [lease(G2, 50n, BOB, 10n)])), /leased at this host until market block 50/);
  assert.equal(ask({}, market(60n, [lease(G2, 50n, BOB, 60n)])).actions[1].oldValue, `${G2.cid} 50 ${BOB}`, "an ended one is replaced");
  assert.equal(renewLease({ m: market(10n), lease: lease(G1, 50n, ANN, 10n), terms: TERMS }).until, 110n);
  assert.equal(renewLease({ m: market(90n), lease: lease(G1, 50n, ANN, 90n), terms: TERMS }).until, 151n, "a lapsed one from the next block");
});

/** A host over a node that runs the first genesis launched at a path until the path is dropped. */
function hostNode() {
  const n = { hosted: [], runs: new Map(), drops: 0, kept: new Map(), launched: new Map(), dropped: new Set(), seen: new Map() };
  n.pass = (m) => leasePass({ sdk, m, self: HOST, kept: n.kept, launched: n.launched, dropped: n.dropped, seen: n.seen, running: async (p) => n.runs.get(p),
    list: async (paths) => { for (const p of n.hosted) if (!paths.includes(p)) { n.runs.delete(p); n.drops++; } n.hosted = paths; },
    rpc: async (route, body) => {
      if (route === "/child-blocks") { const p = body.chainPath.join("/"); assert.ok(n.hosted.includes(p)); if (!n.runs.has(p)) n.runs.set(p, sdk.cidV1DagCbor(Buffer.from(body.block, "base64"))); return { body: { status: "tree" } }; }
      return { body: { pins: [] } };
    } });
  return n;
}
const ANNS = (h) => lease(G1, 500n, ANN, h), BOBS = (h) => lease(G2, 500n, BOB, h);

test("a lease gone for a few blocks, or replaced for a few, costs its chain nothing", async () => {
  const n = hostNode();
  await n.pass(market(10n, [ANNS(10n)], [G1])); assert.equal(n.runs.get(PATH), G1.cid);
  await n.pass(market(11n)); await n.pass(market(12n, [ANNS(12n)], [G1]));
  await n.pass(market(13n, [BOBS(13n)], [G2])); await n.pass(market(20n, [BOBS(20n)], [G2])); await n.pass(market(21n, [ANNS(21n)], [G1])); await n.pass(market(80n, [ANNS(80n)], [G1]));
  await n.pass(market(81n, [BOBS(81n)], [G2])); await n.pass(market(82n, [ANNS(82n)], [G1]));   // seen before, and back for a moment
  assert.equal(n.runs.get(PATH), G1.cid); assert.equal(n.drops, 0);
});

test("a replacement that settles is run instead, once", async () => {
  const n = hostNode();
  await n.pass(market(10n, [ANNS(10n)], [G1])); await n.pass(market(11n, [BOBS(11n)], [G2]));
  await n.pass(market(11n + SETTLED, [BOBS(31n)], [G2])); assert.equal(n.drops, 1); await n.pass(market(32n, [BOBS(32n)], [G2])); assert.equal(n.runs.get(PATH), G2.cid);
  n.runs.set(PATH, G1.cid); // a heavier chain, served by others, comes back
  for (let h = 33n; h < 120n; h += 10n) await n.pass(market(h, [BOBS(h)], [G2]));
  assert.equal(n.drops, 1, "not dropped again and again");
});

test("what ended is dropped and cleared after it settles, its genesis too when never taken", async () => {
  const n = hostNode(), short = (h) => lease(G1, 12n, ANN, h);
  assert.deepEqual(await n.pass(market(10n, [short(10n)], [G1])), []);
  assert.deepEqual((await n.pass(market(12n, [short(12n)], [G1]))).map((w) => w.key), [genesisKey(HOST, G1.cid), leaseKey(HOST, PATH)]);
  assert.deepEqual(n.hosted, [PATH]); await n.pass(market(11n + SETTLED)); assert.deepEqual(n.hosted, []);
});
