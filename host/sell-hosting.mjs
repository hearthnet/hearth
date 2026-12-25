#!/usr/bin/env node
// Sells hosting on the market chain from a running Lattice node, as a client
// of its operator API: beside the node (--root, the loopback API and cookie)
// or anywhere else (--node and --token-file, the node's remote operator
// listener, with an admin token; see README.md).
//
//   node host/sell-hosting.mjs (--root /var/lib/lattice | --node http://10.0.0.5:8090 --token-file token) \
//     --market <path> --key host.json [--hashrate <hashes/s>] [--max-chains <n>] [--price 1000] [--period 1d] [--throughput 200000] \
//     [--storage 1000000] [--under <path>]... [--sponsor-bin lattice-sponsor] [--sponsor-port 8650] [--sponsor-url https://host.example/sponsor] \
//     [--storage-rate 10240] [--lattice /usr/local/bin/lattice] [--interval 30] [--resume]
//
// It needs a node of Lattice 5.1.0 or newer, and says so otherwise. Each
// pass waits until the node has synced the market (`syncing market: h / H`)
// before it reads anything there, funds, writes or burns.
//
// It mines every chain the node hosts, all the time (host/pace.mjs), paid
// to its sponsor's key, never to the seller's, and measures its hash rate.
//
// Its offer, `offer/<seller>` (client/leases.mjs), is the price of one chain
// a period, the period in market blocks, the largest throughput and storage
// a chain may have, the hash rate it promises each chain (--hashrate, else
// PROMISE_PERCENT of the rate its miner measured over its first minute, when
// the offer is first written), whether it takes new chains
// or renewals only (from --max-chains on), and the parents it sells under:
// the market's parent and each --under. It keeps each parent hosted (in its
// fragment, below); the offer lists only those its node serves, and is
// closed while it serves none. It runs only on a market whose policy is the
// v4 one (`leaseMismatch`), and stops on any other. It writes the offer once
// its key holds the fees of the offer and its close, and again, in place,
// whenever its terms change. Beside the node, whenever the key holds less,
// the seller moves a hundred fees from the sponsor key's block rewards,
// with lattice-sponsor stopped meanwhile, so nothing else signs with that
// key; until that key holds enough, it says it waits for them, or how to
// send or earn the coin.
//
// Each pass, at the market's tip, it reads its leases and lists the market,
// the parents it sells under and exactly the chains leased from it, each
// with the chains above it, in its own fragment of the node's configuration,
// `hostmarket` (config.d/hostmarket.json): one `PUT
// /config/fragments/hostmarket`, sent with the version it read (`If-Match`,
// or `If-None-Match: *` when there was none). It launches each leased
// genesis, keeps its contents beside its key, and clears ended leases and
// the contents it has taken from the market (host/leases.mjs). A chain
// whose lease ended is left out some blocks later, and the node stops it and
// deletes its data unless another layer lists it; the pins launching it made
// go too (`DELETE /pins/<cid>`, of those its launches made, listed in
// `launch-pins-<market>.json` beside its key). One node runs one seller: its
// unpinning knows only its own launches.
//
// Each pass prints both keys' balances, the chains it is paid to host, every
// ten minutes what each got against what it was promised, and
// the storage its sponsor pinned against --storage-budget, as its `GET
// /terms` reports it (host/status.mjs; `hearth status` prints the same
// once).
//
// Beside the node (--root) it runs lattice-sponsor (host/sponsor.mjs,
// restarted with backoff if it exits) with its own key, `sponsor.json`
// beside the seller's (mode 0600; it owns nothing but the float the blocks
// pay it), on --sponsor-port: fees for clients who pay with work, and pins
// (kept until taken down) at --storage-rate bytes per market coin, up to
// --storage-budget bytes pinned at once (default 256 MiB). It listens on
// loopback unless --sponsor-url names where the public reaches it (an https
// URL in front of the port). The offer never names it.
//
// `hearth stop` deletes the offer and marks the seller closing (`closing`
// beside its pid, `sellerFiles`): from then on it writes no offer, keeps
// mining and sponsoring the chains with paid time, and once its offer is
// gone and none is left paid, it deletes its fragment and exits 0. A start
// with --resume (the installed service) stays closing; one the operator
// runs (or the first after `hearth sell --install`) sells again.
//
// With --burn <amount> it burns, once, what this key's burned total on
// --burn-chain (default the market) lacks of the amount (see `burn` in
// hearth.mjs).
//
// It never restarts the node. Failures are logged and retried next pass.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HERE = dirname(fileURLToPath(import.meta.url));
const sdk = await import(join(HERE, "../vendor/lattice-sdk.js"));
const { reader } = await import(join(HERE, "../client/market.mjs"));
const { formatTerms, leaseMarket, leaseMismatch, offerKey, parseTerms } = await import(join(HERE, "../client/leases.mjs"));
const { isHTTPS } = await import(join(HERE, "../client/records.mjs"));
const { recordsBody, submit, keyFileJSON } = await import(join(HERE, "../client/tx.mjs"));
const { ordered, sellerChains, fundingMessage, fundingStep, burn, burnChain, parseAmount, rpcPort, nodeSecret, authedFetch,
  nodeVersion, chainSync, ensureKey, operatorRPC, sellerFiles, startsReopened, offerSent, signedPending, sponsorBooks, sweepReserve, parseSize, offerTerms, unservedParents, DEFAULT_STORAGE_RATE, DEFAULT_STORAGE_BUDGET, PROMISE_PERCENT } = await import(join(HERE, "hearth.mjs"));
