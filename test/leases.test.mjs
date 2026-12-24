// The lease market's records (client/leases.mjs) and a host's pass
// (host/leases.mjs) over a market given block by block.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as sdk from "../vendor/lattice-sdk.js";
import { ENOUGH_BLOCKS, LEASE_POLICY, deliveredHashrate, formatLease, formatTerms, genesisKey, leaseKey, parseLease, parseTerms, renewLease, startLease } from "../client/leases.mjs";
import { moduleCID } from "../client/records.mjs";
import { launchPins } from "../host/launch.mjs";
import { genesisFiles, hostState, leasePass, SETTLED } from "../host/leases.mjs";
import { stop } from "../host/stop.mjs";
import { MODULE_CID, mint } from "./minted.mjs";

const who = (n) => sdk.accountFromPrivateKey(new Uint8Array(32).fill(n)).address;
const [HOST, ANN, BOB] = [who(1), who(2), who(3)], PATH = "Nexus/testnet/app";
const T = { price: 100n, period: 60n, throughput: 200000n, storage: 1000000n, hashrate: 5000n, sells: "new", under: ["Nexus", "Nexus/testnet"] }, TERMS = formatTerms(T);
const G1 = mint(PATH), G2 = mint(PATH, { timestamp: 1_800_000_001_000 });
const lease = (g, until, buyer, height) => ({ key: leaseKey(HOST, PATH), text: formatLease({ genesis: g.cid, until, buyer, hashrate: 5000n }), host: HOST, path: PATH, genesis: g.cid, until, buyer, hashrate: 5000n, live: until > height + 1n });
const market = (height, leases = [], left = []) => ({ height, offers: new Map([[HOST, TERMS]]), leases, left: async () => left.map((g) => g.cid), genesis: async (_, cid) => left.find((g) => g.cid === cid)?.value });

test("chain/spec-v4.json names chain/policy-v4.wasm", () => {
  const cid = moduleCID(sdk, readFileSync(new URL("../chain/policy-v4.wasm", import.meta.url)).toString("base64"));
  assert.equal(cid, LEASE_POLICY);
  assert.deepEqual(JSON.parse(readFileSync(new URL("../chain/spec-v4.json", import.meta.url))).wasmPolicies.map((p) => p.moduleCID), [cid]);
});

test("terms and leases read back as written, and nothing else parses", () => {
  assert.deepEqual(parseTerms(TERMS), T);
  for (const bad of [`${TERMS}\n`, TERMS.replace("sells new", "sells all"), TERMS.replace("price 100", "price 0"), TERMS.replace("period 60", "period 060"), TERMS.split("\nunder")[0], undefined]) assert.equal(parseTerms(bad), undefined);
  assert.deepEqual(parseLease(formatLease({ genesis: G1.cid, until: 5n, buyer: ANN, hashrate: 7n })), { genesis: G1.cid, until: 5n, buyer: ANN, hashrate: 7n });
  for (const bad of ["", `${G1.cid} 5 ${ANN}`, `${G1.cid} 05 ${ANN} 7`, `${G1.cid} 5 ${ANN} x`, `${G1.cid} 5 ${ANN} 7 8`, undefined]) assert.equal(parseLease(bad), undefined);
});

