// The lease market's records (client/leases.mjs) and a host's pass
// (host/leases.mjs) over a market given block by block.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as sdk from "../vendor/lattice-sdk.js";
import { LEASE_POLICY, deliveredHashrate, leaseMarket, offerKey, promiseState, formatLease, formatTerms, genesisKey, leaseKey, parseLease, parseTerms, renewLease, startLease } from "../client/leases.mjs";
import { formatOrderValue, moduleCID, parseOrderValue } from "../client/records.mjs";
import { launchPins } from "../host/launch.mjs";
import { genesisFiles, hostState, leasePass, SETTLED } from "../host/leases.mjs";
import { stop } from "../host/stop.mjs";
import { offerSent } from "../host/hearth.mjs";
import { list as listState, volumeLoader } from "../client/state.mjs";
import { MODULE_CID, mint } from "./minted.mjs";

const who = (n) => sdk.accountFromPrivateKey(new Uint8Array(32).fill(n)).address;
const [HOST, ANN, BOB] = [who(1), who(2), who(3)], PATH = "Nexus/testnet/app";
const T = { price: 100n, period: 60n, throughput: 200000n, storage: 1000000n, hashrate: 5000n, sells: "new", under: ["Nexus", "Nexus/testnet"] }, TERMS = formatTerms(T);
const G1 = mint(PATH), G2 = mint(PATH, { timestamp: 1_800_000_001_000 });
// The minted chains: 1 MB blocks a minute, 1 MB of new state a block.
const NEEDS = { throughput: 16667n, storage: 1000000n };
const lease = (g, until, buyer, height, more = {}) => { const l = { genesis: g.cid, until, buyer, hashrate: 5000n, ...NEEDS, ...more }; return { key: leaseKey(HOST, PATH), text: formatLease(l), host: HOST, path: PATH, ...l, live: until > height + 1n }; };
const market = (height, leases = [], left = []) => ({ height, offers: new Map([[HOST, TERMS]]), leases, left: async () => left.map((g) => g.path ?? PATH), genesis: async (_, path) => left.find((g) => (g.path ?? PATH) === path)?.value });

test("chain/spec-v4.json names chain/policy-v4.wasm", () => {
  const cid = moduleCID(sdk, readFileSync(new URL("../chain/policy-v4.wasm", import.meta.url)).toString("base64"));
  assert.equal(cid, LEASE_POLICY);
  assert.deepEqual(JSON.parse(readFileSync(new URL("../chain/spec-v4.json", import.meta.url))).wasmPolicies.map((p) => p.moduleCID), [cid]);
});

test("terms and leases read back as written, and nothing else parses", () => {
  assert.deepEqual(parseTerms(TERMS), T);
  for (const bad of [`${TERMS}\n`, TERMS.replace("sells new", "sells all"), TERMS.replace("price 100", "price 0"), TERMS.replace("period 60", "period 060"), TERMS.split("\nunder")[0], undefined]) assert.equal(parseTerms(bad), undefined);
  const L = { genesis: G1.cid, until: 5n, buyer: ANN, hashrate: 7n, throughput: 8n, storage: 9n }; assert.deepEqual(parseLease(formatLease(L)), L);
  for (const bad of ["", `${G1.cid} 5 ${ANN} 7 8`, `${G1.cid} 05 ${ANN} 7 8 9`, `${G1.cid} 5 ${ANN} x 8 9`, `${G1.cid} 5 ${ANN} 7 8 9 10`, `${G1.cid} 5 ${ANN} 7 8 `, undefined]) assert.equal(parseLease(bad), undefined);
});