const { paidChains, promiseLines, report, REMOTE_STORAGE } = await import(join(HERE, "status.mjs"));
const { launchPins, launchPinsFile } = await import(join(HERE, "launch.mjs"));
const { genesisFiles, hostState, leasePass } = await import(join(HERE, "leases.mjs"));
const { miner } = await import(join(HERE, "pace.mjs"));
const { sponsorAnswers, sponsorArgs, sponsorBinary, sponsorStorage, supervise } = await import(join(HERE, "sponsor.mjs"));

const { values: args } = parseArgs({
  options: {
    root: { type: "string" }, node: { type: "string" }, "token-file": { type: "string" },
    market: { type: "string" }, key: { type: "string" }, "max-chains": { type: "string" },
    price: { type: "string" }, period: { type: "string" }, throughput: { type: "string" }, storage: { type: "string" }, hashrate: { type: "string" },
    under: { type: "string", multiple: true },
    lattice: { type: "string", default: "lattice" },
    interval: { type: "string", default: "30" }, once: { type: "boolean", default: false }, fee: { type: "string" },
    burn: { type: "string" }, "burn-chain": { type: "string" },
    "sponsor-bin": { type: "string", default: "lattice-sponsor" }, "sponsor-port": { type: "string", default: "8650" },
    "sponsor-url": { type: "string" }, "storage-rate": { type: "string", default: String(DEFAULT_STORAGE_RATE) },
    "storage-budget": { type: "string", default: String(DEFAULT_STORAGE_BUDGET) },
    resume: { type: "boolean", default: false },
    // The sponsor stays on loopback though public (a proxy beside it serves --sponsor-url).
    "sponsor-loopback": { type: "boolean", default: false },
  },
});
for (const name of ["market", "key"]) if (!args[name]) throw new Error(`--${name} is required`);
if (!args.root === !args.node) throw new Error("give --root (beside the node) or --node with --token-file (remote)");
if (args.node && !args["token-file"]) throw new Error("--node needs --token-file");

const root = args.root && resolve(args.root);
const marketPath = args.market;
const { under } = offerTerms(args);  // every term checked before anything runs
const burnAmount = args.burn === undefined ? undefined : parseAmount(args.burn, "--burn");
const burnOn = burnChain(args["burn-chain"] ?? marketPath, marketPath);
const key = JSON.parse(readFileSync(args.key, "utf8"));
const privateKey = sdk.hexToBytes(key.privateKey);
const self = sdk.accountFromPrivateKey(privateKey).address;
const log = (...parts) => console.log(new Date().toISOString(), ...parts);

// ---- the sponsor's key: where the blocks pay, never the seller's ----

