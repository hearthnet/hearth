// The web page end to end, in a browser, over a real node: two hosts, one
// that keeps its promise and a cheaper one that promises far more than its
// chains get, beside the cheapest offer of all, whose host is gone; a buyer with only the parent's coin buys what it needs,
// launches at the host the page picks, sees what its chain gets, and renews.
//
//   LATTICE=<dir>/lattice PLAYWRIGHT=<dir>/node_modules/playwright/index.mjs [SHOTS=<dir>] [KEEP=1] node test/e2e-app.mjs
//
// KEEP=1 leaves the network and the page up afterwards, to click through by hand.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import * as sdk from "../vendor/lattice-sdk.js";
import { loadGenesis } from "../vendor/lattice-genesis.js";
import { chainSpec, mintGenesis } from "../app/genesis.mjs";
import { reader } from "../client/market.mjs";
import { depositBody, recordsBody, submit } from "../client/tx.mjs";
import { deliveredHashrate, formatTerms, leaseMarket, offerKey, startLease } from "../client/leases.mjs";
import { authedFetch, operatorRPC, ordered } from "../host/hearth.mjs";
import { launchPins } from "../host/launch.mjs";
import { genesisFiles, hostState, leasePass } from "../host/leases.mjs";
import { buildTransferBody } from "./devnet-tx.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), ".."), { LATTICE, SHOTS, KEEP } = process.env;
const { chromium } = await import(process.env.PLAYWRIGHT);
const PARENT = "Nexus/testnet", MARKET = "Nexus/testnet/hosts", BASE = 26440, node = `http://127.0.0.1:${BASE + 2}`, PAGE = BASE + 5;
const { buildChildGenesis } = await loadGenesis(readFileSync(join(ROOT, "vendor/lattice-genesis.wasm")));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)), t0 = Date.now();
const say = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
const account = () => { const privateKey = sdk.generatePrivateKey(); return { privateKey, address: sdk.accountFromPrivateKey(privateKey).address }; };
const [miner, faucet, bank, honest, boaster, gone, buyer] = Array.from({ length: 7 }, account);
async function until(label, condition, seconds = 300) {
  let last;
  for (const end = Date.now() + seconds * 1000; ;) {
    try { const v = await condition(); if (v) return v; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`timed out: ${label}${last ? ` (${last.message})` : ""}`);
    await sleep(1000);
  }
}

const root = mkdtempSync(`${tmpdir()}/lease-app-`), lattice = (...args) => execFileSync(LATTICE, [...args, "--root", root], { encoding: "utf8" });
lattice("init");
const config = `${root}/lattice.json`;
writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), listen: BASE, rpc: BASE + 1, publicRead: BASE + 2, webSocket: 0, publicSubmit: true, publicSubmitRate: 1000, minRelayFee: 1, publicReadExpensiveRate: 1000, peers: [] }, null, 2));
const marketSpec = join(root, "market-spec.json");
writeFileSync(marketSpec, JSON.stringify({ ...JSON.parse(readFileSync(join(ROOT, "chain/spec-v4.json"))), targetBlockTime: 2000 }));
lattice("child", "create", PARENT);
lattice("child", "create", MARKET, "--spec", marketSpec, "--policy-module", join(ROOT, "chain/policy-v4.wasm"), "--premine-to", bank.address);
const cookie = join(root, "chains/Nexus/.cookie"), rpc = operatorRPC(() => `http://127.0.0.1:${BASE + 1}`, authedFetch(() => readFileSync(cookie, "utf8").trim().replace(/^[^:]*:/, "")));
const log = openSync(join(root, "node.log"), "a"), children = [spawn(LATTICE, ["up", "--root", root], { stdio: ["ignore", log, log] })];
const r = reader(sdk, node), market = () => leaseMarket(sdk, r, MARKET);
const send = async (who, path, build) => submit(sdk, node, build((await r.account(path, who.address)).nonce), who.privateKey);
const write = (who, { actions, payments = [] }) => send(who, MARKET, (nonce) => recordsBody({ signer: who.address, nonce, chainPath: MARKET.split("/"), actions, payments, fee: 1n }));

