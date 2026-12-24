// The lease market end to end on two real nodes, A and B, that both mine: a
// race, a launch, terms changed under a buyer, renewals only, a network split
// that sells one path twice, and an ended lease taken over.
//
//   LATTICE=<dir>/lattice [SPLIT=bob] node test/e2e-leases.mjs     (lattice-node and lattice-miner beside it)
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as sdk from "../vendor/lattice-sdk.js";
import { loadGenesis } from "../vendor/lattice-genesis.js";
import { chainSpec, mintGenesis } from "../app/genesis.mjs";
import { reader } from "../client/market.mjs";
import { recordsBody, submit } from "../client/tx.mjs";
import { formatTerms, genesisKey, leaseMarket, offerKey, renewLease, startLease } from "../client/leases.mjs";
import { authedFetch, operatorRPC, ordered } from "../host/hearth.mjs";
import { launchPins } from "../host/launch.mjs";
import { genesisFiles, hostState, leasePass } from "../host/leases.mjs";
import { buildTransferBody } from "./devnet-tx.mjs";

const LATTICE = process.env.LATTICE, MARKET = "Nexus/testnet/hosts", PARENT = "Nexus/testnet";
const { buildChildGenesis } = await loadGenesis(readFileSync(new URL("../vendor/lattice-genesis.wasm", import.meta.url)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), t0 = Date.now();
const say = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
const account = () => { const privateKey = sdk.generatePrivateKey(); return { privateKey, address: sdk.accountFromPrivateKey(privateKey).address }; };
const [miner, host, ann, bob, eve] = Array.from({ length: 5 }, account);
const name = new Map([[host, "host"], [ann, "ann"], [bob, "bob"], [eve, "eve"]]);
async function until(label, condition, seconds = 300) {
  let last;
  for (const end = Date.now() + seconds * 1000; ;) {
    try { const v = await condition(); if (v) return v; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`timed out: ${label}${last ? ` (${last.message})` : ""}`);
    await sleep(500);
  }
}

function makeNode(label, base) {
  const root = mkdtempSync(`${tmpdir()}/lease-${label}-`);
  const n = { label, root, url: `http://127.0.0.1:${base + 2}`, listen: base };
  n.lattice = (...args) => execFileSync(LATTICE, [...args, "--root", root], { encoding: "utf8" });
  n.configure = (change) => { const f = `${root}/lattice.json`, t = JSON.parse(readFileSync(f, "utf8")); Object.assign(t, change); writeFileSync(f, JSON.stringify(t, null, 2)); };
  const cookie = () => readFileSync(join(root, "chains/Nexus/.cookie"), "utf8").trim().replace(/^[^:]*:/, "");
  n.rpc = operatorRPC(() => `http://127.0.0.1:${base + 1}`, authedFetch(cookie));
  n.up = async () => {
    const out = openSync(join(root, "node.log"), "a");
    n.process = spawn(LATTICE, ["up", "--root", root], { stdio: ["ignore", out, out] });
    await until(`node ${label}`, async () => (await fetch(`${n.url}/health`)).ok, 120);
  };
  n.down = async () => { const p = n.process, gone = new Promise((r) => p.once("exit", r)); p.kill("SIGTERM"); await gone; };
  n.mine = (recipients) => { writeFileSync(join(root, "miner.json"), JSON.stringify({ worker: "cpu", workers: 1, batchSize: 100000, recipients }));
    const out = openSync(join(root, "mine.log"), "a");
    n.miner = spawn(join(dirname(LATTICE), "lattice-miner"), ["run", "--node", `http://127.0.0.1:${base + 1}`, "--cookie-file", join(root, "chains/Nexus/.cookie"), "--config", join(root, "miner.json")], { stdio: ["ignore", out, out] });
  };
  n.peers = async () => Number(/^lattice_overlay_peers(?:\{[^}]*\})? (\d+)/m.exec(await (await authedFetch(cookie)(`http://127.0.0.1:${base + 1}/metrics`)).text())?.[1]);
  n.r = reader(sdk, n.url);
  n.market = () => leaseMarket(sdk, n.r, MARKET);
  n.lattice("init");
  n.id = /[0-9a-f]{64}/.exec(n.lattice("identity"))[0];
  n.configure({ listen: base, rpc: base + 1, publicRead: base + 2, webSocket: 0, publicSubmit: true, publicSubmitRate: 1000, minRelayFee: 1, publicReadExpensiveRate: 1000, peers: [] });
  return n;
}
const balance = async (n, who, path = MARKET) => (await n.r.account(path, who.address)).balance;
const health = async (n, path) => (await fetch(`${n.url}/health?chainPath=${encodeURIComponent(path)}`)).json();
/** Signs `actions` and `payments` at `who`'s nonce and sends them to `n`: the transaction's CID. */
const send = async (n, who, { actions, payments }, fee = 1n) => submit(sdk, n.url, recordsBody({ signer: who.address, nonce: (await n.r.account(MARKET, who.address)).nonce, chainPath: MARKET.split("/"), actions, payments, fee }), who.privateKey);
const refused = async (promise) => { try { await promise; } catch (e) { return e.message; } throw new Error("it was taken"); };
const leaseAt = (m, path) => m.leases.find((l) => l.path === path);
const spec = chainSpec({ maxBlockSize: 100000, targetBlockTime: 5000, maxStateGrowth: 100000, maxNumberOfTransactionsPerBlock: 100, premineCoin: 1000 });
const mint = async (n, path, buyer, s = spec) => mintGenesis(buildChildGenesis, { spec: s, path, premineTo: buyer.address, parentStateCID: (await n.r.tip(PARENT)).block.postStateCID });
const order = async (n, buyer, path, periods = 1n) => { const g = await mint(n, path, buyer), m = await n.market(); return { ...g, ...startLease(sdk, { m, host: host.address, terms: m.offers.get(host.address), path, value: g.value, buyer: buyer.address, periods }) }; };