const sponsorURL = args["sponsor-url"];
if (sponsorURL !== undefined && !isHTTPS(sponsorURL)) throw new Error(`--sponsor-url is the sponsor's public https URL, not ${sponsorURL}`);
if (!/^[1-9][0-9]*$/.test(args["storage-rate"])) throw new Error(`--storage-rate is bytes per market coin, a whole number, not ${args["storage-rate"]}`);
const storageBudget = parseSize(args["storage-budget"], "--storage-budget");
const sponsorBin = root ? sponsorBinary(args["sponsor-bin"]) : undefined;
const sponsorKey = join(dirname(resolve(args.key)), "sponsor.json");
const { address: sponsorAddress, created: sponsorMade } = ensureKey(sdk, sponsorKey, keyFileJSON);
if (sponsorAddress === self) throw new Error(`${sponsorKey} is the seller's key: the sponsor's key must own nothing a draft could reach; move it away`);
const sponsorDir = join(dirname(resolve(args.key)), "sponsor");
log(`${sponsorMade ? "made the sponsor's key" : "sponsor key"} ${sponsorKey}: blocks pay ${sponsorAddress}`);
if (!root) log("with --node this seller runs no sponsor (a sponsor reaches a node only on its loopback): run one beside the node yourself");

// ---- the node: its operator API, and nothing else of it ----

// Beside the node, its loopback port is the configuration's `rpc`
// (`rpcPort`), read again each pass.
let port;
const rpcURL = () => args.node ?? `http://127.0.0.1:${port}`;
const authed = authedFetch(() => nodeSecret({ root, tokenFile: args.node && args["token-file"] }));
const node = () => reader(sdk, rpcURL(), { fetchImpl: authed });

const rpc = operatorRPC(rpcURL, authed);

// ---- the seller's fragment of the node's configuration ----

const FRAGMENT = "/config/fragments/hostmarket";

/** Its fragment as it is, and the version to write over. */
async function readFragment() {
  try {
    const { body, etag } = await rpc(FRAGMENT);
    return { fragment: body, condition: { "If-Match": etag } };
  } catch (e) {
    if (e.status === 404) return { fragment: {}, condition: { "If-None-Match": "*" } };
    throw e;
  }
}

/** Has the fragment list exactly `chains`, when it does not yet. */
async function listInFragment(chains) {
  const { fragment, condition } = await readFragment();
  const before = [...(fragment.hostedChains ?? [])].sort().join(" ");
  if (before === [...chains].sort().join(" ")) return;
  await rpc(FRAGMENT, { ...fragment, hostedChains: ordered(chains) }, "PUT", condition);
  log("hosting", chains.join(" ") || "nothing", "(was", (before || "nothing") + ")");
}

// ---- the offer ----

/**
 * Sends its writes once the key holds the market coin for them. Until then
 * it says what to send (or to earn it with `hearth earn`), and waits.
 */
async function send(actions, sending = () => {}) {
  const n = node();
  const [{ nonce, balance }, info] = await Promise.all([n.account(marketPath, self), n.api("/api/chain/info", marketPath)]);
  const fee = BigInt(args.fee ?? info.minRelayFee ?? 1);
  const short = fundingMessage({ address: self, need: { chain: marketPath, amount: fee, balance }, interval: args.interval });
  if (short) throw new Error(short);
  sending(nonce);
  return submit(sdk, rpcURL(), recordsBody({ signer: self, nonce, chainPath: marketPath.split("/"), actions, fee }), privateKey, authed);
}

let underLine, rateLine;
/**
 * The offer's text to write now, or undefined when the market already says
 * exactly that: its terms from the flags (the period at the market's block
 * time), the hash rate it promises (--hashrate, else the one on the market,
 * else from the miner's measured rate; none yet: it waits), the parents it sells under that its
 * node serves now, and new chains or, with --max-chains of them leased,
 * renewals only. null (close it) when its node serves none of them.
 */
async function nextOffer(m, old) {
  const missing = await unservedParents(node(), under);
  const served = under.filter((p) => !missing.includes(p));
  const line = missing.length ? `the node does not serve ${missing.join(", ")}: the offer sells under ${served.join(", ") || "nothing (closed)"} until it does` : undefined;
  if (line !== underLine) { if (line) log(line); underLine = line; }
  if (!served.length) return old === undefined ? undefined : null;
  const spec = await node().api("/api/chain/spec", marketPath);
  const terms = offerTerms(args, spec.targetBlockTime);
  const full = terms.maxChains !== undefined && BigInt(paidChains(m, self).size) >= terms.maxChains;
  const measured = BigInt(Math.round(mine?.rate() ?? 0));
  const hashrate = terms.hashrate ?? parseTerms(old)?.hashrate ?? (measured > 0n ? (measured * PROMISE_PERCENT) / 100n : undefined);
  if (hashrate === undefined) {
    const line = "the offer waits for the miner's first minute, to promise a hash rate it can keep (or give --hashrate)";
    if (line !== rateLine) log((rateLine = line));
    return undefined;
  }
  const text = formatTerms({ ...terms, hashrate, sells: full ? "renewals" : "new", under: served });
  return text === old ? undefined : text;
}