test("a buyer is stopped before signing what the host would not run", async () => {
  const ask = (o = {}, m = market(10n)) => startLease(sdk, { m, host: HOST, terms: TERMS, path: PATH, value: G1.value, buyer: ANN, ...o });
  const two = await ask({ periods: 2n }); assert.equal(two.until, 131n); assert.deepEqual(two.payments, [{ to: HOST, amount: 200n }]);
  assert.equal(two.actions[1].newValue, `${G1.cid} 131 ${ANN} 5000 16667 1000000`, "it says what the chain needs, rounded up");
  await assert.rejects(ask({ path: "Nexus/testnet/other" }), /would not run/, "a genesis for another path");
  await assert.rejects(ask({ terms: TERMS.replace("storage 1000000", "storage 1") }), /storage/);
  await assert.rejects(ask({ terms: TERMS.replace("sells new", "sells renewals") }), /only renewals/);
  await assert.rejects(ask({}, market(10n, [lease(G2, 50n, BOB, 10n)])), /leased at this host until market block 50/);
  const over = await ask({}, market(60n, [lease(G2, 50n, BOB, 60n)], [G2]));
  assert.equal(over.actions[1].oldValue, lease(G2, 50n, BOB, 60n).text, "an ended one is replaced"); assert.equal(over.actions[2].oldValue, G2.value, "and what it left");
  await assert.rejects(ask({}, market(60n, [lease(G1, 50n, ANN, 60n)])), /your lease of this chain has ended/);
  const big = mint(PATH), padded = JSON.stringify({ ...JSON.parse(big.value), proofs: Array(8).fill("AAAA".repeat(20_000)) });
  await assert.rejects(ask({ value: padded }), /480,000 bytes/);
  assert.equal(renewLease({ m: market(10n), lease: lease(G1, 50n, ANN, 10n), terms: TERMS }).until, 110n);
  assert.equal(renewLease({ m: market(90n), lease: lease(G1, 50n, ANN, 90n), terms: TERMS }).until, 151n, "a lapsed one from the next block");
  const less = { m: market(10n), lease: lease(G1, 50n, ANN, 10n), terms: TERMS.replace("hashrate 5000", "hashrate 1000") };
  assert.throws(() => renewLease({ ...less, payer: BOB }), /promises 1 kH\/s, less than this lease's 5 kH\/s: only its buyer/);
  assert.equal(parseLease(renewLease({ ...less, payer: ANN }).actions[1].newValue).hashrate, 1000n);
  assert.equal(parseLease(renewLease({ ...less, terms: TERMS.replace("hashrate 5000", "hashrate 9000"), payer: BOB }).actions[1].newValue).hashrate, 5000n, "at the rate it has: a higher one costs all the time left");
  assert.throws(() => renewLease({ ...less, terms: TERMS.replace("storage 1000000", "storage 9"), payer: ANN }), /no longer takes chains as large/);
});

/** A host over a node that runs the first genesis launched at a path until the path is dropped; `again` starts it anew on the same disk. */
function hostNode() {
  const n = { hosted: [], runs: new Map(), drops: 0, pins: new Set(["bafythesponsors"]), launches: [], logs: [], dir: mkdtempSync(join(tmpdir(), "lease-host-")) };
  n.again = (height) => { n.state = hostState({ height, hosted: n.hosted, files: genesisFiles(join(n.dir, "genesis")), pinned: launchPins(join(n.dir, "pins.json")) }); };
  n.again(0n);
  n.pass = (m) => leasePass({ sdk, m, self: HOST, state: n.state, others: () => n.sold ?? [], running: async (p) => n.runs.get(p), log: (...a) => n.logs.push(a.join(" ")),
    list: async (paths) => { for (const p of n.hosted) if (!paths.includes(p)) { n.runs.delete(p); n.drops++; } n.hosted = paths; },
    rpc: async (route, body, method = body === undefined ? "GET" : "POST") => {
      if (route === "/child-blocks") {
        const p = body.chainPath.join("/"), cid = sdk.cidV1DagCbor(Buffer.from(body.block, "base64"));
        if (n.refuses === p) throw new Error("400: no");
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

test("a replacement that settles is run instead; a heavier chain nobody leased is left out, and the lease tried again now and then", async () => {
  const n = hostNode();
  await n.pass(market(10n, [ANNS(10n)], [G1])); await n.pass(market(11n, [BOBS(11n)], [G2]));
  await n.pass(market(11n + SETTLED, [BOBS(31n)], [G2])); assert.equal(n.drops, 1); await n.pass(market(32n, [BOBS(32n)], [G2])); assert.equal(n.runs.get(PATH), G2.cid);
  n.runs.set(PATH, G1.cid); // a heavier chain, served by others, comes back
  await n.pass(market(40n, [BOBS(40n)], [G2])); assert.equal(n.drops, 1, "as long to lead as the first had");
  for (let h = 52n; h < 110n; h += 10n) await n.pass(market(h, [BOBS(h)], [G2]));
  assert.equal(n.drops, 2, "not dropped again and again"); assert.deepEqual(n.hosted, []);
  await n.pass(market(130n, [BOBS(130n)], [G2])); assert.equal(n.runs.get(PATH), G2.cid, "the rival is gone: the lease is served again, unasked");
  for (let h = 140n; h < 400n; h += 10n) await n.pass(market(h, [BOBS(h)], [G2])); assert.equal(n.runs.get(PATH), G2.cid); assert.equal(n.drops, 2);
});

test("a file in the host's folder that is not one of its copies stops nothing", async () => {
  const n = hostNode(); await n.pass(market(10n, [ANNS(10n)], [G1]));
  for (const [name, text] of [["old", G2.value], ["torn", '{"id":'], ["odd", '{"id":"x","value":"{}"}']]) writeFileSync(join(n.dir, "genesis", `${name}.json`), text);
  n.again(11n); n.runs.clear(); for (const h of [12n, 40n, 80n]) await n.pass(market(h, [ANNS(h)])); assert.equal(n.runs.get(PATH), G1.cid);
});

test("a chain hosted before a restart is trusted only when it is the one leased", async () => {
  for (const [genesis, kept] of [[G1.cid, [PATH]], [G2.cid, []], [null, []]]) { const n = hostNode(); n.hosted = [{ path: PATH, genesis }]; n.again(10n); n.hosted = [PATH]; await n.pass(market(11n, [ANNS(11n)])); await n.pass(market(40n, [ANNS(40n)])); assert.deepEqual(n.hosted, kept); }
});

test("what ended is dropped and cleared after it settles, its genesis too when never taken", async () => {
  const n = hostNode(), short = (h) => lease(G1, 12n, ANN, h);
  assert.deepEqual(await n.pass(market(10n, [short(10n)], [G1])), []);
  assert.deepEqual((await n.pass(market(12n, [short(12n)], [G1]))).map((w) => w.key), [leaseKey(HOST, PATH), genesisKey(HOST, PATH)]);
  assert.deepEqual(n.hosted, [PATH]); await n.pass(market(11n + SETTLED)); assert.deepEqual(n.hosted, []);
});

const lease2 = (g, path, until, height) => ({ ...lease(g, until, BOB, height), path, key: leaseKey(HOST, path) });

test("a host starting again keeps its chains, and launches nothing from the market it already cleared", async () => {
  const n = hostNode();
  await n.pass(market(10n, [ANNS(10n)], [G1]));
  assert.deepEqual((await n.pass(market(10n + SETTLED, [ANNS(30n)], [G1]))).map((w) => w.key), [genesisKey(HOST, PATH)], "taken, so cleared");
  n.again(31n);
  await n.pass(market(31n)); assert.deepEqual(n.hosted, [PATH], "a lease missing at its first look drops nothing");
  n.runs.clear();   // the node lost its data: only the host's copy is left
  await n.pass(market(32n, [ANNS(32n)])); assert.equal(n.runs.get(PATH), G1.cid);
});

test("an ended lease's pins go, but not what another lease or the sponsor needs", async () => {
  const n = hostNode(), NOW = "Nexus/testnet/now", G3 = mint(NOW, { timestamp: 1_900_000_000_000 });
  await n.pass(market(10n, [lease(G1, 12n, ANN, 10n), lease2(G3, NOW, 500n, 10n)], [G1, { ...G3, path: NOW }]));
  assert.ok(n.pins.has(G1.cid) && n.pins.has(MODULE_CID));
  await n.pass(market(40n, [lease2(G3, NOW, 500n, 40n)]));
  assert.ok(!n.pins.has(G1.cid) && n.pins.has(G3.cid) && n.pins.has(MODULE_CID) && n.pins.has("bafythesponsors"));
  assert.deepEqual(readdirSync(join(n.dir, "genesis")).map((f) => f.split("-")[0]), [`${G3.cid}`]);
  assert.deepEqual(n.hosted, [NOW]);
});

test("a lease with no genesis, or a bad one, is said once and not hosted; its buyer may still leave a good one", async () => {
  const n = hostNode(), bad = { value: "{}" };
  assert.deepEqual(await n.pass(market(10n, [ANNS(10n)], [bad])), [], "left for its buyer to replace"); await n.pass(market(11n, [ANNS(11n)], [bad]));
  assert.deepEqual(n.hosted, []); assert.equal(n.logs.filter((l) => /cannot host/.test(l)).length, 1);
  await n.pass(market(12n, [ANNS(12n)])); assert.match(n.logs.at(-1), /its genesis is not on the market/);
  await n.pass(market(13n, [ANNS(13n)], [G1])); assert.equal(n.runs.get(PATH), G1.cid);
});

test("another's lease naming the same genesis, before or beside it, keeps nobody's chain from running", async () => {
  const EVES = "Nexus/testnet/0eve", eve = (h, until = 500n) => lease2(G1, EVES, until, h), junk = { path: EVES, value: "garbage" };
  const beside = hostNode(); await beside.pass(market(10n, [eve(10n), ANNS(10n)], [junk, G1])); assert.equal(beside.runs.get(PATH), G1.cid); assert.deepEqual(beside.hosted, [PATH]);
  const before = hostNode(); await before.pass(market(10n, [eve(10n)], [junk])); await before.pass(market(11n, [eve(11n), ANNS(11n)], [junk, G1])); assert.equal(before.runs.get(PATH), G1.cid);
  await before.pass(market(12n, [eve(12n), ANNS(12n)], [{ ...G1, path: EVES }, G1])); assert.deepEqual(before.hosted, [PATH], "nor is the genesis run at another path");
});

test("one genesis proven at two paths, leased by two buyers, runs at both, each from its own copy", async () => {
  // No premine, so nothing in the genesis names its path: Eve can prove Ann's at hers.
  for (const EVES of ["Nexus/testnet/0eve", "Nexus/testnet/zeve"]) {
    const n = hostNode(), a = mint(PATH), e = mint(EVES); assert.equal(a.cid, e.cid);
    const leases = (h) => [lease(a, 500n, ANN, h), lease2(e, EVES, 500n, h)].sort((x, y) => (x.key < y.key ? -1 : 1)), left = [a, { ...e, path: EVES }];
    await n.pass(market(10n, leases(10n), left)); assert.deepEqual([n.runs.get(PATH), n.runs.get(EVES)], [a.cid, a.cid]);
    n.again(11n); n.runs.clear(); await n.pass(market(12n, leases(12n))); assert.deepEqual([n.runs.get(PATH), n.runs.get(EVES)], [a.cid, a.cid], "and again after a restart");
    assert.equal(n.logs.filter((l) => /did not take|cannot host/.test(l)).length, 0);
  }
});

test("a lease that changes what its chain needs is judged again, by the copy the host kept", async () => {
  const n = hostNode(); await n.pass(market(10n, [ANNS(10n)], [G1])); assert.deepEqual(n.hosted, [PATH]);
  const less = (h) => lease(G1, 900n, ANN, h, { throughput: 1n, storage: 1n });
  await n.pass(market(11n, [less(11n)])); assert.match(n.logs.at(-1), /cannot host .*above/); await n.pass(market(40n, [less(40n)])); assert.deepEqual(n.hosted, []);
  n.again(41n); await n.pass(market(42n, [less(42n)])); assert.deepEqual(n.hosted, []);
});

test("a genesis its buyer sends again is taken when the host lost its copy", async () => {
  const n = hostNode(); n.hosted = [PATH]; n.again(10n);
  await n.pass(market(11n, [ANNS(11n)])); assert.equal(n.runs.get(PATH), undefined); await n.pass(market(12n, [ANNS(12n)], [G1])); assert.equal(n.runs.get(PATH), G1.cid);
});

test("a chain that needs more than its lease says is not hosted, whatever the host sells now", async () => {
  const n = hostNode(); await n.pass(market(10n, [lease(G1, 500n, ANN, 10n, { storage: 999_999n })], [G1])); assert.deepEqual(n.hosted, []); assert.match(n.logs.at(-1), /cannot host .*storage/);
});

test("a chain hosted before a restart that lost the host's copy goes on while it is paid", async () => {
  const n = hostNode(); n.hosted = [PATH]; n.runs.set(PATH, G1.cid); n.again(10n);
  await n.pass(market(11n, [ANNS(11n)])); assert.deepEqual(n.hosted, [PATH]); assert.equal(n.runs.get(PATH), G1.cid);
});

test("a pass clears no more than fits in a block, whatever buyers left", async () => {
  const n = hostNode(), left = Array.from({ length: 5 }, (_, i) => ({ path: `Nexus/${i}`, value: "x".repeat(150_000) }));
  assert.equal((await n.pass(market(10n, [], left))).length, 2);
  assert.equal((await n.pass(market(10n, [], [{ path: "Nexus/big", value: "x".repeat(900_000) }]))).length, 1, "one too big for that goes alone");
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

/** What a reader makes of `blocks`, newest first, of a chain that started `age` ms ago; `complete` says they reach back a day. */
const NOW = 1_000_000_000, DAY = 86_400_000, targetFor = (work) => (1n << 256n) / work - 1n;
const got = (blocks, { complete = false, age = 9 * DAY } = {}) => deliveredHashrate({ recentBlocks: async () => Object.assign([...blocks], { complete }), spec: async () => ({ targetBlockTime: 1000n }), timestamp: async (cid) => { assert.equal(cid, G1.cid); return NOW - age; } }, PATH, { genesis: G1.cid, since: NOW - DAY, now: NOW });
const chain = (n, { end = NOW, every = 1000, work = () => 1000n } = {}) => Array.from({ length: n }, (_, i) => ({ target: targetFor(work(i)), rewardRecipient: i % 2 ? ANN : BOB, timestamp: end - i * every }));

test("what a chain got counts every miner's blocks, up to now", async () => {
  assert.deepEqual(await got(chain(101)), { rate: 1000n, blocks: 100, last: NOW, started: NOW - 9 * DAY, warming: false, proven: false }, "a block of 1,000 hashes each second, by two miners");
  assert.equal((await got(chain(101, { end: NOW - 100_000 }))).rate, 500n, "no block for as long again: half");
  assert.equal((await got(chain(48, { every: 1_800_000 }), { complete: true })).rate, 48_000n * 1000n / BigInt(DAY), "a slow chain, over the whole day");
});

test("a promise is short only past bad luck, and kept only from enough blocks", async () => {
  const says = async (blocks, promised, o) => promiseState(await got(blocks, o), promised);
  assert.equal(await says(chain(201), 1000n), "kept"); assert.equal(await says(chain(201), 1100n), "kept", "a tenth under, over 200 blocks, is chance");
  assert.equal(await says(chain(201), 1300n), "short");
  assert.equal(await says(chain(11), 1500n), "few"); assert.equal(await says(chain(11), 5000n), "short", "ten blocks tell a fifth from the whole");
  assert.equal(await says([], 1n, { complete: true }), "short", "not one block all day");
  assert.equal(await says(chain(20, { end: NOW - DAY / 2 }), 1000n), "short", "nobody mines it since noon");
});

test("a new chain is warming up while its blocks outrun its block time, for a day at most", async () => {
  const says = async (n, every, age) => promiseState(await got(chain(n, { every }), { age, complete: true }), 1_000_000n);
  assert.equal(await says(201, 100, DAY / 2), "warming", "ten times too fast"); assert.equal(await says(201, 100, 2 * DAY), "short", "an old chain has no excuse");
  assert.equal(await says(201, 500, DAY / 2), "short", "near enough its pace to be measured");
  assert.equal(await says(20, 1000, DAY / 2), "warming"); assert.equal(await says(1, 1000, 5000), "warming", "a genesis alone");
});

test("a genesis that says it is older than its chain does not put its host in the wrong", async () => {
  // Read back to block 1, a few hours ago, though its genesis says nine days.
  const blocks = chain(201), numbered = blocks.map((b, i) => ({ ...b, height: BigInt(blocks.length - i) }));
  const g = await got(numbered, { complete: true });
  assert.equal(g.rate, 1000n, "over the time it ran, not the whole day");
  assert.equal(g.started, numbered.at(-1).timestamp);
  assert.equal(promiseState(g, 1000n), "kept");
});

/** Eve's genesis at `path`, its spec holding a map nested `depth` deep (encoded by hand: the SDK's encoder recurses). */
function nested(path, depth) {
  const v = parseOrderValue(mint(path).value), volume = sdk.decodeVolumeArchive(v.genesis, Buffer.from(v.volumes[v.genesis], "base64"));
  const block = sdk.decodeDagCbor(volume.entries.find((e) => e.cid === v.genesis).bytes);
  const spec = Buffer.from(sdk.encodeDagCbor({ a: 0n, maxNumberOfTransactionsPerBlock: 1000n, maxStateGrowth: 1000n, maxBlockSize: 1000n, premine: 0n, targetBlockTime: 1000n, initialReward: 1n, halvingInterval: 1n, halfLife: 1n }));
  const at = spec.indexOf(Buffer.from([0x61, 0x61, 0x00])), bytes = Buffer.concat([spec.subarray(0, at + 2), Buffer.from("a16161".repeat(depth), "hex"), Buffer.of(0), spec.subarray(at + 3)]), specCID = sdk.cidV1DagCbor(bytes);
  const own = sdk.encodeDagCbor({ ...block, spec: { rawCID: specCID } }), cid = sdk.cidV1DagCbor(own), archive = (rootCID, entries) => Buffer.from(sdk.encodeVolumeArchive({ rootCID, entries })).toString("base64");
  const { [v.genesis]: _, [block.spec.rawCID]: __, ...rest } = v.volumes;
  return { cid, value: formatOrderValue({ genesis: cid, volumes: { ...rest, [cid]: archive(cid, [...volume.entries.filter((e) => e.cid !== v.genesis), { cid, bytes: own }]), [specCID]: archive(specCID, [{ cid: specCID, bytes }]) }, modules: {}, proofs: v.proofs }) };
}

test("a genesis nested as deep as it likes costs its own lease only", async () => {
  const EVES = "Nexus/testnet/0eve";
  for (let depth = 500; depth <= 9000; depth += 250) {
    const n = hostNode(), g = nested(EVES, depth);
    await n.pass(market(10n, [lease2(g, EVES, 500n, 10n), ANNS(10n)], [{ ...g, path: EVES }, G1]));
    assert.equal(n.runs.get(PATH), G1.cid); assert.deepEqual(n.hosted, [PATH]);
  }
});

test("a host runs only its own leases, and one launch the node refuses does not stop the next", async () => {
  const n = hostNode(), A = "Nexus/testnet/a", B = "Nexus/testnet/b", a = mint(A), b = mint(B);
  const theirs = { ...lease(G1, 500n, ANN, 10n), host: BOB, key: leaseKey(BOB, PATH) };
  n.refuses = A;
  await n.pass(market(10n, [theirs, lease2(a, A, 500n, 10n), lease2(b, B, 500n, 10n)], [G1, { ...a, path: A }, { ...b, path: B }]));
  assert.deepEqual(n.hosted, [A, B]); assert.equal(n.runs.get(B), b.cid);
  n.refuses = undefined;
  await n.pass(market(11n, [theirs, lease2(a, A, 500n, 11n), lease2(b, B, 500n, 11n)])); assert.equal(n.runs.get(A), a.cid);
});

test("a chain the node loses while the seller runs is launched again", async () => {
  const n = hostNode();
  for (const h of [10n, 40n]) await n.pass(market(h, [ANNS(h)], [G1]));
  n.runs.clear(); await n.pass(market(41n, [ANNS(41n)])); assert.equal(n.runs.get(PATH), G1.cid);
});

test("a rival chain seen for a moment costs the leased one nothing; one that stays is dropped", async () => {
  const n = hostNode();
  for (const h of [10n, 200n]) await n.pass(market(h, [ANNS(h)], [G1]));
  n.runs.set(PATH, G2.cid); await n.pass(market(201n, [ANNS(201n)])); await n.pass(market(210n, [ANNS(210n)]));
  n.runs.set(PATH, G1.cid); await n.pass(market(211n, [ANNS(211n)])); assert.equal(n.drops, 0);
  n.runs.set(PATH, G2.cid); for (const h of [212n, 225n]) await n.pass(market(h, [ANNS(h)])); assert.equal(n.drops, 0, "counted from when it leads again");
  await n.pass(market(212n + SETTLED, [ANNS(212n + SETTLED)])); assert.equal(n.drops, 1);
});

test("an ended lease still on the market can be renewed: its chain runs again from the host's copy", async () => {
  const n = hostNode();
  await n.pass(market(10n, [lease(G1, 12n, ANN, 10n)], [G1]));
  await n.pass(market(60n, [lease(G1, 12n, ANN, 60n)])); assert.deepEqual(n.hosted, []);
  await n.pass(market(61n, [ANNS(61n)])); assert.equal(n.runs.get(PATH), G1.cid);
});

test("an ended lease leaves the pins its node's sponsor sold", async () => {
  const n = hostNode(); n.sold = [MODULE_CID];
  await n.pass(market(10n, [lease(G1, 12n, ANN, 10n)], [G1])); await n.pass(market(60n));
  assert.ok(!n.pins.has(G1.cid) && n.pins.has(MODULE_CID));
});

test("what a buyer wrote reaches the seller's log without control characters", async () => {
  const n = hostNode(); await n.pass(market(10n, [ANNS(10n)], [{ value: '{"\\u001b[2Jx":1,"\\u001b[2Jx":2}' }]));
  assert.match(n.logs.at(-1), /cannot host .*duplicate key/); assert.doesNotMatch(n.logs.at(-1), /[\u0000-\u001f]/);
});

test("nodes that fail together while a market is listed fail that read, not the process", async () => {
  const nodes = { root: { count: 3, children: ["a", "b", "c"].map((key) => ({ key, value: { rawCID: key } })) }, a: { prefix: "a", value: "1", children: [] } };
  const volumes = { get: async (cid) => { await new Promise((ok) => setTimeout(ok, cid === "a" ? 20 : 1)); if (!nodes[cid]) throw new Error("fetch failed"); return { bytes: (c) => (c === cid ? nodes[cid] : undefined) }; } };
  let lost; const watch = (e) => { lost = e; };
  process.on("unhandledRejection", watch);
  await assert.rejects(async () => { for await (const _ of listState(volumeLoader(volumes, (x) => x), "root", "")); }, /fetch failed/);
  await new Promise((ok) => setTimeout(ok, 30));
  process.off("unhandledRejection", watch); assert.equal(lost, undefined);
});

/** A reader over a general state holding `records`, counting what is read of it. */
function stateReader(records, height = 10n) {
  const content = new Map(), put = (node) => { const bytes = sdk.encodeDagCbor(node), cid = sdk.cidV1DagCbor(bytes); content.set(cid, bytes); return { rawCID: cid }; };
  const node = (entries, prefix) => {
    const groups = new Map();
    for (const [k, v] of entries) if (k !== "") groups.set(k[0], [...(groups.get(k[0]) ?? []), [k, v]]);
    const children = [...groups].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, some]) => {
      let common = some[0][0]; for (const [k] of some) while (!k.startsWith(common)) common = common.slice(0, -1);
      return { key, value: put(node(some.map(([k, v]) => [k.slice(common.length), v]), common)) };
    }), own = entries.find(([k]) => k === "");
    return { ...(prefix === undefined ? { count: entries.length } : { prefix }), ...(own ? { value: own[1] } : {}), children };
  };
  const root = put(node([...records])).rawCID, r = { reads: 0 };
  r.volumes = { get: async (cid) => { r.reads++; const bytes = content.get(cid); return { has: (c) => c === cid, bytes: (c) => (c === cid ? bytes : undefined), rootBytes: () => bytes }; } };
  r.tip = async () => ({ height, hash: "bafytip", state: { generalStateCID: root } });
  return r;
}

test("a host reads its own offer and leases, however many strangers fill the market; a page reads so many, and what it asks for", async () => {
  const mine = leaseKey(HOST, PATH), text = formatLease({ genesis: G1.cid, until: 500n, buyer: ANN, hashrate: 5000n, ...NEEDS });
  const records = new Map([[offerKey(HOST), TERMS], [offerKey(BOB), TERMS], [mine, text], ...Array.from({ length: 2000 }, (_, i) => [leaseKey(BOB, `Nexus/x${i}`), text])]);
  const host = stateReader(records), m = await leaseMarket(sdk, host, "Nexus/m", { host: HOST });
  assert.deepEqual([[...m.offers.keys()], m.leases.map((l) => l.key), m.complete], [[HOST], [mine], true]);
  assert.ok(host.reads < 40, `${host.reads} reads`);
  const all = await leaseMarket(sdk, stateReader(records), "Nexus/m"); assert.deepEqual([all.offers.size, all.leases.length, all.complete], [2, 2001, true]);
  const last = [...records.keys()].filter((k) => k.startsWith("lease/")).sort().at(-1), page = await leaseMarket(sdk, stateReader(records), "Nexus/m", { max: 100, keys: [last, mine, "lease/none/x"] });
  assert.equal(page.complete, false); assert.ok(page.leases.length <= 102);
  for (const key of [last, mine]) assert.equal(page.leases.filter((l) => l.key === key).length, 1, key);
});

test("`hearth stop` waits for an offer sent just before it, and closes it", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "offer-")), "offer.json"), sent = offerSent(file);
  assert.equal(sent.read(), undefined); sent.mark(3n); assert.equal(sent.read().nonce, 3n);
  const empty = stateReader(new Map()), open = stateReader(new Map([[offerKey(HOST), TERMS]]));
  const content = async (cid) => { for (const s of [empty, open]) { const b = (await s.volumes.get(cid)).rootBytes(); if (b) return b; } return blocks.get(cid); };
  const blocks = new Map(), put = (node) => { const bytes = sdk.encodeDagCbor(node), cid = sdk.cidV1DagCbor(bytes); blocks.set(cid, bytes); return { rawCID: cid }; };
  const none = put({ count: 0, children: [] }), spec = put(JSON.parse(readFileSync(new URL("../chain/spec-v4.json", import.meta.url))));
  const block = async (s, h) => put({ version: 1, transactions: none, target: "0x1", nextTarget: "0x1", spec, parentState: none, prevState: none, children: none, height: h, timestamp: h, nonce: 0,
    postState: put({ accountState: none, depositState: none, generalState: { rawCID: (await s.tip()).state.generalStateCID }, receiptState: none }) }).rawCID;
  const before = await block(empty, 5), offered = await block(open, 6), closed = await block(empty, 7);
  let reads = 0, closes = 0;
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/transactions") { closes++; return Response.json({ transactionCID: "bafytx" }); }
    if (url.pathname.startsWith("/volumes/")) { const cid = url.pathname.slice(9); return new Response(sdk.encodeVolumeArchive({ rootCID: cid, entries: [{ cid, bytes: await content(cid) }] }), { headers: { "content-type": sdk.VOLUME_ARCHIVE_MEDIA_TYPE } }); }
    if (url.pathname === "/api/block/latest") return Response.json({ hash: closes ? closed : ++reads > 4 ? offered : before });
    return Response.json({ "/api/chain/spec": { targetBlockTime: "1000" }, "/api/chain/info": { minRelayFee: 1 }, [`/api/state/account/${HOST}`]: { balance: "50", nonce: "3" } }[url.pathname]);
  };
  const run = (pending) => stop({ sdk, node: "http://127.0.0.1:1", fetchImpl, rpc: async () => { throw Object.assign(new Error(), { status: 404 }); }, privateKey: new Uint8Array(32).fill(1), market: "Nexus/testnet/hosts", every: 1, pending, log: () => {} });
  const done = await run(sent.read); assert.ok(done.closed && done.landed); assert.equal(closes, 1);
  sent.clear(); assert.equal(sent.read(), undefined);
});
