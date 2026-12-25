// Hearth: launch a Lattice chain without running a node.
//
// Everything is read from the market chain through any node that hosts it,
// verified by CID (client/market.mjs): its state says which host is paid to
// run which chain, until when, at what promised hash rate
// (client/leases.mjs). Each promise is checked against the chain's own
// blocks. The account is a key kept in this browser; it signs every write.
// The buyer configures its chain and this page mints the chain's genesis
// (app/genesis.mjs); the lease carries it to each host. Coin is bought from sellers on the market chain with
// parent-chain coin, through Lattice's own exchange: the seller's deposit,
// the buyer's receipt on the parent, the buyer's withdrawal.
import * as sdk from "../vendor/lattice-sdk.js";
import { loadGenesis } from "../vendor/lattice-genesis.js";
import { HEARTH_MARKET, reader } from "../client/market.mjs";
import { chainReaders, declaredNodes } from "../client/chains.mjs";
import { deliveredHashrate, leaseMarket, leaseMismatch, noRenewal, parseTerms, promiseState, renewLease } from "../client/leases.mjs";
import { moduleCID, isAddress, burnAddress, pathFromNexus } from "../client/records.mjs";
import { volumeLoader } from "../client/state.mjs";
import { snippet } from "./snippet.mjs";
import { uniqueNodes, nodesNow, disagreeMessage } from "./anchor.mjs";
import { answeringHosts } from "./answering.mjs";
import { MOST_READ, launchAttempt, launchCheck, offersFor, pick, renewalStanding, standing } from "./launch.mjs";
import { DISMISSED, confirmSale, runPurchase as purchase } from "./purchase.mjs";
import { STATES, recordOf } from "./record.mjs";
import { patientFetch } from "./patient.mjs";
import { chainSpec, genesisRefused, mintGenesis, BLOCK_REWARD } from "./genesis.mjs";
import { once } from "./once.mjs";
import { formatRate } from "../client/mining.mjs";
import { recordsBody, depositBody, submit, keyFileJSON } from "../client/tx.mjs";

// The browser SDK a buyer's page loads: this repository's vendored copy
// (vendor/lattice-browser.js) at a release tag. null until a tag holds it;
// the app itself imports the local file.
const SDK_TAG = "v3.1.0";
const SDK_URL = `https://cdn.jsdelivr.net/gh/hearthnet/hearth@${SDK_TAG}/vendor/lattice-browser.js`;
const DOCS = "https://hearthnet.github.io/";

// ---- configuration: ?node=&entry=&market=&genesis=&sponsor= override the defaults ----
const params = new URLSearchParams(location.search);
// The market this page reads and its genesis (client/market.mjs), so a node
// serving another chain at that path is never read as the market. ?market=
// with ?genesis= reads another.
const cfg = {
  // Any node hosting Nexus: it lists the market's nodes (findNode), and every other chain's (nodesFor).
  entry: params.get("entry") ?? "https://rpc.lattice.build",
  node: params.get("node"),
  market: params.get("market") ?? HEARTH_MARKET.path,
  // A fee sponsor that pays out the parent's coin for work; none by default.
  sponsor: params.get("sponsor") ?? "",
  blockSeconds: Number(params.get("blockSeconds") ?? 60),
};
const marketPath = cfg.market.split("/");
const parentPath = marketPath.slice(0, -1).join("/");
const directory = marketPath.at(-1);
const coinName = "Hearth coin", parentCoin = `${marketPath.at(-2)} coin`;

/** Nodes for `chainPath` the entry's network declares (`/api/chain/endpoints`, through the SDK's resolver): `[{ url, declaresSubmit }]`. */
const declared = (chainPath) => declaredNodes(sdk, cfg.entry, chainPath);
/**
 * A node serving the market, found through Lattice: of the nodes the entry
 * lists for it, all probed at once, each with a timeout, the fastest that
 * takes transactions (the app reads from and sends to one node) and whose
 * market has the market's genesis; none, the entry.
 */
const marketGenesis = params.get("genesis") ?? (cfg.market === HEARTH_MARKET.path ? HEARTH_MARKET.genesis : undefined);
async function findNode() {
  const market = cfg.market.split("/"), genesis = marketGenesis;
  const hosts = await declared(cfg.market);
  const fastest = (some) => Promise.any(some.map(async ({ url }) => {
    if (genesis && (await new sdk.NodeClient(url, market).chainInfo(AbortSignal.timeout(5_000))).genesisHash !== genesis) throw new Error("another chain");
    return url;
  }));
  try { return await fastest(hosts.filter((h) => h.declaresSubmit)); } catch { return cfg.entry; }
}
if (!cfg.node) cfg.node = await findNode();
/** Every read of a chain goes through this: public nodes limit how fast a browser may ask. */
const fetchImpl = patientFetch();
const r = reader(sdk, cfg.node, { fetchImpl });

/**
 * Readers of the chain above an ordered one, which the market's node may
 * not host (client/chains.mjs): the app's node when it serves the chain,
 * else the fastest node the entry lists for it.
 */
const { readerOf } = chainReaders(sdk, r, { entry: cfg.entry, fetchImpl });

/**
 * The nodes serving `chainPath` from `genesis`, those taking transactions
 * first: the app's node and every node the entry lists for the chain, each
 * asked for the chain's genesis. Kept for a minute.
 */
const nodesOnce = once({ ttl: 60_000 });
const nodesFor = (chainPath, genesis) => nodesOnce(`${chainPath} ${genesis}`, async () => {
  const listed = await declared(chainPath);
  const urls = uniqueNodes(sdk, [...listed.filter((h) => h.declaresSubmit).map((h) => h.url), cfg.node, ...listed.map((h) => h.url)]);
  const serving = await Promise.all(urls.map((url) => new sdk.NodeClient(url, chainPath.split("/")).chainInfo(AbortSignal.timeout(5_000))
    .then((info) => (info.genesisHash === genesis ? url : null), () => null)));
  return serving.filter(Boolean);
});

// ---- small helpers ----
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmt = (n) => BigInt(n).toLocaleString("en-US");
const short = (a) => (a ? `${a.slice(0, 10)}…${a.slice(-4)}` : "");
const store = {
  // The key is the account's, on any market; what is bought, ordered or
  // chosen belongs to one market.
  // The prefix keeps the old name "lodger": renaming it would lose keys saved in browsers.
  name: (k, app = "lodger") => (k === "key" || k === "draft" ? `${app}:${k}` : `${app}:${cfg.market}:${k}`),
  get(k, d) {
    try {
      let v = localStorage.getItem(store.name(k));
      // Before the rename the app was Moorage; carry its entries over.
      if (v === null && (v = localStorage.getItem(store.name(k, "moorage"))) !== null) localStorage.setItem(store.name(k), v);
      return v === null ? d : JSON.parse(v);
    } catch { return d; }
  },
  /** Whether it was kept: a browser may refuse. */
  set(k, v) { try { localStorage.setItem(store.name(k), JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x))); return true; } catch { return false; } },
};
const revive = (o) => JSON.parse(JSON.stringify(o), (_, v) => (typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v));
const duration = (blocks) => {
  const s = Number(blocks) * cfg.blockSeconds;
  if (s >= 86400 * 2) return `${Math.round(s / 86400)} days`;
  if (s >= 3600 * 2) return `${Math.round(s / 3600)} hours`;
  if (s >= 120) return `${Math.round(s / 60)} minutes`;
  return `${s} seconds`;
};
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
/** A host's name: its address past the fixed `bafyrei`, 8 and 8. */
const hostName = (host) => { const k = host.replace(/^bafyrei/, ""); return `${k.slice(0, 8)}…${k.slice(-8)}`; };

// ---- the account: one key in this browser ----
const savedAccount = () => {
  const hex = store.get("key");
  if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex)) return null;
  const privateKey = sdk.hexToBytes(hex);
  return { privateKey, address: sdk.accountFromPrivateKey(privateKey).address };
};
let me = savedAccount();
/** Uses `privateKey` from now on, once this browser keeps it: coin sent to a key that is not kept is lost. */
function useKey(privateKey) {
  const hex = sdk.bytesToHex(privateKey);
  if (!store.set("key", hex) || store.get("key") !== hex) throw new Error("This browser does not let this page keep a key, so any coin sent to it would be lost. Allow site data for this page, or leave private browsing.");
  me = { privateKey, address: sdk.accountFromPrivateKey(privateKey).address };
}
/** This browser's account: the one another tab made meanwhile, else a new one. */
function makeAccount() {
  me = savedAccount();
  if (!me) useKey(sdk.generatePrivateKey());
  return me;
}
// Another tab made the account this one lacks.
addEventListener("storage", (e) => { if (e.key === store.name("key") && !me && (me = savedAccount())) { loadBalances(); route(); } });
const keyFile = () => keyFileJSON(sdk, me.privateKey);

const balances = { market: null, parent: null, at: 0 };
async function loadBalances() {
  if (!me) return;
  const [m, p] = await Promise.all([r.account(cfg.market, me.address).catch(() => null), r.account(parentPath, me.address).catch(() => null)]);
  balances.market = m; balances.parent = p; balances.at = Date.now();
  renderChip();
}
function renderChip() {
  const chip = $("#chip");
  if (!me) { chip.innerHTML = `<span>No account yet</span>`; return; }
  chip.innerHTML = `<span><b>${balances.market ? fmt(balances.market.balance) : "…"}</b> ${coinName}</span><span><b>${balances.parent ? fmt(balances.parent.balance) : "…"}</b> ${esc(parentCoin)}</span>`;
}

// ---- the market ----
let market = null, loading = null, policyRuns = false;
/** The market now, up to MOST_READ of it, with what this page follows (`more` lease keys) whatever its size. */
const readMarket = (more = []) => leaseMarket(sdk, r, cfg.market, { max: MOST_READ, keys: [...store.get("leases", []).map((x) => x.key), ...(location.hash.startsWith("#/order/") ? [decodeURIComponent(location.hash.slice(8))] : []), ...more] });
async function loadMarket(force = false) {
  if (!force && market && Date.now() - market.at < 15_000) return market;
  loading ??= (async () => {
    // Another policy's records would read as no offers and no leases.
    if (!policyRuns) {
      const { genesisHash } = await r.api("/api/chain/info", cfg.market);
      if (marketGenesis && genesisHash !== marketGenesis) throw new Error(`it serves another chain at ${cfg.market}, not the market`);
      const wrong = leaseMismatch(await r.spec(cfg.market), cfg.market);
      if (wrong) throw new Error(wrong);
      policyRuns = true;   // kept only once read and right: a failed read is tried again
    }
    const m = await readMarket();
    m.at = Date.now();
    // Each host's terms now: what a lease started now asserts and pays at.
    m.terms = new Map([...m.offers].map(([host, text]) => [host, parseTerms(text)]).filter(([, t]) => t));
    market = m;
    return m;
  })().finally(() => { loading = null; });
  return loading;
}
/** The chains `host` is paid to run now. */
const hostedBy = (m, host) => m.leases.filter((l) => l.host === host && l.live);