const A = makeNode("a", 26140), B = makeNode("b", 26240);
let stopped = false, hosting;
try {
  const marketSpec = join(A.root, "market-spec.json");
  writeFileSync(marketSpec, JSON.stringify({ ...JSON.parse(readFileSync(new URL("../chain/spec-v4.json", import.meta.url))), targetBlockTime: 2000 }));
  A.lattice("child", "create", PARENT);
  A.lattice("child", "create", MARKET, "--spec", marketSpec, "--policy-module", new URL("../chain/policy-v4.wasm", import.meta.url).pathname, "--premine-to", ann.address);
  B.configure({ peers: [`${A.id}@127.0.0.1:${A.listen}`], hostedChains: [PARENT, MARKET] });
  await A.up(); A.mine({ Nexus: miner.address, [PARENT]: miner.address, [MARKET]: miner.address });
  await until("the market's premine", async () => await balance(A, ann) > 0n);
  await B.up();
  await until("B to sync the market", async () => (await A.market()).height - (await B.market()).height <= 2n);
  for (const who of [bob, eve, host]) {
    const before = (await A.r.account(MARKET, ann.address)).nonce;
    await submit(sdk, A.url, buildTransferBody({ from: ann.address, to: who.address, amount: 10000n, nonce: before, chainPath: MARKET.split("/"), fee: 1n }), ann.privateKey);
    await until(`coin for ${name.get(who)}`, async () => await balance(B, who) === 10000n);
  }
  // A new chain's first blocks come as fast as they can be made, until its difficulty catches up.
  await until("the market's pace to settle", async () => { const h = (await A.market()).height; await sleep(10000); return (await A.market()).height - h <= 10n; }, 600);
  say("two nodes synced; everyone holds coin");

  // ---- the offer ----
  let terms = formatTerms({ price: 100n, period: 60n, throughput: 200000n, storage: 1000000n, hashrate: 1000n, sells: "new", under: [PARENT] });
  const setTerms = async (text) => {
    const m = await A.market(), old = m.offers.get(host.address);
    await send(A, host, { actions: [{ key: offerKey(host.address), ...(old ? { oldValue: old } : {}), newValue: text }], payments: [] });
    await until("the offer", async () => (await B.market()).offers.get(host.address) === text && (await A.market()).offers.get(host.address) === text);
    terms = text;
  };
  await setTerms(terms);
  say("free assert of the offer:", (await refused(send(B, eve, { actions: [{ key: offerKey(host.address), oldValue: terms, newValue: terms }], payments: [] }))).slice(0, 110));
  const big = await mint(A, `${PARENT}/big`, ann, { ...spec, maxStateGrowth: 2000000 }), now = await A.market();
  assert.throws(() => startLease(sdk, { m: now, host: host.address, terms, path: `${PARENT}/big`, value: big.value, buyer: ann.address }), /storage/);
  say("a genesis over the host's limits is refused before signing");

  // ---- a race for one path, one buyer at each node ----
  const APP = `${PARENT}/app`, start = { ann: await balance(A, ann), bob: await balance(A, bob) };
  const [x, y] = await Promise.all([order(A, ann, APP), order(B, bob, APP)]);
  const sent = await Promise.allSettled([send(A, ann, x), send(B, bob, y)]);
  const lease = await until("a lease", async () => leaseAt(await A.market(), APP) && leaseAt(await B.market(), APP));
  const [winner, loser] = lease.buyer === ann.address ? [ann, bob] : [bob, ann];
  const from = (await A.market()).height;
  await until("five more blocks", async () => (await A.market()).height >= from + 5n);
  assert.equal(await balance(A, loser), start[name.get(loser)]); assert.equal(await balance(A, winner), start[name.get(winner)] - 101n);
  say(`race: ${name.get(winner)} holds ${APP} to ${lease.until}; ${name.get(loser)} paid nothing (${sent.map((s) => (s.status === "fulfilled" ? "pooled" : s.reason.message.slice(0, 60))).join(" / ")})`);

  // ---- the host runs it ----
  const state = hostState({ height: (await A.market()).height, files: genesisFiles(join(A.root, "genesis")), pinned: launchPins(join(A.root, "pins.json")) }); let shown;
  const list = async (paths) => {
    const want = ordered([MARKET, PARENT, ...paths]); if (shown === want.join()) return;
    let condition; try { condition = { "If-Match": (await A.rpc("/config/fragments/hostmarket")).etag }; } catch (e) { if (e.status !== 404) throw e; condition = { "If-None-Match": "*" }; }
    await A.rpc("/config/fragments/hostmarket", { hostedChains: want }, "PUT", condition); shown = want.join();
  };
  const running = async (path) => { try { return (await A.r.api("/api/block/0", path)).hash; } catch (e) { if (e.status === 404) return undefined; throw e; } };
  hosting = (async () => {
    while (!stopped) {
      try {
        const actions = await leasePass({ sdk, m: await A.market(), self: host.address, rpc: A.rpc, list, running, state, log: (...a) => say("  host:", ...a) });
        if (actions.length) await send(A, host, { actions, payments: [] }).then(() => say("  host: clears", actions.map((a) => a.key.split("/")[0]).join(", ")), () => {});
      } catch (e) { say("  host pass:", e.message.slice(0, 160)); }
      await sleep(1500);
    }
  })();
  await until("the leased chain making blocks", async () => Number((await health(A, APP)).height) >= 2);
  assert.ok(await balance(A, winner, APP) >= 1000n);
  say(`${APP} runs, its premine paid to its buyer`);
  await until("the genesis deleted from the market", async () => await (await B.market()).genesis(host.address, lease.genesis) === undefined);
  say("the host took the genesis off the market");

  // ---- terms, renewals ----
  const old = await B.market(), stale = renewLease({ m: old, lease: leaseAt(old, APP), terms, payer: winner.address });
  await setTerms(terms.replace("price 100", "price 150").replace("sells new", "sells renewals"));
  const held = await balance(B, winner);
  say("renewal at the old price:", (await refused(send(B, winner, stale))).slice(0, 110));
  assert.equal(await balance(B, winner), held);
  await assert.rejects(order(B, bob, `${PARENT}/other`), /only renewals/);
  const m1 = await B.market(), renewal = renewLease({ m: m1, lease: leaseAt(m1, APP), terms, payer: eve.address });
  await send(B, eve, renewal);
  await until("the renewal", async () => leaseAt(await A.market(), APP).until === renewal.until);
  assert.equal(leaseAt(await A.market(), APP).buyer, winner.address);
  say(`renewals only: a new chain is refused; eve renewed ${name.get(winner)}'s lease to ${renewal.until}`);
  await setTerms(terms.replace("sells renewals", "sells new"));

  // ---- a split sells one path twice ----
  await B.down(); B.configure({ peers: [], listen: 26340 }); await B.up();
  await until("the split", async () => await A.peers() === 0 && await B.peers() === 0, 60);
  B.mine({ Nexus: eve.address, [PARENT]: eve.address, [MARKET]: eve.address });
  const TWICE = `${PARENT}/twice`, was = { ann: await balance(A, ann), bob: await balance(B, bob) };
  await send(A, ann, await order(A, ann, TWICE, 3n)); await send(B, bob, await order(B, bob, TWICE, 3n));
  await until("each side to sell it", async () => leaseAt(await A.market(), TWICE)?.buyer === ann.address && leaseAt(await B.market(), TWICE)?.buyer === bob.address);
  await until("ann's chain on A", async () => Number((await health(A, TWICE)).height) >= 1);
  assert.equal(await balance(B, bob), was.bob - 451n);
  say(`split: A sold ${TWICE} to ann, B sold it to bob; both paid`);
  if (process.env.SPLIT === "bob") {   // B's side made the heavier one: the host already runs the other buyer's genesis
    A.miner.kill("SIGTERM");
    await until("B's side to be heavier", async () => (await B.market()).height > (await A.market()).height + 10n);
  }
  B.miner.kill("SIGTERM"); await B.down(); B.configure({ peers: [`${A.id}@127.0.0.1:${A.listen}`] }); await B.up();
  const same = async () => { const [a, b] = [leaseAt(await A.market(), TWICE), leaseAt(await B.market(), TWICE)]; const h = (await A.market()).height - 6n; const at = (n) => n.r.api(`/api/block/${h}`, MARKET); return a && b && a.text === b.text && (await at(A)).hash === (await at(B)).hash && a; };
  const survivor = await until("one history", same);
  if (process.env.SPLIT === "bob") { assert.equal(survivor.buyer, bob.address); A.mine({ Nexus: miner.address, [PARENT]: miner.address, [MARKET]: miner.address }); }
  await sleep(15000); assert.equal((await until("still one", same)).buyer, survivor.buyer);
  const [kept1, lost] = survivor.buyer === ann.address ? [ann, bob] : [bob, ann];
  assert.equal(await balance(A, lost), was[name.get(lost)]); assert.equal(await balance(A, kept1), was[name.get(kept1)] - 451n);
  say(`rejoined: ${name.get(kept1)} holds it on both nodes; ${name.get(lost)} has every coin back`);
  await until("the survivor's chain on A", async () => (await balance(A, kept1, TWICE)) >= 1000n && await running(TWICE) === survivor.genesis);
  assert.equal(await running(TWICE), survivor.genesis);
  say(`${TWICE} on A runs ${name.get(kept1)}'s genesis`);

  // ---- an ended lease ----
  const end = leaseAt(await A.market(), APP).until;
  say(`waiting for ${APP} to end at ${end}; the market is at ${(await A.market()).height}`);
  await until("the ended lease removed and the chain dropped", async () => !leaseAt(await A.market(), APP) && !((await A.rpc("/config")).body.status?.chains ?? []).some((c) => c.path === APP && c.actual === "hosted"), 1800);
  say(`${APP} ended: lease removed, chain dropped`);
  const next = await until("eve's order", () => order(A, eve, APP)); await send(A, eve, next);
  await until("eve's lease", async () => leaseAt(await B.market(), APP)?.buyer === eve.address);
  await until("eve's chain at the same path", async () => (await balance(A, eve, APP)) >= 1000n);
  say(`eve leases ${APP}: her genesis runs there now`);
  say("PASS");
} catch (e) { say("FAIL", e.stack); process.exitCode = 1; say("roots", A.root, B.root); } finally {
  stopped = true; await hosting;
  for (const n of [A, B]) { n.miner?.kill("SIGTERM"); n.process?.kill("SIGTERM"); }
}