let stopped = false, hosting, browser;
let pasted;
const web = createServer((req, res) => {
  if (req.url === "/pasted") { res.setHeader("Content-Type", "text/html"); return res.end(pasted); }
  const path = normalize(new URL(req.url, "http://x").pathname), file = join(ROOT, path === "/" ? "index.html" : path);
  try { const body = readFileSync(file); res.setHeader("Content-Type", { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".svg": "image/svg+xml" }[extname(file)] ?? "application/octet-stream"); res.end(body); } catch { res.statusCode = 404; res.end(); }
});
try {
  await until("the node", async () => (await fetch(`${node}/health`)).ok, 120);
  writeFileSync(join(root, "miner.json"), JSON.stringify({ worker: "cpu", workers: 1, batchSize: 100000, recipients: { Nexus: miner.address, [PARENT]: faucet.address, [MARKET]: miner.address } }));
  children.push(spawn(LATTICE, ["mine", "run", "--root", root], { stdio: ["ignore", log, log] }));
  await until("coin", async () => (await r.account(MARKET, bank.address)).balance > 0n && (await r.account(PARENT, faucet.address)).balance > 6000n);
  for (const host of [honest, boaster, gone]) {
    await send(bank, MARKET, (nonce) => buildTransferBody({ from: bank.address, to: host.address, amount: 1000n, nonce, chainPath: MARKET.split("/"), fee: 1n }));
    await until("a host's coin", async () => (await r.account(MARKET, host.address)).balance > 0n);
  }
  await send(faucet, PARENT, (nonce) => buildTransferBody({ from: faucet.address, to: buyer.address, amount: 5000n, nonce, chainPath: PARENT.split("/"), fee: 1n }));
  await send(bank, MARKET, (nonce) => depositBody({ seller: bank.address, nonce, chainPath: MARKET.split("/"), depositNonce: 1n, amountDemanded: 2000n, amountDeposited: 4000n, fee: 1n }));
  await until("the sale", async () => (await r.deposits(MARKET)).length === 1 && (await r.account(PARENT, buyer.address)).balance === 5000n);
  await until("the market's pace to settle", async () => { const h = (await market()).height; await sleep(10000); return (await market()).height - h <= 10n; }, 600);

  // ---- two hosts on one node, a chain each ----
  const terms = (price, hashrate) => formatTerms({ price, period: 300n, throughput: 200000n, storage: 1000000n, hashrate, sells: "new", under: [PARENT] });
  await write(honest, { actions: [{ key: offerKey(honest.address), newValue: terms(100n, 1000n) }] });
  await write(boaster, { actions: [{ key: offerKey(boaster.address), newValue: terms(50n, 10n ** 13n) }] });
  await write(gone, { actions: [{ key: offerKey(gone.address), newValue: terms(10n, 1000n) }] });
  await until("the offers", async () => (await market()).offers.size === 3);
  const want = new Map(); let shown;
  const list = async () => {
    const all = ordered([MARKET, PARENT, ...[...want.values()].flat()]); if (shown === all.join()) return;
    let condition; try { condition = { "If-Match": (await rpc("/config/fragments/hostmarket")).etag }; } catch (e) { if (e.status !== 404) throw e; condition = { "If-None-Match": "*" }; }
    await rpc("/config/fragments/hostmarket", { hostedChains: all }, "PUT", condition); shown = all.join();
  };
  const running = async (path) => { try { return (await r.api("/api/block/0", path)).hash; } catch (e) { if (e.status === 404) return undefined; throw e; } };
  const height = (await market()).height, states = new Map([honest, boaster].map((h, i) => [h, hostState({ height, files: genesisFiles(join(root, `genesis-${i}`)), pinned: launchPins(join(root, `pins-${i}.json`)) })]));
  hosting = (async () => {
    while (!stopped) {
      for (const [host, state] of states) try {
        const actions = await leasePass({ sdk, m: await market(), self: host.address, rpc, running, state, log: () => {}, list: async (paths) => { want.set(host, paths); await list(); } });
        if (actions.length) await write(host, { actions }).catch(() => {});
      } catch (e) { say("  host pass:", e.message.slice(0, 160)); }
      await sleep(1500);
    }
  })();
  const spec = chainSpec({ maxBlockSize: 100000, targetBlockTime: 2000, maxStateGrowth: 100000, maxNumberOfTransactionsPerBlock: 100, premineCoin: 1000 }), first = [];
  for (const [host, name] of [[honest, "steady"], [boaster, "sorry"]]) {
    const path = `${PARENT}/${name}`, { cid, value } = mintGenesis(buildChildGenesis, { spec, path, premineTo: bank.address, parentStateCID: (await r.tip(PARENT)).block.postStateCID });
    const m = await market(); await write(bank, await startLease(sdk, { m, host: host.address, terms: m.offers.get(host.address), path, value, buyer: bank.address, periods: 20n }));
    await until(`${name}'s lease`, async () => (await market()).leases.some((l) => l.path === path)); first.push([path, cid]);
  }
  for (const [path, genesis] of first) {
    const t = Date.now(); let seen;
    const got = await until(`${path} to warm up`, async () => { const d = await deliveredHashrate(r, path, { genesis, max: 200 }); seen = d; return !d.warming && d; }, 900).catch((e) => { throw new Error(`${e.message}: ${JSON.stringify(seen, (_, v) => (typeof v === "bigint" ? String(v) : v))}`); });
    say(`${path}: warm after ${((Date.now() - got.started) / 1000).toFixed(0)}s, ${got.rate} hashes a second over ${got.blocks} blocks at height ${(await r.tip(path)).height}`);
  }

  // ---- the page ----
  await new Promise((ok) => web.listen(PAGE, "127.0.0.1", ok));
  const at = `http://127.0.0.1:${PAGE}/?node=${node}&entry=${node}&market=${MARKET}&blockSeconds=2`;
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1000, height: 1100 } }), errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (e) => { if (e.type() === "error" && !/Failed to load resource/.test(e.text())) errors.push(e.text()); });
  const shot = async (name) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };
  const text = (sel) => page.locator(sel).innerText();
  await page.addInitScript((hex) => { if (!localStorage.getItem("lodger:key")) localStorage.setItem("lodger:key", JSON.stringify(hex)); }, sdk.bytesToHex(buyer.privateKey));
  // The network lists each host's node at a public https address, and the one that is gone: here, all answered for.
  const publicAt = new Map([["honest", honest], ["boaster", boaster], ["gone", gone]].map(([name, who]) => [`https://${name}.example.org`, who]));
  await page.route((url) => url.pathname === "/api/chain/endpoints" && url.searchParams.get("chainPath") === MARKET, (route) => route.fulfill({ json: { chainPath: MARKET.split("/"), endpoints: [...publicAt.keys()], submitEndpoints: [] }, headers: { "Access-Control-Allow-Origin": "*" } }));
  await page.route("https://*.example.org/**", async (route) => {
    const url = new URL(route.request().url()), host = publicAt.get(url.origin), headers = { "Access-Control-Allow-Origin": "*" };
    if (host === gone) return route.abort();
    if (url.pathname === "/hearth/host") return route.fulfill({ json: { market: MARKET, host: host.address }, headers });
    const answer = await fetch(`${node}${url.pathname}${url.search}`); return route.fulfill({ status: answer.status, body: Buffer.from(await answer.arrayBuffer()), headers: { ...headers, "Content-Type": answer.headers.get("content-type") ?? "" } });
  });
  await page.goto(`${at}#/hosts`);
  const card = (h) => `[data-host="${h.address}"]`;
  await until("both records", async () => /1 of 1 chain has/.test(await text(`${card(honest)} [data-record]`)) && /0 of 1 chain has/.test(await text(`${card(boaster)} [data-record]`)), 90);
  assert.match(await text(`${card(honest)} [data-state]`), /Promise kept/); assert.match(await text(`${card(boaster)} [data-state]`), /Below its promise/);
  await until("the host that is gone to be marked", async () => /Not answering now/.test(await text(card(gone))), 30);
  for (const h of [honest, boaster]) assert.doesNotMatch(await text(card(h)), /Not answering now/);
  await page.locator("summary", { hasText: "How to read" }).click(); await shot("hosts");
  say("Hosts: the honest host kept its promise; the cheaper one's chain gets less");

  await page.goto(`${at}#/`);
  await page.fill("#name", "shop"); await page.locator("summary", { hasText: "Advanced" }).click(); await page.selectOption("#preset", "busy"); await page.fill("#periods", "2");
  const picked = () => page.locator("input[name=offer]:checked").evaluateAll((all) => all.map((x) => x.value));
  await until("the page to pick only the honest host", async () => (await picked()).join() === honest.address, 60);
  assert.equal(await page.locator("[data-silent]").count(), 1, "only the host that is gone is marked");
  await page.check(`input[name=offer][value="${gone.address}"]`); assert.match(await text("#launchNote"), /is not answering now/); await shot("launch-gone");
  await page.uncheck(`input[name=offer][value="${gone.address}"]`); assert.equal((await picked()).join(), honest.address);
  await until("the price", async () => /2,001 testnet coin/.test(await text("#launchNote")), 60); await shot("launch");
  await sleep(1600); await page.click("#launch");
  await page.waitForURL(/#\/order\//, { timeout: 300_000 });
  say("Launch: bought the coin and paid the honest host"); await shot("paying");
  await until("what it got", async () => /H\/s/.test(await text("[data-got]")) || /Warming/.test(await text("[data-state]")), 180);
  await page.waitForSelector("#snippet", { timeout: 180_000 }); await shot("app-new");
  say(`the app's page: ${(await text("[data-state]"))}, got ${await text("[data-got]")}`);
  await page.click("#tryWrite"); await until("the test write", async () => /read back: Test write from Hearth/.test(await text("#tryNote")), 120);
  say("Test write:", await text("#tryNote"));

  // The code it gives, as a page of the buyer's own: with their key, as it says, and the SDK it names served from here (its tag may not be pushed yet).
  const copied = await text("#snippet"), theirs = await browser.newPage();
  assert.ok(copied.includes("\n    node,\n"), copied);
  await theirs.route("https://cdn.jsdelivr.net/**", (route) => route.fulfill({ path: join(ROOT, "vendor/lattice-browser.js"), contentType: "text/javascript", headers: { "Access-Control-Allow-Origin": "*" } }));
  const wrong = []; theirs.on("pageerror", (e) => wrong.push(e.message));
  // Served, not routed: Chromium keeps a routed page from a node on loopback.
  pasted = copied.replace("\n    node,\n", `\n    node,\n    key: ${JSON.stringify(sdk.bytesToHex(buyer.privateKey))},\n`);
  await theirs.goto(`http://127.0.0.1:${PAGE}/pasted`);
  await until("the copied code to write and read back", async () => { if (wrong.length) throw new Error(wrong.join()); return (await theirs.locator("body").innerText()) === "Hello from my page"; }, 120);
  await theirs.close(); say("The code it gives, pasted into a page, writes and reads back");

  const lease = async () => (await market()).leases.find((l) => l.path === `${PARENT}/shop`), was = await lease();
  await page.fill("#more", "1"); await page.click("#renew");
  // lattice-miner 7.0.1 makes no other chain's blocks while a new one races through its easy first ones: minutes, here.
  await until("the renewal", async () => { const now = await lease(); if (now?.until !== was.until + 300n) throw new Error(`page says "${await text("#renewNote")}"; lease ${was.text} is now ${now?.text}, market at ${(await market()).height}`); return true; }, 900); say("renewed one period:", await text("#renewNote"));

  // Another tab's launch of the same name, beaten to it.
  await page.evaluate(([k, key, genesis]) => localStorage.setItem(k, JSON.stringify([{ key, genesis, until: "999999n", height: "1n" }])), [`lodger:${MARKET}:leases`, was.key, first[0][1]]);
  await page.goto(`${at}#/orders`); await page.reload(); await page.waitForSelector("table"); await shot("apps");
  assert.match(await text("#view"), /Taken/); assert.match(await text("#view"), /Paid/);
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto(`${at}#/hosts`); await until("the record", async () => /1 of/.test(await text(`${card(honest)} [data-record]`)), 90);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "fits a phone"); await shot("hosts-phone");
  assert.ok(await page.locator(`${card(boaster)} [data-state] .pill`).evaluate((el) => el.getBoundingClientRect().right <= innerWidth), "the verdict is in sight on a phone");
  assert.deepEqual(errors, []);
  say("PASS", at);
  if (KEEP) await new Promise(() => {});
} catch (e) { say("FAIL", e.stack); process.exitCode = 1; say("root", root); } finally {
  stopped = true; await hosting; await browser?.close(); web.close();
  for (const c of children) c.kill("SIGTERM");
}
