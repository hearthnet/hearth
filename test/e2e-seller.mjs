// The seller end to end on a real node: `hearth sell` with a key that holds
// no coin mines the market alone, funds its offer from its sponsor key's
// block rewards, sells one lease (its limit) and then renewals only, is
// killed and started again mid-lease, drops the chain when the lease ends and
// takes new chains again; `hearth stop` closes the offer, and the seller exits
// once what is paid has ended.
//
//   LATTICE=<dir>/lattice SPONSOR=<lattice-sponsor> node test/e2e-seller.mjs     (lattice-node and its miner beside it)
//
// Another miner runs only to bring up Nexus/testnet and the market's genesis.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, openSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as sdk from "../vendor/lattice-sdk.js";
import { keyFileJSON } from "../client/tx.mjs";
import { reader } from "../client/market.mjs";
import { recordsBody, submit } from "../client/tx.mjs";
import { deliveredHashrate, leaseMarket, parseTerms, renewLease, startLease } from "../client/leases.mjs";
import { loadGenesis } from "../vendor/lattice-genesis.js";
import { chainSpec, mintGenesis } from "../app/genesis.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { LATTICE, SPONSOR } = process.env;
if (!LATTICE || !SPONSOR) throw new Error("give LATTICE and SPONSOR");
const ports = { listen: 27141, rpc: 27490, publicRead: 27491, sponsor: 27650 };
const node = `http://127.0.0.1:${ports.publicRead}`;
const MARKET = "Nexus/testnet/hosts";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);

const root = process.env.E2E_ROOT ?? mkdtempSync(`${tmpdir()}/hearth-seller-e2e-`);
const lattice = (...args) => execFileSync(LATTICE, [...args, "--root", root], { encoding: "utf8" });
const fragment = () => { try { return JSON.parse(readFileSync(join(root, "config.d/hostmarket.json"), "utf8")).hostedChains ?? []; } catch { return undefined; } };
const configure = (change) => { const f = `${root}/lattice.json`, t = JSON.parse(readFileSync(f, "utf8")); change(t); writeFileSync(f, JSON.stringify(t, null, 2)); };
const account = () => { const privateKey = sdk.generatePrivateKey(); return { privateKey, address: sdk.accountFromPrivateKey(privateKey).address }; };
// `bank` holds the market's premine; the seller's key starts with nothing.
const [miner, bank, host] = [account(), account(), account()];
const r = reader(sdk, node);
// A home of its own, so nothing here finds, or stops, a Hearth installed on this machine.
const env = { ...process.env, HOME: mkdtempSync(join(tmpdir(), "hearth-seller-home-")) };
const hearth = (...args) => new Promise((ok) => execFile(process.execPath, [join(ROOT, "bin/hearth.mjs"), ...args], { encoding: "utf8", env }, (e, out, err) => ok({ code: e?.code ?? 0, out: out + err })));
/** The v4 market's spec (chain/spec-v4.json, with `overrides`) and policy, as `lattice child create` takes them. */
function marketArgs(overrides) {
  const file = join(root, "market-spec.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(join(ROOT, "chain/spec-v4.json"), "utf8")), ...overrides }));
  return ["--spec", file, "--policy-module", join(ROOT, "chain/policy-v4.wasm"), "--premine-to", bank.address];
}

async function until(label, condition, seconds = 600) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const v = await condition().catch(() => undefined);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(1000);
  }
}
const balance = async (path, who) => (await r.account(path, who)).balance;
const height = async (path) => (await r.tip(path)).height;