/** The hosts that answer now (app/answering.mjs), asked again once a minute. */
const answeringOnce = once({ ttl: 60_000 });
const answeringNow = (m) => answeringOnce("hosts", () => answeringHosts(sdk, { entry: cfg.entry, market: cfg.market, genesis: marketGenesis, height: m.height }));
const NOT_HEARD = "Not answering now";
const NOT_HEARD_HINT = "No machine answered for this host when this page asked the network. It may be gone, or run an older Hearth.";

// ---- promised, and got ----
/** Checks' answers, kept for five minutes (app/once.mjs). */
const checkOnce = once();
/** The most blocks read of one chain, and chains read of one host, unasked. */
const MAX_BLOCKS = 200, MAX_CHAINS = 3;
/** How long one chain's check may take, in ms: a host can't hide a record by not answering. */
const MOST_CHECK = 90_000;

const readers = new Map();
const readerAt = (node) => { if (!readers.has(node)) readers.set(node, reader(sdk, node, { fetchImpl })); return readers.get(node); };
/** The spec in a chain's genesis, read by its CID from a node serving it. */
async function specAt(node, cid) {
  const { volumes } = readerAt(node), volume = await volumes.get(cid), block = sdk.decodeCanonicalBlock(volume.rootBytes());
  return (await volumeLoader(volumes, sdk.decodeDagCbor)(block.specCID, volume)).node;
}
/** What the chain at `path` from `genesis` got in the last day, whoever mined it, and when it started. Throws UNSERVED, which is not kept, when no node serves it. */
const UNSERVED = new Error("no node serves it");
const chainGot = (path, genesis) => checkOnce(`got ${path} ${genesis}`, async () => {
  const [node] = await nodesFor(path, genesis);
  if (!node) throw UNSERVED;
  return deliveredHashrate(readerAt(node), path, { genesis, max: MAX_BLOCKS });
});
/** A lease's chain against its promise: `{ state, rate, last, started }` (app/record.mjs, `STATES`). */
async function check(m, lease) {
  try {
    const got = await Promise.race([chainGot(lease.path, lease.genesis), sleep(MOST_CHECK).then(() => { throw new Error("its nodes took too long to answer"); })]);
    return { ...got, state: promiseState(got, lease.hashrate) };
  } catch (e) {
    // The host takes a genesis off the market once its chain runs.
    if (e === UNSERVED) return m.genesis(lease.host, lease.path).then((left) => ({ state: left === undefined ? "unserved" : "starting" }), () => ({ state: "unread" }));
    console.error(e);
    return { state: "unread" };
  }
}
/** The chains of a host's to check unasked: a few of them, picked at random once a visit, so none can be put forward. */
const lots = new Map();
const lot = (key) => { if (!lots.has(key)) lots.set(key, Math.random()); return lots.get(key); };
const sampleOf = (m, host) => hostedBy(m, host).sort((a, b) => lot(a.key) - lot(b.key)).slice(0, MAX_CHAINS);
const recordFor = async (m, host) => recordOf(await Promise.all(sampleOf(m, host).map((l) => check(m, l))), hostedBy(m, host).length);
const statePill = (state) => `<span class="pill ${STATES[state].pill}">${STATES[state].label}</span>`;
const ago = (ms) => { const s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 120 ? `${s} s ago` : s < 7200 ? `${Math.round(s / 60)} min ago` : s < 172_800 ? `${Math.round(s / 3600)} hours ago` : `${Math.round(s / 86_400)} days ago`; };

/** The most this page pays for a transaction, whatever its node asks. */
const MOST_FEE = 100n;
const fee = async (chain) => {
  const asked = BigInt((await r.api("/api/chain/info", chain).catch(() => ({}))).minRelayFee ?? 1);
  if (asked > MOST_FEE) throw new Error(`${cfg.node} asks a fee of ${fmt(asked)} coin on ${chain}, more than the ${fmt(MOST_FEE)} this page pays. Nothing was paid.`);
  return asked;
};

/** Sign and send, retrying refusals a later block may clear; `onRetry` hears why. */
async function send(build, { tries = 60, onRetry } = {}) {
  for (let i = 0; ; i++) {
    try { return await submit(sdk, cfg.node, await build(), me.privateKey); }
    catch (e) {
      // Retried: refusals a later block may clear — nonceAhead (an earlier tx of ours not yet
      // in a block), unavailable (content not fetched yet), feeTooLow (a conflicting pooled tx).
      const retriable = e.status === 400 && /unavailable|feeTooLow|nonce/i.test(e.message);
      if (!retriable || i >= tries) throw e;
      onRetry?.(e);
      await sleep(4000);
    }
  }
}