async function ensureOffer(m) {
  const old = m.offers.get(self), offer = await nextOffer(m, old);
  if (offer === undefined) return false;
  const write = { key: offerKey(self), ...(old === undefined ? {} : { oldValue: old }), ...(offer === null ? {} : { newValue: offer }) };
  log(offer === null ? "closing the offer: its node serves none of the chains it sells under" : `${old === undefined ? "writing" : "changing"} the offer: ${offer.replaceAll("\n", ", ")}`, await send([write], offer === null ? undefined : (nonce) => offerOut.mark(nonce)));
  return true;
}

/**
 * `--burn`: what the burned total lacks, once; a later pass sends the same
 * transaction until it lands. Last in a pass, so a burn waiting on coin
 * never holds up hosting.
 */
async function ensureBurn() {
  if (burnAmount === undefined) return;
  try {
    const done = await burn({ sdk, node: rpcURL(), fetchImpl: authed, privateKey, chain: burnOn, amount: burnAmount, atLeast: true, fee: args.fee });
    if (done) log(`burning ${done.amount} on ${burnOn} to ${done.to} (burned so far ${done.burned}, --burn ${burnAmount})`, done.tx);
  } catch (e) { log("could not burn (will retry)", e.message); }
}

/** The Volumes the sponsor sold pins of: never unpinned, though a launch pinned them first. */
function sponsored() {
  try { return JSON.parse(readFileSync(join(sponsorDir, "storage.json"), "utf8")).flatMap((r) => [r.root, ...(r.volumes ?? [])]); } catch { return []; }
}

// ---- one pass ----

let checked = false, marketRuns = false, syncLine, sponsor, mine, moving = false, fundLine, state, measuredAt = 0;
/** What its launches pinned on this market, beside its key: all it ever unpins. */
const pinned = launchPins(launchPinsFile(dirname(resolve(args.key)), marketPath), (line) => log(line));

/** The sponsor beside the node, stopped while `fund` moves coin from its key. */
function startSponsor() {
  if (!root || sponsor || args.once) return;
  mkdirSync(sponsorDir, { recursive: true });
  sponsor = supervise({ bin: sponsorBin, log, args: sponsorArgs({ node: rpcURL(), cookieFile: join(root, "chains/Nexus/.cookie"), key: sponsorKey,
    port: args["sponsor-port"], publicURL: sponsorURL, market: marketPath, storageRate: args["storage-rate"], storageFile: join(sponsorDir, "storage.json"),
    storageBudget, payTo: sponsorAddress, loopback: args["sponsor-loopback"] }) });
  log(`sponsor on ${sponsorURL && args["sponsor-loopback"] ? `127.0.0.1:${args["sponsor-port"]}, public at ${sponsorURL} through the proxy beside it` : sponsorURL ? `every interface, port ${args["sponsor-port"]}, public at ${sponsorURL}` : `127.0.0.1:${args["sponsor-port"]} only (no --sponsor-url)`}`);
}

/**
 * Whether the seller's key holds the fees of its next two writes. When it
 * does not, beside the node, it moves them from the sponsor key's block
 * rewards: the same transaction each pass until it lands. lattice-sponsor
 * signs with that key too, so its own is stopped first, and started again
 * once the move has landed; nothing moves while a transaction it signed may
 * still land.
 */