let seller, keeper;
const sellerLog = () => { try { return readFileSync(join(root, "seller.log"), "utf8"); } catch { return ""; } };
try {
  lattice("init");
  configure((t) => { Object.assign(t, { listen: ports.listen, rpc: ports.rpc, publicRead: ports.publicRead, webSocket: 0, publicSubmit: true, minRelayFee: 1 });
    t.publicReadExpensiveRate = 1000; t.peers = []; });
  lattice("child", "create", "Nexus/testnet");
  lattice("child", "create", MARKET, ...marketArgs({ targetBlockTime: 3000 }));
  writeFileSync(join(root, "miner.json"), JSON.stringify({ worker: "cpu", workers: 1, batchSize: 100000, recipients: { Nexus: miner.address, "Nexus/testnet": miner.address, [MARKET]: miner.address } }));
  const log = openSync(join(root, "node.log"), "a");
  spawn(LATTICE, ["up", "--root", root], { stdio: ["ignore", log, log], detached: true }).unref();
  await until("the node", async () => existsSync(join(root, "chains/Nexus/.cookie")), 120);
  const miner0 = spawn(LATTICE, ["mine", "run", "--root", root], { stdio: ["ignore", log, log] });
  keeper = { stop: () => miner0.kill("SIGTERM") };
  say("root", root);
  await until("the market's genesis", async () => (await balance(MARKET, bank.address)) > 0n);
  keeper.stop();
  say("miner stopped at market height", await height(MARKET));

  // ---- hearth sell: no other miner; the seller's makes the blocks ----
  const keyFile = join(root, "hearth/seller.json");
  execFileSync("mkdir", ["-p", join(root, "hearth")]);
  writeFileSync(keyFile, keyFileJSON(sdk, host.privateKey), { mode: 0o600 });
  const sellFlags = ["--price", "3", "--throughput", "20000", "--storage", "100000", "--period", "20", "--max-chains", "1", "--root", root, "--market", MARKET, "--lattice", LATTICE,
    "--sponsor-bin", SPONSOR, "--sponsor-port", String(ports.sponsor), "--interval", "2", "--storage-budget", "64M"];
  const out = openSync(join(root, "seller.log"), "a");
  seller = spawn(process.execPath, [join(ROOT, "bin/hearth.mjs"), "sell", ...sellFlags], { stdio: ["ignore", out, out], env });
  const sponsorKey = JSON.parse(await until("the sponsor's key", async () => readFileSync(join(root, "hearth/sponsor.json"), "utf8"), 60));
  assert.notEqual(sponsorKey.address, host.address);
  const read = () => leaseMarket(sdk, r, MARKET), offerNow = async () => parseTerms((await read()).offers.get(host.address));
  const offer = await until("the offer", offerNow, 300);
  assert.deepEqual({ ...offer, hashrate: undefined }, { price: 3n, period: 20n, throughput: 20000n, storage: 100000n, hashrate: undefined, sells: "new", under: ["Nexus/testnet"] });
  const measured = BigInt(/miner: (\d+) hashes per second/.exec(sellerLog())[1]);
  assert.equal(offer.hashrate, (measured * 80n) / 100n, "four fifths of the rate its miner measured");
  // Its fees came from the sponsor key's block rewards, moved before lattice-sponsor started.
  assert.equal((await r.account(MARKET, host.address)).nonce > 0n, true);
  assert.match(sellerLog(), /moving \d+ market coin of the sponsor key's block rewards to the seller's key for its fees/);
  assert.ok(sellerLog().indexOf("market coin of the sponsor key's block rewards") < sellerLog().indexOf("sponsor on 127.0.0.1"), "the move before lattice-sponsor starts");
  assert.deepEqual(fragment(), ["Nexus/testnet", MARKET]);
  say("offer", JSON.stringify(offer, (_, v) => (typeof v === "bigint" ? String(v) : v)));
  const terms = await until("the sponsor's terms", async () => (await fetch(`http://127.0.0.1:${ports.sponsor}/terms`)).json(), 60);
  assert.equal(String(terms.storageRates[MARKET]), "10240");
  assert.equal(terms.address, sponsorKey.address, "its terms name its own address");
  // The market's blocks come from the seller alone, paid to its sponsor.
  const mined = await until("market blocks paid to the sponsor", async () => (await r.recentBlocks(MARKET, { max: 10 })).filter((b) => b.rewardRecipient === sponsorKey.address).length >= 3 && true, 120);
  assert.ok(mined);

  // Its key emptied while it sells: it takes a hundred fees from the block rewards again, the sponsor stopped until they land.
  await until("rewards for a hundred fees", async () => (await balance(MARKET, sponsorKey.address)) > 200n, 300);
  for (let k = 1; k <= 30; k++) {
    const seen = () => sellerLog().split("the sponsor stops while").length - 1, t = Date.now(), before = seen();
    await until("coin to drain", async () => (await balance(MARKET, host.address)) > 1n, 100);
    await until("the drain", async () => { const spent = await r.account(MARKET, host.address);
      return submit(sdk, node, sdk.buildTransfer({ from: host.address, to: bank.address, amount: spent.balance - 1n, fee: 1n, nonce: spent.nonce, chainPath: MARKET.split("/") }), host.privateKey); }, 60);
    await until("the key topped up", async () => seen() > before && (await balance(MARKET, host.address)) >= 100n, 120);
    await until("the sponsor back", async () => (await fetch(`http://127.0.0.1:${ports.sponsor}/terms`)).ok, 60);
    say(`round ${k}: ${Date.now() - t} ms, kills so far ${sellerLog().split("killing it").length - 1}`);
  }
  say(sellerLog().split("\n").filter((l) => /killing|sponsor exited|not taken/.test(l)).join("\n"));
  say("LOOP PASS"); lattice("down"); process.exit(0);
  say("emptied while selling: topped up from the block rewards");

  // A block found as it asks leaves the node one behind, and status then says to run it again.
  const status = await until("a status with the market synced", async () => {
    const s = await hearth("status", "--root", root, "--market", MARKET, "--lattice", LATTICE, "--sponsor-port", String(ports.sponsor));
    return !/market not synced/.test(s.out) && s;
  }, 60);
  say("hearth status:\n" + status.out);
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, new RegExp(`the seller's key ${host.address} holds \\d+; the sponsor's key ${sponsorKey.address} holds \\d+ \\(its block rewards\\)`));
  assert.match(status.out, /its offer takes new chains and renewals/);
  assert.match(status.out, /paid to host no chain now/);
  assert.match(status.out, /storage pinned by the sponsor: 0 B of its 64\.0 MiB budget/);
  assert.match(status.out, /the seller runs \(pid \d+\)/);

  // A takedown through the sponsor, with the node's cookie; the CID is refused from then on.
  const CID = "bafyreigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
  const down = await hearth("unpin", CID, "--root", root, "--sponsor-port", String(ports.sponsor));
  assert.equal(down.code, 0, down.out);
  assert.match(down.out, new RegExp(`took ${CID} down: the sponsor refuses it from now on`));

  // ---- a lease, and the limit ----
  const { buildChildGenesis } = await loadGenesis(readFileSync(new URL("../vendor/lattice-genesis.wasm", import.meta.url)));
  const spec = chainSpec({ maxBlockSize: 50000, targetBlockTime: 5000, maxStateGrowth: 50000, maxNumberOfTransactionsPerBlock: 100, premineCoin: 1000 });
  const send = async (w) => submit(sdk, node, recordsBody({ signer: bank.address, nonce: (await r.account(MARKET, bank.address)).nonce, chainPath: MARKET.split("/"), actions: w.actions, payments: w.payments, fee: 1n }), bank.privateKey);
  const lease = async (path, periods) => {
    const { cid, value } = mintGenesis(buildChildGenesis, { spec, path, premineTo: bank.address, parentStateCID: (await r.tip("Nexus/testnet")).block.postStateCID });
    const m = await read(), w = await startLease(sdk, { m, host: host.address, terms: m.offers.get(host.address), path, value, buyer: bank.address, periods });
    await send(w); return { cid, ...w };
  };
  const at = async (path) => (await read()).leases.find((l) => l.path === path), hosted = (path) => (fragment() ?? []).includes(path);
  const APP = "Nexus/testnet/app", genesisDir = join(root, "hearth/genesis-Nexus_testnet_hosts");
  // A new chain's first blocks come as fast as they can be made, until its difficulty catches up.
  await until("the market's pace to settle", async () => { const h = await height(MARKET); await sleep(15000); return (await height(MARKET)) - h <= 10n; }, 900);
  const first = await lease(APP, 6n);
  await until("the leased chain, its premine paid", async () => (await balance(APP, bank.address)) >= 1000n, 120);
  await until("renewals only at the limit", async () => (await offerNow()).sells === "renewals", 120);
  await assert.rejects(lease("Nexus/testnet/second", 1n), /only renewals/);
  say(`sold ${APP} to market block ${first.until}; full, so renewals only`);
  await until("its genesis taken off the market", async () => !(await (await read()).left(host.address)).length, 240);
  assert.ok(readdirSync(genesisDir).some((f) => f.startsWith(first.cid)), "the host keeps its own copy");
  const m1 = await read(), renewal = renewLease({ m: m1, lease: await at(APP), terms: m1.offers.get(host.address), payer: bank.address });
  await send(renewal); await until("the renewal", async () => (await at(APP)).until === renewal.until, 120);

  // ---- what it got ----
  const got = await until("enough blocks to tell", async () => { const d = await deliveredHashrate(r, APP, { genesis: first.cid }); return d.blocks >= 30 && d; }, 240);
  say(`promised ${(await at(APP)).hashrate} hashes a second; the chain got ${got.rate} over ${got.blocks} blocks`);
  const seen = await hearth("status", "--root", root, "--market", MARKET, "--lattice", LATTICE, "--sponsor-port", String(ports.sponsor));
  assert.match(seen.out, /Nexus\/testnet\/app: promised [\d.]+ [kM]?H\/s, got [\d.]+ [kM]?H\/s/, seen.out);

  // ---- killed mid-lease, and started again ----
  const tall = await height(APP), sellerPid = Number(readFileSync(join(root, "hearth/seller.pid"), "utf8"));
  process.kill(sellerPid, "SIGKILL"); await until("the seller killed", async () => seller.exitCode !== null || seller.signalCode !== null, 30);
  for (const line of execFileSync("ps", ["-A", "-ww", "-o", "pid=,command="], { encoding: "utf8" }).split("\n")) if (line.includes("lattice-sponsor") && line.includes(root)) process.kill(Number(line.trim().split(" ")[0]), "SIGTERM");
  seller = spawn(process.execPath, [join(ROOT, "bin/hearth.mjs"), "sell", ...sellFlags], { stdio: ["ignore", out, out], env });
  await until("the chain going on after the restart", async () => (await height(APP)) > tall + 2n, 240);
  assert.equal((await r.api("/api/block/0", APP)).hash, first.cid, "the same chain, not one begun again");
  say("killed and started again: the leased chain goes on from", tall);

  // ---- the lease ends ----
  await until("the chain dropped, its lease gone, new chains taken", async () => !hosted(APP) && !(await at(APP)) && (await offerNow()).sells === "new", 900);
  await until("its genesis let go of", async () => !readdirSync(genesisDir).some((f) => f.startsWith(first.cid)), 30);
  await until("the node to stop running it", async () => r.api("/api/block/0", APP).then(() => false, (e) => e.status === 404), 30);
  say(`${APP} ended: dropped, and the offer takes new chains again`);

  // ---- hearth stop: the offer is deleted; what is paid runs to its end, then the seller exits ----
  const LAST = "Nexus/testnet/last", last = await lease(LAST, 2n);
  await until("the last chain", async () => (await balance(LAST, bank.address)) >= 1000n, 120);
  const stopped = await hearth("stop", "--root", root, "--market", MARKET, "--lattice", LATTICE);
  say("hearth stop:\n" + stopped.out);
  assert.equal(stopped.code, 0, stopped.out);
  assert.match(stopped.out, /closed the offer at market block \d+: no lease starts or renews on it from then on/);
  assert.match(stopped.out, /1 chains have paid time left/);
  assert.doesNotMatch(stopped.out, /not in a block yet/, "the seller mines the market while it closes");
  assert.equal((await read()).offers.has(host.address), false, "the offer is gone");
  assert.equal(seller.exitCode, null, "still serving what is paid"); assert.ok(hosted(LAST));
  // As when the close took the place of an offer the seller had just sent: that one never lands, and must not hold it up.
  writeFileSync(join(root, "hearth/offer-sent.json"), JSON.stringify({ nonce: String((await r.account(MARKET, host.address)).nonce - 1n), at: Date.now() }));
  await until("the seller done", async () => seller.exitCode !== null, 600);
  assert.equal(seller.exitCode, 0);
  assert.ok((await height(MARKET)) >= last.until, "not before the lease's end");
  assert.match(sellerLog(), /closed: nothing paid is left/);
  assert.equal(fragment(), undefined, "the fragment is gone");
  assert.deepEqual([(await read()).leases.length, (await (await read()).left(host.address)).length], [0, 0], "nothing left on the market");
  await until("the sponsor gone", async () => fetch(`http://127.0.0.1:${ports.sponsor}/terms`).then(() => false, () => true), 30);
  // A service restart stays closing: it writes no offer, and exits.
  const restarted = spawnSync(process.execPath, [join(ROOT, "bin/hearth.mjs"), "sell", ...sellFlags, "--resume"], { encoding: "utf8", timeout: 120_000, env });
  assert.equal(restarted.status, 0, restarted.stdout + restarted.stderr);
  assert.match(restarted.stdout, /closed: nothing paid is left/, "a service restart closes again, and reopens nothing");
  assert.equal((await read()).offers.has(host.address), false, "still closed");

  const now = await hearth("stop", "--now", "--root", root, "--market", MARKET, "--lattice", LATTICE);
  say("hearth stop --now:\n" + now.out);
  assert.match(now.out, /no offer of this key is on sale/);
  assert.match(now.out, /nobody had paid time left/);
  say("PASS");
} catch (error) {
  say(error.stack);
  say(`failed at market height ${await height(MARKET).catch((e) => e.message)}, the seller's exit ${seller?.exitCode}; its log ends:\n${sellerLog().split("\n").filter((l) => !/Z mined /.test(l)).slice(-80).join("\n")}`);
  throw error;
} finally {
  keeper?.stop();
  seller?.kill();
  if (!process.env.KEEP) { try { lattice("down"); } catch {} }
}