// ---- routing ----
const routes = { "": viewLaunch, coin: viewCoin, hosts: viewHosts, orders: viewOrders, order: viewOrder, wallet: viewWallet };
let renderId = 0;
async function route() {
  const [name, ...rest] = location.hash.replace(/^#\/?/, "").split("?")[0].split("/");
  const id = ++renderId;
  for (const a of document.querySelectorAll("nav a")) {
    if (a.dataset.route === (name || "launch") || (name === "order" && a.dataset.route === "orders")) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const view = $("#view");
  try {
    await (routes[name] ?? viewLaunch)(view, decodeURIComponent(rest.join("/")), () => id === renderId);
  } catch (e) {
    console.error(e);
    if (id === renderId) view.innerHTML = `<div class="notice bad">Could not read the market from ${esc(cfg.node)}: ${esc(e.message)}. <a href="" onclick="location.reload();return false">Try again</a></div>`;
  }
  window.scrollTo?.(0, 0);
}
addEventListener("hashchange", route);

// ---- Launch a chain ----
// Sizes to start from; every number can be changed under Advanced.
const PRESETS = {
  small: { label: "Small app", targetBlockTime: 30000, maxBlockSize: 20000, maxStateGrowth: 10000, maxNumberOfTransactionsPerBlock: 100 },
  busy: { label: "Busy app", targetBlockTime: 5000, maxBlockSize: 1000000, maxStateGrowth: 1000000, maxNumberOfTransactionsPerBlock: 1000 },
};

// Who may write what: presets built from app/rules (build.sh there), or a
// module of the buyer's own.
const RULES = {
  anyone: { label: "Anyone can write", hint: "Anyone can write any key, and change or delete it." },
  own: { label: "Each person edits only their own keys", hint: "Every key ends with its writer's address, like <span class=\"mono\">events/42/&lt;address&gt;</span>, and only that person can change or delete it. Lists still read by prefix: <span class=\"mono\">events/</span> lists everyone's.", file: "own_keys.wasm" },
  once: { label: "Append-only (write once)", hint: "Anyone can add a new key; nobody can change or delete it after.", file: "write_once.wasm" },
  custom: { label: "Upload your own .wasm (advanced)", hint: "Policy modules you built." },
};
const rulesReady = Promise.all(Object.values(RULES).filter((x) => x.file).map(async (x) => {
  const bytes = new Uint8Array(await (await fetch(new URL(`./rules/${x.file}`, import.meta.url))).arrayBuffer());
  x.b64 = btoa(String.fromCharCode(...bytes));
  x.cid = moduleCID(sdk, x.b64);
}));
/** The genesis builder (vendor/lattice-genesis.js), loaded when first used. */
let builder;
const genesisBuilder = () => (builder ??= loadGenesis(new URL("../vendor/lattice-genesis.wasm", import.meta.url)).catch((e) => { builder = undefined; throw e; }));

/** The buyer's chain as last configured (the Launch page keeps it): what Hosts prices. */
const { label: _, ...SMALL } = PRESETS.small;
const DRAFT = { name: "", parent: parentPath, preset: "small", ...SMALL, premine: "21000", periods: "7", rules: "anyone", modules: {} };
const draft = () => ({ ...DRAFT, ...store.get("draft", {}) });
/** The spec a draft makes, numbers checked: `{ spec }`, or `{ error }`. */
function draftSpec(d, modules) {
  const n = (v) => Number(v);
  const sizes = { maxBlockSize: n(d.maxBlockSize), targetBlockTime: n(d.targetBlockTime), maxStateGrowth: n(d.maxStateGrowth), maxNumberOfTransactionsPerBlock: n(d.maxNumberOfTransactionsPerBlock) };
  for (const [k, v] of Object.entries(sizes)) if (!Number.isSafeInteger(v) || v < 1) return { error: `${k} must be a whole number above 0` };
  const premineCoin = Math.max(0, Math.floor(n(d.premine) || 0));
  return { spec: chainSpec({ ...sizes, premineCoin, moduleCIDs: Object.keys(modules) }) };
}

/** A launch is in flight (it outlives its view): no other Launch may start. */
let launchInFlight = false;
async function viewLaunch(view, _, current) {
  const m = await loadMarket();
  // The fees each step pays: an order and a withdrawal on the market, a receipt on its parent.
  const [, marketFee, parentFee] = await Promise.all([rulesReady.catch(() => {}), fee(cfg.market), fee(parentPath)]);
  if (!current()) return;
  const d = draft();
  const rulesChoice = RULES[d.rules] ? d.rules : Object.keys(d.modules ?? {}).length ? "custom" : "anyone";
  const numberField = (id, label, value, hint) => `<div><label for="${id}">${label}</label><input id="${id}" type="number" min="1" step="1" value="${esc(value)}">${hint ? `<p class="hint">${hint}</p>` : ""}</div>`;
  view.innerHTML = `
  <section>
    <h1>Launch an app</h1>
    <p class="lead">Name your app, choose who can write, and pay hosts for the time you want. This page makes your chain's first block; the hosts run it and see that it is mined. Then paste the code into your page. <a href="${DOCS}">How it works</a></p>
  </section>
  <section class="stack">
    <h2>1. Your app</h2>
    <div class="fields">
      <div><label for="name">App name</label><input id="name" type="text" autocomplete="off" spellcheck="false" placeholder="my-app" value="${esc(d.name)}"><p class="hint" id="pathHint"></p></div>
    </div>
    <fieldset class="stack" style="border:0;padding:0;margin:16px 0 0"><legend style="font-weight:600;font-size:14px;margin-bottom:4px">Who can write</legend>
      ${Object.entries(RULES).map(([k, x]) => `<label class="choice"><input type="radio" name="rules" value="${k}" ${k === rulesChoice ? "checked" : ""}><span><b>${x.label}</b><br><span class="hint">${x.hint}</span></span></label>`).join("")}
      <p id="customRules" ${rulesChoice === "custom" ? "" : "hidden"}><input type="file" id="modules" accept=".wasm" multiple><span class="hint" id="moduleList" style="display:block"></span></p>
      <p class="hint"><b>Rules are fixed at launch:</b> they can't be changed later. To change them, launch a new app.</p>
    </fieldset>
    <details${d.preset !== "small" || d.parent !== parentPath || d.premine !== "21000" ? " open" : ""}><summary>Advanced</summary>
      <div class="fields" style="margin-top:12px">
        <div><label for="parent">Under the chain</label><input id="parent" type="text" autocomplete="off" spellcheck="false" value="${esc(d.parent)}"><p class="hint">Only hosts that sell under this chain are listed. You pay for your chain alone.</p></div>
        <div><label for="preset">Size</label><select id="preset">${Object.entries(PRESETS).map(([k, p]) => `<option value="${k}" ${d.preset === k ? "selected" : ""}>${p.label}: ${p.targetBlockTime / 1000} s blocks, ${fmt(p.maxBlockSize / 1000)} kB</option>`).join("")}<option value="custom" ${d.preset === "custom" ? "selected" : ""}>Custom</option></select></div>
        ${numberField("maxBlockSize", "Block size (bytes)", d.maxBlockSize)}
        ${numberField("targetBlockTime", "Block time (ms)", d.targetBlockTime)}
        ${numberField("maxStateGrowth", "New state a block (bytes)", d.maxStateGrowth)}
        ${numberField("maxNumberOfTransactionsPerBlock", "Transactions a block", d.maxNumberOfTransactionsPerBlock)}
        <div><label for="premine">Coin your app starts with</label><input id="premine" type="number" min="0" step="1" value="${esc(d.premine)}"><p class="hint">Paid to your account on the app's own chain. Writes pay fees from it.</p></div>
      </div>
      <p class="hint">Your app runs as its own chain, <span class="mono" id="pathFull"></span>. Each host sets one price a period for a chain, and the largest block rate and state growth it takes: hosts whose limits are below your chain's are not listed. Each block pays ${fmt(BLOCK_REWARD)} of its coin to whoever mines it.</p>
    </details>
  </section>
  <section class="stack">
    <h2>2. Hosts</h2>
    <p class="muted small">Two hosts are picked for you when two are open and answering, of like speed where there are: if one stops, the other keeps your app online. Each is paid separately, and promises your chain a hash rate, whoever mines it. The record says how the chains it runs now are doing against that. <a href="#/hosts">Compare hosts</a></p>
    <div id="offers"></div>
  </section>
  <section class="stack">
    <h2>3. Pay and launch</h2>
    <div class="row"><div style="width:140px"><label for="periods">Periods</label><input id="periods" type="number" min="1" step="1" value="${esc(d.periods)}"><p class="hint" id="periodHint"></p></div><p class="muted" id="cost" style="margin-top:22px"></p></div>
    <div id="launchNote"></div>
    <div id="pending"></div>
    <p class="small muted">Your lease starts as soon as it is in a block. If someone else's payment for the same name lands first, yours is refused and you pay nothing. When paid time ends, a host stops hosting your app and deletes it. Anyone can pay for more time from the app's page.</p>
    <div class="row"><button class="btn primary" id="launch">Launch</button></div>
  </section>`;

  let custom = d.modules ?? {};
  const rules = () => document.querySelector("input[name=rules]:checked")?.value ?? "anyone";
  const modules = () => {
    const k = rules();
    if (k === "custom") return custom;
    return RULES[k].cid ? { [RULES[k].cid]: RULES[k].b64 } : {};
  };
  const SIZE_FIELDS = ["maxBlockSize", "targetBlockTime", "maxStateGrowth", "maxNumberOfTransactionsPerBlock"];
  const read = () => ({ name: $("#name").value.trim(), parent: $("#parent").value.trim().replace(/\/+$/, ""), preset: $("#preset").value, premine: $("#premine").value, periods: $("#periods").value, rules: rules(), modules: custom,
    ...Object.fromEntries(SIZE_FIELDS.map((f) => [f, $(`#${f}`).value])) });
  // Hearth coin for sale: a buyer short of it pays in the parent's coin, and Launch buys it first.
  let forSale = [];
  const readSales = async () => { forSale = (await r.deposits(cfg.market, { limit: MOST_SALES })).filter((x) => x.amountDeposited > marketFee); };
  readSales().then(() => current() && refresh()).catch(() => {});
  /** The cheapest sale that covers `short`: a purchase lands the sale less the withdrawal's fee. */
  const dealFor = (short) => forSale.filter((x) => x.amountDeposited - marketFee >= short && x.demander !== me?.address)
    .sort((a, b) => (a.amountDemanded < b.amountDemanded ? -1 : 1))[0];
  const saved = store.get("hosts", null);
  let chosen = Array.isArray(saved) ? saved : [];
  // Hosts are picked for the buyer until they pick themselves (unchecking every host stays unchecked).
  let autoPick = chosen.length === 0;
  let lastError = null;
  // Prices for the configuration as it stands; recomputed as it changes (`priced` is the latest).
  let priced = { offers: [] };
  // Hosts whose chains get less than promised, as their records are read: never picked for the buyer.
  const doubted = new Set();
  let repicked = 0;
  // The hosts that answer now: undefined until the network has been asked, and nobody is picked for the buyer before.
  let answering;
  const records = new Map();   // read once a visit, not at every key pressed
  const recordOnce = (host) => { if (!records.has(host)) records.set(host, recordFor(m, host)); return records.get(host); };

  const reprice = () => {
    const now = read(), s = draftSpec(now, modules());
    priced = s.error ? { error: s.error, offers: [] } : { offers: offersFor({ terms: m.terms, parent: now.parent, spec: s.spec }), spec: s.spec };
    refresh();
  };

  let dealShown;   // the sale Launch was shown to buy, whose price is the most it pays
  const refresh = () => {
    dealShown = undefined;
    const now = read();
    store.set("draft", now);
    $("#customRules").hidden = rules() !== "custom";
    $("#moduleList").textContent = Object.keys(custom).length ? `Modules: ${Object.keys(custom).map(short).join(", ")}` : "";
    const shown = priced.offers;
    const before = chosen.length;
    chosen = chosen.filter((h) => shown.some((x) => x.host === h));
    if (before && !chosen.length) autoPick = true;   // what they picked is gone: pick again
    if (!chosen.length && autoPick) chosen = pick(shown.filter((x) => answering?.has(x.host) && !doubted.has(x.host))).map((x) => x.host);
    const silent = (host) => answering !== undefined && !answering.has(host);
    $("#offers").innerHTML = priced.error ? `<div class="notice bad">${esc(priced.error)}</div>`
      : !priced.spec ? `<p class="muted">Pricing your chain…</p>`
      : shown.length === 0 ? `<div class="empty">No host sells under ${esc(now.parent)} for a chain this size right now. Check back, or see <a href="#/hosts">Hosts</a>.</div>`
      : `<div class="table-scroll"><table><thead><tr><th></th><th>Host</th><th class="num">Price</th><th>Promises</th><th>Record</th></tr></thead><tbody>${shown.map((x) => `<tr data-host="${esc(x.host)}"><td><input type="checkbox" name="offer" value="${esc(x.host)}" ${chosen.includes(x.host) ? "checked" : ""} aria-label="Choose ${esc(hostName(x.host))}"></td>
            <td class="mono">${esc(hostName(x.host))}${silent(x.host) ? `<br><span class="pill warn" data-silent title="${NOT_HEARD_HINT}">${NOT_HEARD}</span>` : ""}</td>
            <td class="num"><b>${fmt(x.price)}</b> <span class="muted small">per ${duration(x.offer.period)}</span></td>
            <td class="small">${formatRate(x.offer.hashrate)}</td>
            <td class="small" data-record><span class="muted">Checking its chains…</span></td></tr>`).join("")}</tbody></table></div>`;
    for (const x of shown) recordOnce(x.host).then((record) => {
      if (!current()) return;
      const el = document.querySelector(`[data-host="${CSS.escape(x.host)}"] [data-record]`);
      if (el) el.innerHTML = record.bad ? `<span style="color:var(--bad)">${esc(record.text)}</span>` : esc(record.text);
      if (!record.bad || doubted.has(x.host)) return;
      doubted.add(x.host);
      // Picked for the buyer, and doing badly: pick again.
      if (autoPick && chosen.includes(x.host) && !launchInFlight) { chosen = []; repicked = Date.now(); refresh(); }
    });
    for (const box of document.querySelectorAll("input[name=offer]")) box.onchange = () => {
      autoPick = false; lastError = null;
      chosen = box.checked ? [...chosen, box.value] : chosen.filter((k) => k !== box.value);
      store.set("hosts", chosen); refresh();
    };
    const offers = chosen.map((h) => shown.find((x) => x.host === h));
    const periods = BigInt(Math.max(1, Math.floor(Number(now.periods) || 1)));
    const path = now.parent ? `${now.parent}/${now.name}` : now.name;
    const nameOK = sdk.isValidChildDirectory?.(now.name) !== false && /^[a-z0-9][a-z0-9-]{0,39}$/.test(now.name);
    $("#pathHint").innerHTML = now.name && !nameOK ? `<span style="color:var(--bad)">Lowercase letters, digits and dashes, up to 40.</span>` : "Lowercase letters, digits and dashes.";
    $("#pathFull").textContent = path || "…";
    const lengths = [...new Set(offers.map((x) => x.offer.period))];
    $("#periodHint").textContent = lengths.length === 1 ? `× ${duration(lengths[0])} = ${duration(lengths[0] * periods)}` : "";
    const cost = offers.reduce((sum, x) => sum + x.price * periods, 0n);
    $("#cost").innerHTML = offers.length === 0 ? ""
      : offers.length === 1 ? `<b>${fmt(cost)} ${coinName}</b> for ${duration(offers[0].offer.period * periods)} of hosting`
      : `<b>${fmt(cost)} ${coinName}</b>: ${offers.map((x) => `${fmt(x.price * periods)} for ${duration(x.offer.period * periods)} at ${esc(hostName(x.host))}`).join(", ")}`;
    const out = { offers, path, periods, now, mods: modules(), nameOK, cost };
    const note = $("#launchNote");
    const button = $("#launch");
    // A launch in flight owns the button and the note until it ends.
    if (launchInFlight) { button.disabled = true; return out; }
    const known = !me || (balances.market && balances.parent);   // unknown is not zero: never buy on a failed read
    const have = balances.market?.balance ?? 0n, need = cost + marketFee;
    const lacking = offers.length > 0 && known && have < need;
    button.disabled = !offers.length || !nameOK || !now.parent;
    if (RULES[rules()].file && !RULES[rules()].cid) { note.innerHTML = `<div class="notice bad">These rules did not load. <a href="" onclick="location.reload();return false">Reload</a> to try again.</div>`; button.disabled = true; }
    // A coin purchase not finished (in progress, or failed after paying): finish or dismiss it first.
    else if (buying && buying.step !== "done") { note.innerHTML = `<div class="notice">Finish or dismiss your coin purchase below before launching.</div>`; button.disabled = true; showPending(); }
    else if (!known) { note.innerHTML = `<p class="small muted">Reading your balance…</p>`; button.disabled = true; }
    else if (lacking) {
      // Short of Hearth coin: pay in the parent's coin instead, through the cheapest sale that covers it.
      const deal = dealFor(need - have), pay = deal ? deal.amountDemanded + parentFee : 0n, hasParent = balances.parent?.balance ?? 0n;
      if (!deal) { note.innerHTML = `<div class="notice">This takes ${fmt(need)} ${coinName}${me ? `; you have ${fmt(have)}` : ""}, and nobody is selling enough right now. <a href="#/coin">See what's for sale</a></div>`; button.disabled = true; }
      else if (hasParent < pay) { note.innerHTML = `<div class="notice">This costs <b>${fmt(pay)} ${esc(parentCoin)}</b>${me ? `; you have ${fmt(hasParent)}` : ""}. ${me ? "" : "Launching makes an account in this browser. "}<a href="#/coin">Get ${esc(parentCoin)}</a></div>`; button.disabled = true; }
      else {
        const landed = deal.amountDeposited - marketFee, left = have + landed - need;
        dealShown = deal;
        note.innerHTML = `<p class="small muted">This costs <b>${fmt(pay)} ${esc(parentCoin)}</b>: Launch buys ${fmt(landed)} ${coinName} with it (the cheapest sale that covers this), then pays ${offers.length > 1 ? "the hosts" : "the host"}${left > 0n ? `; the ${fmt(left)} left over stays in your account` : ""}. It takes a few minutes. There are no refunds: <a href="#/hosts">check ${offers.length > 1 ? "each host's" : "the host's"} record</a> first.</p>`;
      }
    }
    else note.innerHTML = offers.length ? `<p class="small muted">There are no refunds: <a href="#/hosts">check a host's record</a> first. If a host changes its terms before your payment lands, the market refuses it and nothing is paid.</p>` : "";
    const quiet = offers.filter((x) => silent(x.host));
    if (quiet.length) note.insertAdjacentHTML("afterbegin", `<div class="notice">${quiet.map((x) => esc(hostName(x.host))).join(" and ")} ${quiet.length > 1 ? "are" : "is"} not answering now. If a host is gone, your app does not run there, and there are no refunds.</div>`);
    else if (!offers.length && autoPick && shown.length) note.innerHTML = answering === undefined ? `<p class="small muted">Asking which hosts are answering…</p>` : `<div class="notice">No host could be picked for you: none is both answering now and keeping its promises. Try again in a few minutes, or choose one yourself.</div>`;
    if (lastError) note.insertAdjacentHTML("afterbegin", `<div class="notice bad">${esc(lastError)}</div>`);
    button.textContent = lacking && !button.disabled ? "Buy coin and launch" : "Launch";
    return out;
  };
  const edit = () => { lastError = null; refresh(); };
  const editSize = () => { lastError = null; reprice(); };
  $("#name").oninput = edit;
  $("#periods").oninput = edit;
  $("#premine").oninput = editSize;
  let parentTimer;
  $("#parent").oninput = () => { clearTimeout(parentTimer); parentTimer = setTimeout(editSize, 400); };
  for (const f of SIZE_FIELDS) $(`#${f}`).oninput = () => { $("#preset").value = "custom"; editSize(); };
  $("#preset").onchange = () => {
    const p = PRESETS[$("#preset").value];
    if (p) for (const f of SIZE_FIELDS) $(`#${f}`).value = p[f];
    editSize();
  };
  for (const radio of document.querySelectorAll("input[name=rules]")) radio.onchange = editSize;
  $("#modules").onchange = async (e) => {
    custom = {};
    for (const file of e.target.files) {
      const b64 = btoa(String.fromCharCode(...new Uint8Array(await file.arrayBuffer())));
      custom[moduleCID(sdk, b64)] = b64;
    }
    reprice();
  };
  if (me) loadBalances().then(() => current() && refresh());
  refresh();
  reprice();
  answeringNow(m).catch(() => new Set()).then((heard) => { answering = heard; if (current() && !launchInFlight) { if (autoPick) repicked = Date.now(); refresh(); } });
  // Coin that lands while this page is open (the 20 s balance check) updates what Launch can do.
  refreshYou = () => { if (current()) refresh(); };

  $("#launch").onclick = async () => {
    if (launchInFlight || (buying && buying.step !== "done")) return;
    if (Date.now() - repicked < 1500) return;   // the hosts changed under the pointer: let the buyer see them
    const { offers, path, periods, now, mods, nameOK, cost } = refresh();
    if (!offers.length || !nameOK || !priced.spec) return;
    const spec = priced.spec, agreed = dealShown;
    const button = $("#launch");
    button.disabled = true; launchInFlight = true; lastError = null;
    try {
      if (!me) makeAccount();
      // The genesis on the parent's state now, refused before anything is paid if no node would run it.
      const mint = async (parent) => {
        const { buildChildGenesis } = await genesisBuilder();
        const tip = await parent.tip(now.parent);
        // Never ahead of the parent's own clock: a node holds a genesis from the future until its time comes.
        const timestamp = Math.min(Date.now(), Number(tip.block.timestamp));
        const { value } = mintGenesis(buildChildGenesis, { spec, path, premineTo: me.address, modules: mods, parentStateCID: tip.block.postStateCID, timestamp });
        const why = genesisRefused(sdk, { value, path });
        if (why) throw new Error(`No node would run this chain: ${why}. Nothing was paid.`);
        return value;
      };
      button.textContent = "Checking your chain…";
      const parent = await readerOf(now.parent);
      await mint(parent);
      // Short of Hearth coin: buy it first (Buy coin's own purchase, shown here). Whatever happens
      // after, the coin bought stays in this browser's account.
      await loadBalances();
      if (!balances.market || !balances.parent) throw new Error(`Could not read your balance from ${cfg.node}. Try again.`);
      const need = cost + marketFee;
      const missing = need - balances.market.balance;
      if (missing > 0n) {
        await readSales();
        const deal = dealFor(missing);
        if (!deal) throw new Error(`Nobody is selling ${fmt(missing)} ${coinName} right now.`);
        // Never more than the price on the page: a sale it showed may be gone, or a balance changed.
        if (!agreed || deal.amountDemanded > agreed.amountDemanded) throw new Error("The price changed since you saw it, so nothing was paid. Check the new one below and press the button again.");
        button.textContent = "Buying coin…";
        await buy(deal);
        if (buying?.step !== "done") throw new Error(buying?.error ?? "Buying coin did not finish.");
        buying = null; store.set("buying", null);
        // Left this page while buying: the coin stays in the account, and nothing is paid.
        if (!current()) { launchInFlight = false; refreshYou?.(); return; }
        $("#pending").innerHTML = "";
        await loadBalances();
        if ((balances.market?.balance ?? 0n) < need) throw new Error(`You hold ${fmt(balances.market?.balance ?? 0n)} ${coinName} after buying, and this takes ${fmt(need)}. Launch again to buy the rest.`);
      }
      // The name: not already a chain under the parent, nor paid for by someone else.
      button.textContent = "Checking the name…";
      if (await parent.hasChild(now.parent, now.name)) throw new Error(`${path} is already a chain; pick another name.`);
      // Each host's terms exactly as the buyer was shown them (`m`, this page's read), and as they stand now.
      const picked = offers.map((x) => ({ host: x.host, terms: m.offers.get(x.host) }));
      launchCheck({ m: await loadMarket(true), chosen: picked, payer: me.address, path, name: hostName });
      // The genesis, on the parent's state now.
      button.textContent = "Making your chain…";
      const value = await mint(parent);
      button.textContent = offers.length > 1 ? "Paying the hosts…" : "Paying the host…";
      let sent;
      // One transaction pays every host (app/launch.mjs).
      await send(async () => {
        sent = await launchAttempt(sdk, { reader: r, market: cfg.market, chosen: picked, payer: me.address, path, value, periods, fee: () => fee(cfg.market), name: hostName });
        return sent.body;
      });
      const genesis = JSON.parse(value).genesis;
      store.set("leases", [...store.get("leases", []).filter((x) => !sent.keys.includes(x.key)), ...sent.keys.map((key) => ({ key, genesis, until: sent.until, height: sent.height }))]);
      store.set("draft", { ...store.get("draft", {}), name: "" });
      launchInFlight = false;
      location.hash = `#/order/${encodeURIComponent(sent.keys[0])}`;
    } catch (e) {
      launchInFlight = false;
      if (!current()) { refreshYou?.(); return; }
      lastError = e.message; refresh();
    }
  };
}

/** The most entries of the market's sales read, spent ones included. */
const MOST_SALES = 5000;

// ---- Buy coin: the main way to get coin ----
let buying = null;
async function viewCoin(view, _, current) {
  const need = BigInt(new URLSearchParams(location.hash.split("?")[1] ?? "").get("need") ?? 0);
  view.innerHTML = `
  <section>
    <h1>Buy ${coinName}</h1>
    <p class="lead">Hosts are paid in ${coinName}. You buy it with ${esc(parentCoin)}, and the chains check both sides of the trade: nobody holds your payment in between. Launching an app buys what it needs for you.</p>
  </section>
  <section class="stack" id="you"></section>
  <section class="stack"><div class="row"><h2>For sale</h2><span class="spacer"></span><button class="btn small" id="reload">Refresh</button></div><div id="deposits"><p class="muted">Reading the market…</p></div></section>
  <section class="stack" id="pending"></section>
  <section class="stack">
    <details id="earn"><summary>Need ${esc(parentCoin)}?</summary>
      <div class="stack" style="margin-top:12px">
        <p class="muted">Anyone holding ${esc(parentCoin)} can send it to your address.${cfg.sponsor ? ` You can also earn it with this device: it does work for the fee sponsor, which pays your address each time your earnings reach its payout. It keeps a few cores busy until you press Stop or close this page.` : ""} <a href="${DOCS}">More in the docs</a>.</p>
        ${cfg.sponsor ? `<div class="row"><button class="btn" id="grind">Earn with this device</button><span class="muted small" id="grindStatus"></span></div>` : ""}
      </div>
    </details>
    <details><summary>Sell ${coinName}</summary>
      <div class="stack" style="margin-top:12px">
        <p class="muted">Lock ${coinName} for a price in ${esc(parentCoin)}. It stays locked until someone pays; there is no cancel.</p>
        <div class="fields"><div><label for="sellAmount">${coinName} to sell</label><input id="sellAmount" type="number" min="1" step="1"></div><div><label for="sellPrice">for ${esc(parentCoin)}</label><input id="sellPrice" type="number" min="1" step="1"></div></div>
        <div class="row"><button class="btn" id="sell">Lock for sale</button><span class="small" id="sellNote"></span></div>
      </div>
    </details>
  </section>`;
  const you = () => {
    if (!$("#you")) return;   // a balance read landing after the page changed
    $("#you").innerHTML = me
      ? `<div class="grid"><div class="card soft"><p class="muted small">${coinName}</p><p class="stat">${balances.market ? fmt(balances.market.balance) : "…"}</p></div>
         <div class="card soft"><p class="muted small">${esc(parentCoin)} to pay with</p><p class="stat">${balances.parent ? fmt(balances.parent.balance) : "…"}</p></div>
         <div class="card soft"><p class="muted small">Your address</p><p class="mono" style="margin-top:6px">${esc(me.address)}</p></div></div>
         ${need > 0n ? `<div class="notice info">You need ${fmt(need)} more ${coinName} to launch your chain.</div>` : ""}`
      : `<div class="notice info">Buying makes an account in this browser. Its key stays here; you can download it from <a href="#/wallet">your account</a>. <button class="btn small primary" id="make">Make an account</button></div>`;
    $("#make")?.addEventListener("click", () => { try { makeAccount(); } catch (e) { $("#you").insertAdjacentHTML("beforeend", `<div class="notice bad">${esc(e.message)}</div>`); return; } loadBalances().then(you); you(); });
  };
  you();
  const list = async () => {
    const deposits = await r.deposits(cfg.market, { limit: MOST_SALES }), partial = !deposits.complete;
    deposits.sort((a, b) => (a.amountDemanded * b.amountDeposited < b.amountDemanded * a.amountDeposited ? -1 : 1));
    if (!current()) return;
    $("#deposits").innerHTML = deposits.length === 0
      ? `<div class="empty">Nobody is selling right now. Check back, or ask a host: hosts are paid in ${coinName} and sell it on.</div>`
      : `<div class="table-scroll"><table><thead><tr><th class="num">${coinName}</th><th class="num">Price</th><th class="num">Each</th><th>Seller</th><th></th></tr></thead><tbody>${deposits.map((d, i) => {
          const each = Number(d.amountDemanded) / Number(d.amountDeposited);
          const afford = balances.parent && balances.parent.balance >= d.amountDemanded + 1n;
          return `<tr><td class="num"><b>${fmt(d.amountDeposited)}</b></td><td class="num">${fmt(d.amountDemanded)} <span class="muted small">${esc(parentCoin)}</span></td><td class="num small">${each.toPrecision(3)}</td>
            <td class="mono">${esc(short(d.demander))}${me && d.demander === me.address ? ` <span class="pill">yours</span>` : ""}</td>
            <td style="text-align:right"><button class="btn small ${need > 0n && d.amountDeposited >= need ? "primary" : ""}" data-buy="${i}" ${(me && !afford) || buying ? "disabled" : ""} title="${me && !afford ? `You need ${fmt(d.amountDemanded + 1n)} ${esc(parentCoin)}` : ""}">Buy</button></td></tr>`;
        }).join("")}</tbody></table></div>`;
    if (partial) $("#deposits").insertAdjacentHTML("beforeend", `<p class="small muted">Only part of the market's sales could be read; there may be others.</p>`);
    for (const b of document.querySelectorAll("[data-buy]")) b.onclick = () => buy(deposits[Number(b.dataset.buy)]).catch((e) => { $("#pending").innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; });
  };
  $("#reload").onclick = () => list().catch(() => {});
  await list();
  if (me) loadBalances().then(() => { if (current()) { you(); list().catch(() => {}); } });
  showPending();

  // Earning with this device's cores (`startEarning`), where a sponsor pays out.
  refreshYou = () => { if (current()) { you(); list().catch(() => {}); } };
  showEarning();
  if ($("#grind")) $("#grind").onclick = () => {
    if (earning) { earning.stop(); return; }
    if (!me) { try { makeAccount(); } catch (e) { $("#grindStatus").textContent = e.message; return; } you(); }
    startEarning();
  };

  $("#sell").onclick = async () => {
    const amount = BigInt(Math.floor(Number($("#sellAmount").value) || 0)), price = BigInt(Math.floor(Number($("#sellPrice").value) || 0));
    const note = $("#sellNote");
    if (!me || amount <= 0n || price <= 0n) { note.textContent = "Enter both amounts."; return; }
    if ((balances.market?.balance ?? 0n) < amount + 1n) { note.textContent = `You have ${fmt(balances.market?.balance ?? 0n)} ${coinName}.`; return; }
    note.textContent = "Locking…";
    try {
      await send(async () => {
        const { nonce } = await r.account(cfg.market, me.address);
        return depositBody({ seller: me.address, nonce, chainPath: marketPath, depositNonce: BigInt(Date.now()), amountDemanded: price, amountDeposited: amount, fee: await fee(cfg.market) });
      });
      note.textContent = "Locked. It shows here once it is in a block.";
      setTimeout(() => list().catch(() => {}), 8000);
    } catch (e) { note.textContent = e.message; }
  };
}

// ---- Earning the parent's coin with this device, through a sponsor ----
//
// The fee sponsor pays an address once the work done for it reaches its
// payout. The page asks for work and hands back shares itself, one request at
// a time, and splits each piece of work across the cores (grind-worker.mjs).
// A sponsor limits how often one browser may ask, and its refusal, sent
// without CORS headers, reads here as a failed fetch: so after any failure one
// gate holds every request, shares included, until it opens again, longer
// each time. A share the sponsor no longer knows (its work was replaced by
// newer work, or expired) only means fetching new work.

/** The one gate on requests to the sponsor, kept across Stop and Start. */
const gate = { line: Promise.resolve(), openAt: 0, delay: 2000 };
let earning = null, earnEnded = "", refreshYou = null;
function showEarning() {
  const button = $("#grind"), status = $("#grindStatus");
  if (!button) return;
  button.textContent = earning ? "Stop" : "Earn with this device";
  status.textContent = earning ? [earning.progress, earning.note].filter(Boolean).join(" ") : earnEnded;
}
function startEarning() {
  const cores = Math.max(1, Math.min(8, (navigator.hardwareConcurrency ?? 2) - 1));
  const workers = Array.from({ length: cores }, () => new Worker(new URL("./grind-worker.mjs", import.meta.url), { type: "module" }));
  const abort = new AbortController();
  const stopped = new Promise((ok) => abort.signal.addEventListener("abort", ok));
  // The account earned for: fixed at Start, so forgetting or replacing the key stops earning, not the code below.
  const address = me.address;
  const e = earning = { progress: `Earning on ${cores} of this device's cores.`, note: "Fetching work…", wake: () => {} };
  earnEnded = "";
  const say = (note) => { if (!abort.signal.aborted) { e.note = note; showEarning(); } };
  e.stop = (why = "") => {
    if (abort.signal.aborted) return;
    abort.abort();
    for (const w of workers) w.terminate();
    clearInterval(timer);
    e.wake();
    earning = null; earnEnded = why;
    showEarning();
  };

  /** One request, after every one before it and once the gate is open: its JSON, or `{ refusal }`; `{ stopped }` after Stop or once `live()` turns false. */
  const call = (path, body, live = () => true) => {
    const run = gate.line.then(async () => {
      for (;;) {
        if (abort.signal.aborted || !live()) throw { stopped: true };
        const wait = gate.openAt - Date.now();
        if (wait > 0) {
          say(`The sponsor is busy; trying again in ${Math.ceil(wait / 1000)} s.`);
          await Promise.race([sleep(wait), stopped]);
          continue;
        }
        let res;
        try {
          res = await fetch(`${cfg.sponsor}/${path}`, body === undefined ? { cache: "no-store", signal: abort.signal } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: abort.signal });
        } catch { if (abort.signal.aborted) throw { stopped: true }; busy(); continue; }
        const text = await res.text().catch(() => "");
        let json;
        try { json = JSON.parse(text); } catch {}
        if (res.status === 429 || res.status >= 500 || json === undefined) { busy(1000 * Number(res.headers.get("Retry-After") ?? 0)); continue; }
        gate.delay = 2000;
        if (e.note.startsWith("The sponsor is busy")) say("");
        if (!res.ok) throw { refusal: json?.error?.message ?? `HTTP ${res.status}` };
        return json;
      }
    });
    gate.line = run.catch(() => {});
    return run;
  };
  const busy = (ms) => {
    gate.openAt = Date.now() + (ms || gate.delay);
    gate.delay = Math.min(gate.delay * 2, 60_000);
  };

  // Progress from the sponsor's own book, and the time left from how fast it grows.
  let since = null;
  const poll = async () => {
    let book;
    try { book = await call(`earnings?chain=${encodeURIComponent(parentPath)}&address=${address}`); } catch { return; }
    const earned = Number(book.earned), payoutAt = Number(book.payoutAt), now = Date.now();
    if (since && earned < since.earned) loadBalances().then(() => refreshYou?.());  // a payout landed
    if (!since || earned < since.earned) since = { at: now, earned };
    const perMs = (earned - since.earned) / Math.max(1, now - since.at);
    const left = perMs > 0 ? (payoutAt - earned) / perMs / 60_000 : undefined;
    e.progress = `Earning on ${cores} cores: ${earned} of ${payoutAt} ${parentCoin} for your next payout`
      + (book.paying ? ", paying it to you now."
        : earned >= payoutAt ? ". The sponsor has no coin to pay with right now; your earnings wait in its book and are paid when it has."
        : left === undefined ? ", working out how long that takes…" : left < 1 ? ", under a minute left." : `, about ${Math.ceil(left)} min left.`);
    showEarning();
  };
  const timer = setInterval(poll, 15_000);
  poll();

  (async () => {
    let soldOut = 0;
    for (let round = 1; !abort.signal.aborted; round++) {
      say("Fetching work…");
      let work;
      try { work = await call("work", { chain: parentPath, payTo: address }); } catch (err) {
        if (err.stopped) return;
        if (err.refusal === "soldOut") {
          if (++soldOut >= 3) { e.stop("Stopped: the sponsor has no payouts left to earn right now (soldOut). Try again later."); return; }
          say(`The sponsor has no payouts left to earn right now (soldOut); asking again in a minute.`);
          await Promise.race([sleep(60_000), stopped]);
        } else {
          say(`The sponsor isn't giving out work right now (${err.refusal}); asking again in 30 s.`);
          await Promise.race([sleep(30_000), stopped]);
        }
        continue;
      }
      soldOut = 0;
      const count = BigInt(work.count), each = count / BigInt(cores), start = BigInt(work.startNonce);
      const expiresAt = Date.now() + Number(work.expiresInMilliseconds ?? 60_000);
      let wake, over = false;
      const finished = new Promise((ok) => { wake = e.wake = ok; });
      let working = cores;
      // A refused share (unknownAssignment, expired, soldOut) ends this work;
      // shares still queued when it ends are dropped, not sent.
      const share = (nonce) => call("shares", { assignment: work.assignment, nonce }, () => !over).catch((err) => { if (err.refusal) wake(); });
      workers.forEach((w, i) => {
        w.onmessage = ({ data }) => {
          if (data.id !== round) return;
          if (data.nonce) share(data.nonce);
          if ((data.done || data.error) && --working === 0) wake();
        };
        w.postMessage({ id: round, prefixHex: work.prefixHex, shareTarget: work.shareTarget, startNonce: String(start + each * BigInt(i)), count: String(i === cores - 1 ? count - each * BigInt(i) : each), expiresAt });
      });
      say("");
      await finished;
      over = true;
      for (const w of workers) w.postMessage("stop");
    }
  })();
}

/** Buys `deposit` (app/purchase.mjs), saved so a reload takes it up again. */
async function buy(deposit) {
  if (!me) makeAccount();
  // One at a time in this browser, other tabs too: a second would replace what is known of the first.
  const other = store.get("buying", null);
  if (other && other.step !== "done") { buying ??= revive(other); showPending(); throw new Error("Finish or dismiss your other coin purchase first."); }
  buying = { deposit, buyer: me.address, step: "pay", started: Date.now() };
  if (!store.set("buying", buying)) { buying = null; throw new Error("This browser does not let this page keep its place in a purchase, so nothing was paid."); }
  showPending();
  await runPurchase();
}
/** Reads of the sale `d` from the market's other nodes, or none to ask where the buyer chose the node. */
async function confirmed(d) {
  if (params.get("node")) return;
  const here = new URL(cfg.node).origin, others = (await declared(cfg.market)).filter(({ url }) => new URL(url).origin !== here);
  await confirmSale(d, others.map(({ url }) => async () => {
    if (marketGenesis && (await new sdk.NodeClient(url, marketPath).chainInfo(AbortSignal.timeout(5_000))).genesisHash !== marketGenesis) throw new Error("another chain");
    return Promise.race([readerAt(url).deposit(cfg.market, d), sleep(20_000).then(() => { throw new Error("no answer"); })]);
  }));
}
async function runPurchase() {
  const p = buying, alive = () => buying === p;
  p.buyer ??= me?.address;
  try {
    // Its steps are signed by the account that began it.
    if (p.buyer !== me?.address) throw new Error(`This purchase belongs to the account ${short(p.buyer ?? "")}. Use its key file, then try again.`);
    await purchase(p, {
      r, market: cfg.market, parent: parentPath, fee, send, confirm: confirmed, alive, sleep,
      resend: (body) => submit(sdk, cfg.node, body, me.privateKey),
      save: (message) => { if (!alive()) return; p.message = message; store.set("buying", p); showPending(); },
    });
    await loadBalances();
    p.message = `Bought ${fmt(p.deposit.amountDeposited)} ${coinName}, less the market's fee.`;
    store.set("buying", p); showPending();
    refreshYou?.();
    if (location.hash.startsWith("#/coin")) route();
  } catch (e) {
    if (e === DISMISSED || !alive()) return;
    p.error = e.message; store.set("buying", p); showPending();
  }
}
function showPending() {
  const el = $("#pending");
  if (!el || !buying) return;
  const order = ["pay", "receipt", "take", "landing", "done"];
  const at = order.indexOf(buying.step);
  const step = (i, label) => `<li class="${i < at || buying.step === "done" ? "done" : i === at ? (buying.error ? "failed" : "now") : ""}"><span class="dot">${i < at || buying.step === "done" ? "✓" : ""}</span><span>${label}</span></li>`;
  const d = buying.deposit;
  el.innerHTML = `<h2>Your purchase</h2><div class="card"><p><b>${fmt(d.amountDeposited)} ${coinName}</b> for ${fmt(d.amountDemanded)} ${esc(parentCoin)}</p>
    <ol class="steps">${step(0, `Pay the seller on ${esc(parentPath)}`)}${step(1, "Your payment is in a block")}${step(2, "Take the coin on the market chain")}${step(3, "Your coin lands")}</ol>
    <p class="small ${buying.error ? "" : "muted"}" style="${buying.error ? "color:var(--bad)" : ""}">${esc(buying.error ?? buying.message ?? "")}</p>
    <div class="row" style="margin-top:10px">${buying.step === "done" ? `<a class="btn primary small" href="#/">Launch an app</a>` : buying.error ? `<button class="btn small" id="retryBuy">Try again</button>` : ""}<button class="btn small" id="clearBuy">Dismiss</button></div></div>`;
  $("#clearBuy")?.addEventListener("click", () => {
    // Paid, or maybe paid: this page is what takes the coin.
    if (buying && buying.step !== "done" && (buying.step !== "pay" || buying.pay) && !confirm("Your payment may be in a block already. If you dismiss this, the page forgets the purchase and will not take your coin. Dismiss it?")) return;
    buying = null; store.set("buying", null); el.innerHTML = ""; route(); });
  $("#retryBuy")?.addEventListener("click", () => { delete buying.error; runPurchase(); });
}


// ---- Hosts ----
/** Hosts, and chains of one host, shown. */
const MOST_HOSTS = 100, MOST_ROWS = 50;
const TERMS_HINT = "What it says it takes: the largest block rate and new state a block.";
async function viewHosts(view, _, current) {
  const m = await loadMarket();
  // Priced for the chain the Launch page is set to (its rules do not change the price).
  const d = draft();
  const s = draftSpec(d, {});
  const priced = s.error ? [] : offersFor({ terms: m.terms, parent: d.parent, spec: s.spec });
  if (!current()) return;
  const every = [...new Set([...priced.map((x) => x.host), ...m.terms.keys(), ...m.leases.filter((l) => l.live).map((l) => l.host)])], hosts = every.slice(0, MOST_HOSTS);
  const row = (l) => `<tr data-lease="${esc(l.key)}"><td><span class="mono">${esc(l.path)}</span><br><span data-state><button class="btn small" data-check="${esc(l.key)}">Check</button></span></td><td class="small">${formatRate(l.hashrate)}</td><td class="small" data-got></td><td class="small" data-last></td><td class="small" data-started></td></tr>`;
  view.innerHTML = `
  <section><h1>Hosts</h1>
    <p class="lead">What each host charges, the hash rate it promises, and what the chains it runs now are getting.</p>
    <p class="small muted">Hosts that take the chain set on <a href="#/">Launch</a> come first, cheapest per market block${s.error ? "" : ` (${fmt(s.spec.maxBlockSize / 1000)} kB blocks every ${s.spec.targetBlockTime / 1000} s, under ${esc(d.parent)})`}.</p></section>
  <section class="stack">${hosts.length === 0 ? `<div class="empty">No host has made an offer yet.</div>` : hosts.map((h) => {
    const t = m.terms.get(h), leases = hostedBy(m, h), fits = priced.some((x) => x.host === h);
    return `<div class="card stack" data-host="${esc(h)}">
      <div class="row"><h3 class="mono">${esc(hostName(h))}</h3>${!t ? `<span class="pill">Not selling now</span>` : t.sells !== "new" ? `<span class="pill">Renewals only</span>` : fits ? `<span class="pill ok">Takes your chain</span>` : `<span class="pill">Not for your chain</span>`}<span data-answers></span></div>
      <p class="mono muted small">${esc(h)}</p>
      <div class="grid">
        ${t ? `<div><p class="muted small">Price</p><p class="stat">${fmt(t.price)}</p><p class="small muted">${coinName} per ${duration(t.period)}</p></div>
        <div><p class="muted small">Promises each chain</p><p class="stat">${formatRate(t.hashrate)}</p><p class="small muted">whoever mines it</p></div>` : ""}
        <div><p class="muted small">Record</p><p class="small" data-record>${leases.length ? "Checking its chains…" : ""}</p></div>
      </div>
      ${leases.length ? `<div class="table-scroll"><table><thead><tr><th>Chain it runs</th><th>Promised</th><th>Got lately</th><th>Last block</th><th>Started</th></tr></thead><tbody>${leases.slice(0, MOST_ROWS).map(row).join("")}</tbody></table></div>${leases.length > MOST_ROWS ? `<p class="small muted">and ${fmt(leases.length - MOST_ROWS)} more</p>` : ""}` : ""}
      <p class="small muted">${t ? `<span title="${TERMS_HINT}">Takes up to ${fmt(t.throughput)} bytes/s of blocks and ${fmt(t.storage)} bytes of new state a block</span>, under ${t.under.map(esc).join(", ")}. ` : ""}Burned for it: <span data-burns>…</span></p>
    </div>`;
  }).join("")}${every.length > hosts.length ? `<p class="small muted">and ${fmt(every.length - hosts.length)} more hosts</p>` : ""}${m.complete ? "" : `<p class="small muted">This market holds more than this page reads, so some hosts and chains are missing here.</p>`}</section>
  <section class="card soft small">
    <details><summary><b>How to read a host's record, and what it can't show</b></summary><div class="stack" style="margin-top:12px">
    <p>A host promises each chain a hash rate when it is paid, and the promise is written on the market. What the chain got is read from its own blocks: up to a day of them, at most ${MAX_BLOCKS}, each checked against its CID. The node that serves them, often the host's own, could still make them up, and a chain's age is what its first block says: a good record is a sign, not proof. It counts every miner's blocks, because what protects your chain is its hash rate, not whose it is.</p>
    <p>Nothing makes a host keep its promise: there are no refunds. If your chain gets less than it was promised, don't renew.</p>
    <p>Blocks come at random, so a chain is called below its promise only when it is further below than bad luck explains. A new chain starts at almost no difficulty, and its first blocks prove little work; until its blocks slow to near their intended pace, and for its first day at most, it is warming up.</p>
    <p>Only chains running now can be checked. A host deletes a chain when its paid time ends, so a host that let past buyers down can look like a new one: take a short record as unknown, not as good. A host can also lease chains from itself to look busy.</p>
    <p>At most ${MAX_CHAINS} of a host's chains are checked unasked, picked at random. Press Check for the others.</p>
    <p>“Burned” is coin sent, by anyone, to an address nobody can spend from, named for the host, on each chain from Nexus down to the market. Each chain's coin is its own, so they are never added up. A burn costs whoever made it; it says nothing about how a host serves.</p>
    </div></details>
  </section>`;
  const show = async (l) => {
    const el = [...view.querySelectorAll("[data-lease]")].find((x) => x.dataset.lease === l.key);
    if (el) $("[data-state]", el).innerHTML = `<span class="muted small">Checking…</span>`;
    const c = await check(m, l);
    if (!el || !current()) return;
    $("[data-got]", el).textContent = c.rate === undefined ? "—" : formatRate(c.rate);
    $("[data-last]", el).textContent = c.last === undefined ? "—" : ago(c.last);
    $("[data-started]", el).textContent = c.started === undefined ? "—" : ago(c.started);
    $("[data-state]", el).innerHTML = statePill(c.state);
  };
  for (const b of view.querySelectorAll("[data-check]")) b.onclick = () => show(m.leases.find((l) => l.key === b.dataset.check));
  answeringNow(m).then((heard) => {
    if (!current()) return;
    for (const h of hosts) if (m.terms.has(h) && !heard.has(h)) $("[data-answers]", view.querySelector(`[data-host="${h}"]`)).innerHTML = `<span class="pill warn" title="${NOT_HEARD_HINT}">${NOT_HEARD}</span>`;
  }).catch(() => {});
  // Each host's burns, chain by chain along the market's path, never summed.
  const chains = pathFromNexus(cfg.market);
  for (const h of hosts) {
    const card = view.querySelector(`[data-host="${h}"]`);
    for (const l of sampleOf(m, h)) show(l);
    recordFor(m, h).then((record) => { if (current()) { const el = $("[data-record]", card); el.textContent = record.text; el.style.color = record.bad ? "var(--bad)" : ""; } });
    Promise.all(chains.map((p) => r.account(p, burnAddress(sdk, h)).then((a) => a.balance, () => undefined))).then((burned) => {
      if (!current()) return;
      const parts = chains.map((p, i) => burned[i] === undefined ? "" : `${fmt(burned[i])} ${p === cfg.market ? "market" : p}`).filter(Boolean);
      $("[data-burns]", card).textContent = parts.join(" · ") || "nothing it can read";
    });
  }
}

// ---- Your chains ----
const leaseRef = (key) => { const [, host, ...path] = key.split("/"); return { host, path: path.join("/") }; };
/** The launches this browser sent, and this account's leases it did not. */
function myLeases(m) {
  const sent = revive(store.get("leases", []));
  const rest = m.leases.filter((l) => me && l.buyer === me.address && !sent.some((x) => x.key === l.key && x.genesis === l.genesis));
  return [...rest.map((l) => ({ key: l.key, genesis: l.genesis, until: l.until, height: m.height })), ...sent.reverse()];
}
const STANDING = {
  paid: `<span class="pill ok">Paid</span>`, ended: `<span class="pill">Ended</span>`, paying: `<span class="pill info">Paying</span>`,
  taken: `<span class="pill bad">Taken</span>`, lost: `<span class="pill warn">Not in a block</span>`,
};
async function viewOrders(view, _, current) {
  const m = await loadMarket(true);
  if (!current()) return;
  const mine = myLeases(m);
  view.innerHTML = `<section><h1>Your apps</h1><p class="lead">Apps you paid hosts to run, from this browser's account.</p></section>
  <section>${mine.length === 0 ? `<div class="empty">None yet. <a href="#/">Launch an app</a>.</div>` : `<div class="table-scroll"><table><thead><tr><th>App</th><th>Host</th><th></th><th>Paid until</th><th>Hash rate</th></tr></thead><tbody>
    ${mine.map((x) => { const { host, path } = leaseRef(x.key), state = standing(m, x), lease = m.leases.find((l) => l.key === x.key); return `<tr><td><a href="#/order/${encodeURIComponent(x.key)}" class="mono">${esc(path)}</a></td><td class="mono">${esc(hostName(host))}</td><td>${STANDING[state]}</td><td class="small">${state === "paid" ? `in ${duration(lease.until - m.height)}` : ""}</td><td ${state === "paid" ? `data-promise="${esc(x.key)}"` : ""}></td></tr>`; }).join("")}
  </tbody></table></div>`}</section>`;
  for (const el of view.querySelectorAll("[data-promise]")) check(m, m.leases.find((l) => l.key === el.dataset.promise)).then((c) => { if (current()) el.innerHTML = statePill(c.state); });
}

// Renewals outlive the view that sent them: what is said of each, by lease, and whether it is still in flight.
const renewing = new Map();
function showRenewal(key) {
  const note = $("#renewNote"), said = renewing.get(key);
  if (!said || note?.dataset.lease !== key) return;
  note.textContent = said.text;
  $("#renew").disabled = said.busy;
}
/** Follows a renewal until it is in a block or can't be, sending the same payment again while it is not: what to say of it. */
async function followRenewal(sent, { address, privateKey }) {
  renewing.set(sent.key, { text: "Sent. Waiting for it to be in a block…", busy: true }); showRenewal(sent.key);
  for (let sentAt = Date.now(); ;) {
    await sleep(8000);
    try {
      // The nonce first: a payment landing between the reads then shows in the market, not as refused.
      const { nonce } = await r.account(cfg.market, address), m = await readMarket([sent.key]);
      const state = renewalStanding(m, sent, nonce);
      if (state === "paid") return `Paid: this lease now ends at market block ${fmt(sent.until)}, or later. Reload to see it.`;
      if (state === "refused") return "Your payment was not taken: the lease or the host's terms changed first, or another payment took its place. Nothing was paid. Reload to try again.";
      if (state === "lost") return "Your payment is still not in a block, so nothing is paid yet. If you pay again, the market takes only one of the two.";
      if (Date.now() - sentAt > 60_000) { await submit(sdk, cfg.node, sent.body, privateKey).catch(() => {}); sentAt = Date.now(); }
    } catch { /* a read that failed is tried again */ }
  }
}

async function viewOrder(view, key, current) {
  const m = await loadMarket(true);
  if (!current()) return;
  const { host, path } = leaseRef(key);
  const mine = myLeases(m), sent = mine.find((x) => x.key === key), state = sent && standing(m, sent);
  const lease = m.leases.find((l) => l.key === key);
  const title = (pill) => `<section class="stack"><p><a href="#/orders">← Your apps</a></p><div class="row"><h1 class="mono" style="font-size:22px">${esc(path)}</h1>${pill}</div>
    <p class="muted small">Leased from <span class="mono">${esc(hostName(host))}</span></p></section>`;
  const say = {
    paying: ["info", "Your payment is on its way into a block. This page updates by itself."],
    lost: ["", `Your payment is not in a block after ${fmt(m.height - (sent?.height ?? 0n))} market blocks, so nothing is paid. It may still land; if you launch again, the market takes only one of the two.`],
    taken: ["bad", `Someone else's payment for ${esc(path)} at this host landed first. The market refused yours, so you paid nothing. <a href="#/">Launch under another name</a>.`],
    ended: ["", `This app's paid time has ended: the host stops running it and deletes it. <a href="#/">Launch it again</a> to start a new chain.`],
  }[state ?? (lease?.live ? "paid" : "ended")];
  if (say) {
    view.innerHTML = `${title(STANDING[state ?? "ended"])}<div class="notice ${say[0]}">${say[1]}</div>`;
    if (state === "paying" || state === "lost") setTimeout(() => current() && route(), 8000);
    return;
  }
  const { genesis } = lease;
  view.innerHTML = `${title(STANDING.paid)}
  <section class="card stack"><div class="row"><h2>Hash rate</h2><span data-state></span></div>
    <div class="grid">
      <div><p class="muted small">Promised</p><p class="stat">${formatRate(lease.hashrate)}</p></div>
      <div><p class="muted small">Got lately</p><p class="stat" data-got>…</p><p class="small muted">from every miner</p></div>
      <div><p class="muted small">Last block</p><p class="stat" data-last>…</p></div>
    </div><p class="small muted" data-why></p></section>
  <section class="card stack"><div class="grid">
    <div><p class="muted small">Paid until</p><p class="stat" style="font-size:20px">market block ${fmt(lease.until)}</p><p class="small muted">ends in ${duration(lease.until - m.height)} (the market is at ${fmt(m.height)})</p></div>
    <div><p class="muted small">Genesis</p><p class="mono small" style="word-break:break-all">${esc(genesis)}</p></div>
  </div></section>
  <section class="card stack" id="use"><h2>Use it</h2><p class="muted">Looking for nodes serving this chain…</p></section>
  <section class="stack" id="keep"></section>`;
  check(m, lease).then((c) => {
    if (!current()) return;
    $("[data-state]", view).innerHTML = statePill(c.state);
    $("[data-got]", view).textContent = c.rate === undefined ? "—" : formatRate(c.rate);
    $("[data-last]", view).textContent = c.last === undefined ? "—" : ago(c.last);
    $("[data-why]", view).textContent = {
      kept: `Read from its last ${c.blocks} blocks.`, short: `Read from its last ${c.blocks} blocks: less than bad luck explains. Nothing refunds it; if it stays so, don't renew with this host.`,
      warming: "A new chain starts at almost no difficulty. Its hash rate shows once its blocks slow to near their intended pace.", few: "Too few blocks yet to say whether the promise is kept.",
      starting: "The host has not started it yet.", unserved: "No node that serves this chain could be found. If it stays so, don't renew with this host.", unread: "Its blocks could not be read now.",
    }[c.state];
  });

  // The hosts paid to run this genesis now, whoever pays.
  const hosting = m.leases.filter((l) => l.path === path && l.genesis === genesis && l.live);

  // Keep it running: renew on the host's terms now. A renewal keeps the hash rate promised, or takes a lower one the host now offers, which only the buyer may.
  const termsNow = m.offers.get(host), t = m.terms.get(host);
  const no = t && noRenewal(lease, t, me?.address), why = !t ? "This host's offer is closed, so it sells no more time." : no ? `${no[0].toUpperCase()}${no.slice(1)}.` : undefined;
  $("#keep").innerHTML = `<h2>Keep it running</h2><p class="muted">When paid time ends, this host stops hosting the chain and deletes it. ${why ?? `Anyone can pay for more time: each period is ${duration(t.period)} for ${fmt(t.price)} ${coinName}.${t.hashrate < lease.hashrate ? ` This host now promises less: renewing lowers it from ${formatRate(lease.hashrate)} to <b>${formatRate(t.hashrate)}</b>.` : ""}`}</p>
    ${why ? "" : `<div class="row"><div style="width:120px"><input id="more" type="number" min="1" value="7" aria-label="Periods"></div><button class="btn primary" id="renew">Pay for more</button><span class="small" id="renewNote" data-lease="${esc(key)}"></span></div>`}`;
  const sayRenewal = (text, busy = true) => { renewing.set(key, { text, busy }); showRenewal(key); };
  showRenewal(key);
  $("#renew")?.addEventListener("click", async () => {
    const periods = BigInt(Math.max(1, Math.floor(Number($("#more").value) || 1))), note = $("#renewNote");
    if (!me) { note.textContent = "Make an account and buy coin first."; return; }
    if (renewing.get(key)?.busy) return;
    sayRenewal("Paying…");
    let sent;
    try {
      // Kept to the lease as first read: a payment of ours that landed changes its end, and is never sent again on top.
      await send(async () => {
        const { nonce } = await r.account(cfg.market, me.address);
        const fresh = await readMarket([key]), now = fresh.leases.find((l) => l.key === key);
        if (now?.text !== lease.text) throw new Error("This lease changed since you opened this page: someone may have paid for more time. Reload to see it.");
        if (fresh.offers.get(host) !== termsNow) throw new Error("The host's terms changed. Reload to pay at them.");
        const w = renewLease({ m: fresh, lease: now, terms: termsNow, payer: me.address, periods });
        const body = recordsBody({ signer: me.address, nonce, chainPath: marketPath, actions: w.actions, payments: w.payments, fee: await fee(cfg.market) });
        sent = { key, was: now.text, text: w.actions[1].newValue, until: w.until, nonce, height: fresh.height, body };
        return body;
      });
    } catch (e) {
      // Refused, or never built. Without a status its answer was lost: it may have been taken, so it is followed.
      if (!sent || e.status !== undefined) { sayRenewal(e.message, false); return; }
    }
    followRenewal(sent, me).then((text) => sayRenewal(text, false));
  });

  // Use it: the nodes serving this genesis, found through the entry's network.
  const nodes = await nodesFor(path, genesis).catch(() => []);
  if (!current()) return;
  if (!nodes.length) {
    $("#use").innerHTML = `<h2>Use it</h2><p class="muted">No node serves this chain yet: the host starts it from the genesis your lease carries. This page checks again by itself.</p>`;
    setTimeout(() => current() && route(), 15000);
    return;
  }
  await rulesReady.catch(() => {});
  const now = await nodesNow(nodes, path);
  const spec = await specAt(nodes[0], genesis).catch(() => readerAt(nodes[0]).spec(path));
  if (!current()) return;
  const policies = spec.wasmPolicies ?? [];
  const rulesKnown = policies.length === 0 || RULES.own.cid !== undefined;
  const ownKeys = policies.some((p) => p.moduleCID === RULES.own.cid);
  const top = now.filter((x) => x.error === undefined).reduce((a, x) => (x.height > a ? x.height : a), 0n);
  // No sponsors: a sponsor is a service of its own, not part of an offer. Writes pay fees from the writing key.
  const use = { sdkURL: SDK_URL, chain: path, genesis, entry: cfg.entry, nodes, ownKeys };
  $("#use").innerHTML = `<h2>Use it</h2>
    <div class="grid"><div><p class="muted small">Served by</p><p class="mono small">${nodes.map(esc).join("<br>")}</p></div>
    <div><p class="muted small">Height</p><p class="stat">${fmt(top)}</p></div>
    <div><p class="muted small">Hosts paid to run it</p><p class="mono small">${hosting.map((x) => esc(hostName(x.host))).join("<br>")}</p></div></div>
    ${!rulesKnown ? `<div class="notice bad">The rule presets did not load, so this page can't tell which keys this chain lets you write. <a href="" onclick="location.reload();return false">Reload</a> to try again.</div>`
    : `<p class="muted">Paste this into any web page. It writes one key and reads it back. ${nodes.length > 1 ? "It reads a block only once two nodes hold it." : "Only one node serves the chain, so reads trust it: it could serve a made-up block."} If a host's address changes, the page asks the network who serves the chain now; anyone may answer, so the code says how to turn that off. Writes pay their fee in this chain's coin from the writing key (your premine is yours); a fee sponsor, a separate service, can pay instead: add its URL as <span class="mono">sponsors</span>.</p>
     <pre class="mono card soft" style="white-space:pre-wrap;margin:0" id="snippet">${esc(snippet(use))}</pre>
     <div class="row"><button class="btn small" id="copy">Copy</button><button class="btn small" id="tryWrite">Test write</button><span class="small" id="tryNote"></span></div>`}`;
  $("#copy")?.addEventListener("click", () => navigator.clipboard?.writeText($("#snippet").textContent).then(() => { $("#tryNote").textContent = "Copied."; }, () => {}));
  $("#tryWrite")?.addEventListener("click", async () => {
    const note = $("#tryNote");
    note.style.color = "";
    note.textContent = "Loading the SDK…";
    try {
      // The vendored copy the snippet's URL serves once tagged: no remote code beside your key.
      const { connect } = await import("../vendor/lattice-browser.js");
      const before = use.nodes.length > 1 ? await nodesNow(use.nodes, use.chain) : [];
      note.textContent = "Writing…";
      try {
        // Your key: it holds the chain's premine, which pays the fee.
        const db = await connect({ chain: use.chain, node: use.nodes, key: me?.privateKey });
        const key = ownKeys ? `hello/${db.address}` : `hello/${Date.now()}`;
        await db.set(key, "Test write from Hearth");
        note.textContent = `Wrote ${key} and read back: ${await db.get(key)}`;
      } catch (e) {
        if (e.code === "disagree" && before.length) throw new Error(disagreeMessage(before));
        throw e;
      }
    } catch (e) {
      note.style.color = "var(--bad)";
      note.textContent = /insufficient/i.test(e.message)
        ? "The test write failed: this browser's key holds no coin on this chain to pay the fee. Launch with a premine, or add a sponsor."
        : `The test write failed: ${e.message}`;
    }
  });
}

// ---- Account ----
async function viewWallet(view) {
  view.innerHTML = `<section><h1>Your account</h1><p class="lead">A key kept in this browser. It holds your ${coinName} and signs your payments. Download it to keep it: anyone with the file can spend from it.</p></section>
  <section class="stack">${me ? `<div class="card stack"><div><p class="muted small">Address</p><p class="mono">${esc(me.address)}</p></div>
    <div class="row"><button class="btn" id="download">Download key file</button><button class="btn" id="forget">Forget it here</button></div></div>` : `<div class="empty">No account in this browser yet.</div>`}
    <div class="card stack"><h3>Use a key file</h3><p class="muted small">A file from <span class="mono">lattice key generate</span>, or one downloaded here.</p><input type="file" id="import" accept=".json"><p class="small" id="importNote"></p></div></section>`;
  $("#download")?.addEventListener("click", () => {
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(new Blob([keyFile()], { type: "application/json" })), download: `hearth-${me.address.slice(-6)}.json` });
    a.click();
  });
  $("#forget")?.addEventListener("click", () => {
    if (!confirm("Forget this key in this browser? Without the downloaded file, its coin is gone.")) return;
    try { localStorage.removeItem(store.name("key")); localStorage.removeItem(store.name("key", "moorage")); } catch {}
    earning?.stop("Stopped: the account it paid was forgotten.");
    me = null; renderChip(); route();
  });
  $("#import").onchange = async (e) => {
    try {
      const j = JSON.parse(await e.target.files[0].text());
      const privateKey = sdk.hexToBytes(j.privateKey);
      const address = sdk.accountFromPrivateKey(privateKey).address;
      if (!isAddress(address)) throw new Error("not a key");
      const kept = savedAccount() ?? me;
      if (kept && kept.address !== address && !confirm(`Replace the account in this browser (${short(kept.address)})? Unless you downloaded its key file, its coin is gone.`)) { e.target.value = ""; return; }
      if (address !== me?.address) earning?.stop("Stopped: this browser uses another account now.");
      useKey(privateKey);
      await loadBalances(); route();
    } catch (err) { $("#importNote").textContent = `This file was not used: ${err.message}`; }
  };
}

// ---- start ----
$("#foot").innerHTML = `Market chain <span class="mono">${esc(cfg.market)}</span> read from <span class="mono">${esc(cfg.node)}</span>, its records checked against their CIDs; that they are the chain's latest is that node's word. <a href="${DOCS}">Docs</a> · <a href="https://github.com/hearthnet/hearth">Source</a>`;
renderChip();
if (me) loadBalances();
buying = (() => { const b = store.get("buying", null); return b ? revive(b) : null; })();
if (buying && buying.step !== "done" && !buying.error) runPurchase();
setInterval(() => { if (me && document.visibilityState === "visible") loadBalances().then(() => refreshYou?.()); }, 20000);
route();