test("a buyer is stopped before signing what the host would not run", () => {
  const ask = (o = {}, m = market(10n)) => startLease(sdk, { m, host: HOST, terms: TERMS, path: PATH, value: G1.value, buyer: ANN, ...o });
  assert.equal(ask({ periods: 2n }).until, 131n); assert.deepEqual(ask({ periods: 2n }).payments, [{ to: HOST, amount: 200n }]);
  assert.throws(() => ask({ path: "Nexus/testnet/other" }), /would not run/, "a genesis for another path");
  assert.throws(() => ask({ terms: TERMS.replace("storage 1000000", "storage 1") }), /storage/);
  assert.throws(() => ask({ terms: TERMS.replace("sells new", "sells renewals") }), /only renewals/);
  assert.throws(() => ask({}, market(10n, [lease(G2, 50n, BOB, 10n)])), /leased at this host until market block 50/);
  assert.equal(ask({}, market(60n, [lease(G2, 50n, BOB, 60n)])).actions[1].oldValue, `${G2.cid} 50 ${BOB} 5000`, "an ended one is replaced");
  assert.equal(renewLease({ m: market(10n), lease: lease(G1, 50n, ANN, 10n), terms: TERMS }).until, 110n);
  assert.equal(renewLease({ m: market(90n), lease: lease(G1, 50n, ANN, 90n), terms: TERMS }).until, 151n, "a lapsed one from the next block");
  const less = { m: market(10n), lease: lease(G1, 50n, ANN, 10n), terms: TERMS.replace("hashrate 5000", "hashrate 1000") };
  assert.throws(() => renewLease({ ...less, payer: BOB }), /promises 1000 hashes a second, less than this lease's 5000: only its buyer/);
  assert.match(renewLease({ ...less, payer: ANN }).actions[1].newValue, / 1000$/);
});

/** A host over a node that runs the first genesis launched at a path until the path is dropped; `again` starts it anew on the same disk. */
function hostNode() {
  const n = { hosted: [], runs: new Map(), drops: 0, pins: new Set(["bafythesponsors"]), launches: [], logs: [], dir: mkdtempSync(join(tmpdir(), "lease-host-")) };
  n.again = (height) => { n.state = hostState({ height, hosted: n.hosted, files: genesisFiles(join(n.dir, "genesis")), pinned: launchPins(join(n.dir, "pins.json")) }); };
  n.again(0n);
  n.pass = (m) => leasePass({ sdk, m, self: HOST, state: n.state, running: async (p) => n.runs.get(p), log: (...a) => n.logs.push(a.join(" ")),
    list: async (paths) => { for (const p of n.hosted) if (!paths.includes(p)) { n.runs.delete(p); n.drops++; } n.hosted = paths; },
    rpc: async (route, body, method = body === undefined ? "GET" : "POST") => {
      if (route === "/child-blocks") {
        const p = body.chainPath.join("/"), cid = sdk.cidV1DagCbor(Buffer.from(body.block, "base64"));
        assert.ok(n.hosted.includes(p)); n.launches.push(cid); if (!n.runs.has(p)) n.runs.set(p, cid); return { body: { status: "tree" } };
      }
      if (method === "DELETE") n.pins.delete(route.slice(6)); else if (method === "POST") n.pins.add(body.cid);
      return { body: { pins: [...n.pins] } };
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
  assert.deepEqual((await n.pass(market(12n, [short(12n)], [G1]))).map((w) => w.key), [leaseKey(HOST, PATH), genesisKey(HOST, G1.cid)]);
  assert.deepEqual(n.hosted, [PATH]); await n.pass(market(11n + SETTLED)); assert.deepEqual(n.hosted, []);
});

const lease2 = (g, path, until, height) => ({ ...lease(g, until, BOB, height), path, key: leaseKey(HOST, path) });

test("a host starting again keeps its chains, and launches nothing from the market it already cleared", async () => {
  const n = hostNode();
  await n.pass(market(10n, [ANNS(10n)], [G1]));
  assert.deepEqual((await n.pass(market(10n + SETTLED, [ANNS(30n)], [G1]))).map((w) => w.key), [genesisKey(HOST, G1.cid)], "taken, so cleared");
  n.again(31n);
  await n.pass(market(31n)); assert.deepEqual(n.hosted, [PATH], "a lease missing at its first look drops nothing");
  n.runs.clear();   // the node lost its data: only the host's copy is left
  await n.pass(market(32n, [ANNS(32n)])); assert.equal(n.runs.get(PATH), G1.cid);
});

test("an ended lease's pins go, but not what another lease or the sponsor needs", async () => {
  const n = hostNode(), NOW = "Nexus/testnet/now", G3 = mint(NOW, { timestamp: 1_900_000_000_000 });
  await n.pass(market(10n, [lease(G1, 12n, ANN, 10n), lease2(G3, NOW, 500n, 10n)], [G1, G3]));
  assert.ok(n.pins.has(G1.cid) && n.pins.has(MODULE_CID));
  await n.pass(market(40n, [lease2(G3, NOW, 500n, 40n)]));
  assert.ok(!n.pins.has(G1.cid) && n.pins.has(G3.cid) && n.pins.has(MODULE_CID) && n.pins.has("bafythesponsors"));
  assert.deepEqual(readdirSync(join(n.dir, "genesis")), [`${G3.cid}.json`]);
  assert.deepEqual(n.hosted, [NOW]);
});

test("a lease whose genesis no node could start is said once, never hosted, and cleared off the market", async () => {
  const n = hostNode(), bad = { cid: G1.cid, value: "{}" }, other = lease2(G2, "Nexus/testnet/elsewhere", 500n, 10n);
  assert.deepEqual((await n.pass(market(10n, [ANNS(10n)], [bad]))).map((w) => w.key), [genesisKey(HOST, G1.cid)]);
  await n.pass(market(11n, [ANNS(11n)], [bad]));
  assert.deepEqual(n.hosted, []); assert.equal(n.logs.filter((l) => /cannot host/.test(l)).length, 1);
  await n.pass(market(12n, [other], [G2])); assert.deepEqual(n.hosted, [], "a genesis made for another path");
});

test("a lease with no contents left on the market is hosted all the same: peers may serve its chain", async () => {
  const n = hostNode(); await n.pass(market(10n, [ANNS(10n)])); assert.deepEqual(n.hosted, [PATH]); assert.deepEqual(n.launches, []);
});

test("a pass clears no more than fits in a block, whatever buyers left", async () => {
  const n = hostNode(), left = Array.from({ length: 5 }, (_, i) => ({ cid: `bafy${i}`, value: "x".repeat(150_000) }));
  assert.equal((await n.pass(market(10n, [], left))).length, 2);
  assert.equal((await n.pass(market(10n, [], [{ cid: "bafybig", value: "x".repeat(900_000) }]))).length, 1, "one too big for that goes alone");
});

test("`hearth stop` closes the offer past the seller's own waiting write: sent again, dearer when outbid, until it lands", async () => {
  // A market whose offer goes once a close pays more than what waits in the pool (fee 2); its state read by CID.
  const content = new Map(), put = (node) => { const bytes = sdk.encodeDagCbor(node), cid = sdk.cidV1DagCbor(bytes); content.set(cid, bytes); return { rawCID: cid }; };
  const empty = put({ count: 0, children: [] }), spec = put(JSON.parse(readFileSync(new URL("../chain/spec-v4.json", import.meta.url))));
  const block = (general, h) => put({ version: 1, transactions: empty, target: "0x1", nextTarget: "0x1", spec, parentState: empty, prevState: empty, children: empty, height: h, timestamp: h, nonce: 0,
    postState: put({ accountState: empty, depositState: empty, generalState: general, receiptState: empty }) }).rawCID;
  const open = block(put({ count: 1, children: [{ key: "o", value: put({ prefix: `offer/${HOST}`, value: TERMS, children: [] }) }] }), 5), gone = block(empty, 6);
  let tip = open; const fees = [];
  const fetchImpl = async (input, init) => {
    const url = new URL(input);
    if (url.pathname === "/transactions") {
      const paid = -sdkFee(JSON.parse(init.body)); fees.push(paid);
      if (paid <= 2) return Response.json({ error: "feeTooLow" }, { status: 400 });
      tip = gone; return Response.json({ transactionCID: "bafytx" });
    }
    if (url.pathname.startsWith("/volumes/")) { const cid = url.pathname.slice(9); return new Response(sdk.encodeVolumeArchive({ rootCID: cid, entries: [{ cid, bytes: content.get(cid) }] }), { headers: { "content-type": sdk.VOLUME_ARCHIVE_MEDIA_TYPE } }); }
    return Response.json({ "/api/block/latest": { hash: tip }, "/api/chain/spec": { targetBlockTime: "1000" }, "/api/chain/info": { minRelayFee: 1 }, [`/api/state/account/${HOST}`]: { balance: "50", nonce: "3" } }[url.pathname]);
  };
  const sdkFee = (payload) => { const text = JSON.stringify(payload); const m = /"delta":"?(-\d+)/.exec(text); assert.ok(m, text.slice(0, 400)); return Number(m[1]); };
  const done = await stop({ sdk, node: "http://127.0.0.1:1", fetchImpl, rpc: async () => { throw Object.assign(new Error(), { status: 404 }); }, privateKey: new Uint8Array(32).fill(1), market: "Nexus/testnet/hosts", every: 1, log: () => {} });
  assert.deepEqual(fees, [1, 2, 3]); assert.ok(done.closed && done.landed); assert.equal(done.paid.size, 0);
});

test("what a chain got counts every miner's blocks, up to now, and says nothing from too few", async () => {
  const now = 1_000_000_000, work = 1000n, target = (1n << 256n) / work - 1n;
  const chain = (n, end = now) => Array.from({ length: n }, (_, i) => ({ target, rewardRecipient: i % 2 ? ANN : BOB, timestamp: end - i * 1000 }));
  const got = (blocks) => deliveredHashrate({ recentBlocks: async (path, { since, max }) => { assert.deepEqual([path, since], [PATH, 5]); return blocks.slice(0, max); } }, PATH, { since: 5, now });
  assert.deepEqual(await got(chain(101)), { rate: 1000n, blocks: 101, last: now }, "a block of 1,000 hashes each second, by two miners");
  assert.equal((await got(chain(101, now - 100_000))).rate, 500n, "no block for as long again: half");
  assert.deepEqual(await got(chain(ENOUGH_BLOCKS - 1)), { blocks: ENOUGH_BLOCKS - 1, last: now });
  assert.deepEqual(await got([]), { blocks: 0, last: undefined });
});