async function fund() {
  const n = node();
  const [seller, sponsorAccount, info] = await Promise.all([n.account(marketPath, self), n.account(marketPath, sponsorAddress), n.api("/api/chain/info", marketPath)]);
  const fee = BigInt(args.fee ?? info.minRelayFee ?? 1), canMove = !!root;
  // A lattice-sponsor on the port that this seller does not run (started by
  // hand, or another seller's) may sign with the sponsor's key.
  const otherSponsor = canMove && !sponsor && seller.balance < 2n * fee && await sponsorAnswers(args["sponsor-port"]) ? args["sponsor-port"] : undefined;
  const { holds, funds } = canMove ? sponsorBooks(sponsorDir) : {};
  const spare = sponsorAccount.balance - sweepReserve({ chain: marketPath, self: sponsorAddress, float: 0n, holds, funds });
  const step = fundingStep({ fee, seller: seller.balance, sponsor: spare > 0n ? spare : 0n, canMove, otherSponsor,
    chain: marketPath, address: self, interval: args.interval });
  moving = false;
  if (step.ready) { fundLine = undefined; return true; }
  if (step.wait) { if (step.wait !== fundLine) log((fundLine = step.wait)); return false; }
  const pending = () => signedPending({ chain: marketPath, self: sponsorAddress, nonce: sponsorAccount.nonce, holds: sponsorBooks(sponsorDir).holds });
  if (pending()) return false;
  if (sponsor) {
    log("the seller's key is short of fees: the sponsor stops while block rewards move to it");
    await sponsor.stop();
    sponsor = undefined;
    // It may have signed one more as it stopped: it starts again, and a later pass moves the coin.
    if (pending()) return false;
  }
  moving = true;
  const body = sdk.buildTransfer({ from: sponsorAddress, to: self, amount: step.move, fee, nonce: sponsorAccount.nonce, chainPath: marketPath.split("/") });
  const sponsorPrivate = sdk.hexToBytes(JSON.parse(readFileSync(sponsorKey, "utf8")).privateKey);
  try {
    const tx = await submit(sdk, rpcURL(), body, sponsorPrivate, authed);
    const line = `moving ${step.move} market coin of the sponsor key's block rewards to the seller's key for its fees (the sponsor starts once it has landed)`;
    if (line !== fundLine) log((fundLine = line), tx);
  } catch (e) { log("moving the sponsor's block rewards to the seller's key: not taken yet (will retry)", e.message); }
  return false;
}

async function pass() {
  if (root) port = await rpcPort(root, args.lattice, authed);
  if (!checked) { log(`node ${await nodeVersion(rpcURL(), authed)}`); checked = true; }
  // The market first: a fresh node does not read it yet.
  {
    const { fragment, condition } = await readFragment();
    const missing = sellerChains({ market: marketPath }).filter((p) => !(fragment.hostedChains ?? []).includes(p));
    if (missing.length) {
      await rpc(FRAGMENT, { ...fragment, hostedChains: ordered([...(fragment.hostedChains ?? []), ...missing]) }, "PUT", condition);
      log("hosting", missing.join(" "));
    }
  }
  // Nothing is read off the market, funded, written or burned before the
  // node has synced it.
  const sync = await chainSync(rpcURL(), marketPath, authed, "market");
  if (!sync.synced) {
    if (sync.line !== syncLine) log((syncLine = sync.line));
    return;
  }
  syncLine = undefined;
  // Nothing is mined, sponsored, hosted, funded, unpinned or written on a
  // market this version cannot read: it stops, exit 78 (a configuration error).
  if (!marketRuns) {
    const spec = await node().spec(marketPath);
    if (!spec) throw Object.assign(new Error(`waiting for the node to host ${marketPath}`), { waiting: true });
    const wrong = leaseMismatch(spec, marketPath);
    if (wrong) throw Object.assign(new Error(wrong), { refused: true });
    marketRuns = true;
  }
  if (!mine && !args.once) {
    mine = miner({ rpc: rpcURL(), fetchImpl: authed, to: sponsorAddress, log });
    const was = mine;
    was.done.catch((e) => { log(`miner stopped (starting it again next pass): ${e.message}`); if (mine === was) mine = undefined; });
  }
  const closing = existsSync(files.closing);
  // Short of coin, it still serves what is paid; its first offer waits.
  const funded = await fund();
  const n = node();
  const m = await leaseMarket(sdk, n, marketPath, { host: self }).catch((e) => {
    throw e.status === 404 ? Object.assign(new Error(`waiting for the node to host ${marketPath}`), { waiting: true }) : e;
  });
  const open = m.offers.has(self);
  if (open) offerOut.clear();
  const ready = closing || open || funded;
  if (ready && !moving) startSponsor();
  const running = async (path) => { try { return (await n.api("/api/block/0", path)).hash; } catch (e) { if (e.status === 404) return undefined; throw e; } };
  if (!state) {
    // What an earlier run hosted for leases: kept until this one sees they are gone for good.
    const own = sellerChains({ market: marketPath, under });
    const hosted = ((await readFragment()).fragment.hostedChains ?? []).filter((p) => !own.includes(p));
    const ran = await Promise.all(hosted.map(async (path) => ({ path, genesis: await running(path) ?? null })));
    state = hostState({ height: m.height, hosted: ran, files: genesisFiles(join(dirname(resolve(args.key)), `genesis-${marketPath.replaceAll("/", "_")}`)), pinned });
  }
  const paid = paidChains(m, self);
  const [sellerAccount, sponsorAccount] = await Promise.all([n.account(marketPath, self), n.account(marketPath, sponsorAddress)]);
  log(report({ market: marketPath, height: m.height, seller: { address: self, balance: sellerAccount.balance }, sponsor: { address: sponsorAddress, balance: sponsorAccount.balance },
    paid, sells: parseTerms(m.offers.get(self))?.sells, storage: root ? await sponsorStorage(args["sponsor-port"]) : REMOTE_STORAGE }).join("\n  "));

  if (paid.size && Date.now() - measuredAt >= 600_000) { measuredAt = Date.now(); for (const line of await promiseLines({ n, m, self })) log(line); }

  // The market, the parents it sells under and every chain it hosts this
  // pass, with the chains above each; then each leased genesis not launched yet.
  const clear = await leasePass({ sdk, m, self, rpc, running, state, log, others: sponsored, list: (paths) => listInFragment(sellerChains({ market: marketPath, owed: paths, under })) });

  if (closing) {
    // Closed here too: one sent just before `hearth stop` can land after it.
    if (open) {
      try { log("closing the offer", await send([{ key: offerKey(self), oldValue: m.offers.get(self) }])); }
      catch (e) { log("closing: waiting for the close of the offer to land:", e.message); }
      return;
    }
    const sent = offerOut.read();
    // Its turn taken, it landed or never will. The market was read before the account: the next pass sees which.
    if (sent && sellerAccount.nonce > sent.nonce) offerOut.clear();
    else if (sent) log("closing: the last offer sent may still land, so it waits to close it");
    else if (!paid.size && !state.paths.size && !clear.length) {
      const { fragment, condition } = await readFragment();
      if (fragment.hostedChains) await rpc(FRAGMENT, undefined, "DELETE", condition);
      log("closed: nothing paid is left; no longer hosts", (fragment.hostedChains ?? []).join(" ") || "anything");
      quit(0);
    } else log(paid.size ? `closing: serving ${paid.size} paid chains` : "closing: clearing what ended");
  }
  // One write of its key's a pass: its offer, else what it clears off the market, else the burn.
  if (!closing && ready && await ensureOffer(m).catch((e) => { log("could not write the offer (will retry)", e.message); return false; })) return;
  if (clear.length) {
    try { log(`clearing ${clear.length} records off the market`, await send(clear)); return; }
    catch (e) { log("could not clear the market (will retry)", e.message); }
  }
  await ensureBurn();
}

// `hearth stop` finds this process by its pid, beside the node.
const files = sellerFiles({ root, key: resolve(args.key) }), offerOut = offerSent(files.offer);
if (startsReopened({ resume: args.resume, files })) log("put on sale by the operator: not closing");

mkdirSync(files.dir, { recursive: true });
const pidFile = files.pid;
writeFileSync(pidFile, `${process.pid}\n`);
const quit = (code) => { mine?.stop(); sponsor?.stop(); rmSync(pidFile, { force: true }); process.exit(code); };
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { log("stopping: the miner and the sponsor stop with the seller"); quit(0); });

log(`selling hosting on ${marketPath} as ${self}`);
for (;;) {
  try { await pass(); } catch (e) {
    if (e.tooOld) { console.error(`hearth: ${e.message}`); quit(2); }
    if (e.refused) { console.error(`hearth: ${e.message}`); quit(78); }
    log(...(e.waiting ? [e.message] : ["pass failed:", e.message]));
  }
  if (args.once) break;
  await new Promise((r) => setTimeout(r, Number(args.interval) * 1000));
}
quit(0);
