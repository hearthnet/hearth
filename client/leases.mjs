// The lease market (policy-v4/src/lib.rs): who is owed what is the chain's
// state, read as it is.
//
//   offer/<host>           the host's terms (`OFFER_LINES`, then its parents)
//   lease/<host>/<path>    `<genesis CID> <until> <buyer> <hashrate> <throughput> <storage>`: owed below
//                          market block `until`, the chain promised `hashrate` hashes a second, whoever
//                          mines it; the last two are what it needs, in the offer's units (`needsOf`)
//   genesis/<host>/<path>  the order value (records.mjs, `formatOrderValue`), until the host takes it
import { bytesBefore, decimal, isAddress, isPath, overLimits, parentOf, parseGenesis, parseOrderValue } from "./records.mjs";
import { creditedHashrate, formatRate, workOf } from "./mining.mjs";
import { list, get, volumeLoader } from "./state.mjs";

/** The CID of chain/policy-v4.wasm: the policy whose records these are. */
export const LEASE_POLICY = "bafyreifpijyxfagywtvf5qg57jjbjfyaf4ajab2orf7smiqpc4yjukbfky";

/** Why this version must not work on the market `path` whose spec is `spec` (its policy not exactly LEASE_POLICY), or undefined. */
export function leaseMismatch(spec, path) {
  const cids = Array.isArray(spec?.wasmPolicies) ? spec.wasmPolicies.map((p) => p?.moduleCID) : [];
  if (cids.length === 1 && cids[0] === LEASE_POLICY) return undefined;
  return `${path} does not run the v4 market policy (${LEASE_POLICY}; it runs ${cids.join(", ") || "none"}): this version of Hearth sells leases, which only a v4 market records, so it does nothing on it. `
    + "Give --market (or ?market= and ?genesis=) a v4 market, or use the Hearth release made for this one.";
}

export const offerKey = (host) => `offer/${host}`;
export const leaseKey = (host, path) => `lease/${host}/${path}`;
export const genesisKey = (host, path) => `genesis/${host}/${path}`;

/** The longest genesis the policy takes, as an order value. */
const GENESIS_BYTES = 480_000;

const NUMBERS = ["price", "period", "throughput", "storage", "hashrate"];

/** A host's terms as stored: `sells` is `new` (new chains and renewals) or `renewals`. */
export const formatTerms = (t) => [...NUMBERS.map((n) => `${n} ${t[n]}`), `sells ${t.sells}`, ...[...new Set(t.under)].sort((a, b) => (bytesBefore(a, b) ? -1 : 1)).map((p) => `under ${p}`)].join("\n");

/** Terms, or undefined when the text is not exactly its lines. */
export function parseTerms(text) {
  const lines = text?.split("\n") ?? [], t = { under: [] };
  for (const name of [...NUMBERS, "sells"]) {
    const line = lines.shift();
    if (!line?.startsWith(`${name} `)) return undefined;
    const value = line.slice(name.length + 1);
    t[name] = NUMBERS.includes(name) ? decimal(value) : value;
    if (t[name] === undefined) return undefined;
  }
  for (const line of lines) t.under.push(line.startsWith("under ") ? line.slice(6) : "");
  return t.price > 0n && t.period > 0n && ["new", "renewals"].includes(t.sells) && t.under.length && t.under.every(isPath) && formatTerms(t) === text ? t : undefined;
}

/** What a chain with `spec` needs of a host, in an offer's units: bytes a second of blocks, rounded up, and bytes of state growth a block. */
export const needsOf = (spec) => ({ throughput: (BigInt(spec.maxBlockSize) * 1000n + BigInt(spec.targetBlockTime) - 1n) / BigInt(spec.targetBlockTime), storage: BigInt(spec.maxStateGrowth) });

export const formatLease = ({ genesis, until, buyer, hashrate, throughput, storage }) => `${genesis} ${until} ${buyer} ${hashrate} ${throughput} ${storage}`;
export function parseLease(text) {
  const [genesis, until, buyer, ...sizes] = text?.split(" ") ?? [], [hashrate, throughput, storage] = sizes.map(decimal);
  return isAddress(genesis) && isAddress(buyer) && decimal(until) !== undefined && sizes.length === 3 && storage !== undefined && throughput !== undefined && hashrate !== undefined
    ? { genesis, until: decimal(until), buyer, hashrate, throughput, storage } : undefined;
}

/**
 * The market at its tip, over a `reader` (market.mjs): `{ height, hash,
 * offers, leases, genesis }`. `offers` maps each host to its terms' text,
 * `leases` lists `{ key, text, host, path, genesis, until, buyer, hashrate, throughput,
 * storage, live }` (`live`: owed in the next block), `genesis(host, path)`
 * reads what a buyer left for its host, and `left(host)` lists the paths of
 * all of it.
 *
 * Anyone can fill a market with leases of their own, so nobody reads it all
 * unbounded: with `host`, only that host's offer and leases; else at most
 * `max` of each kind, and the leases at `keys` whatever else there is.
 * `complete` is false when some were left out.
 */
export async function leaseMarket(sdk, reader, market, { host, max = Infinity, keys = [] } = {}) {
  const t = await reader.tip(market), root = t.state.generalStateCID;
  const load = volumeLoader(reader.volumes, sdk.decodeDagCbor);
  const offers = new Map(), leases = [];
  let complete = true;
  const add = (key, text) => {
    const [, host, ...path] = key.split("/"), lease = parseLease(text);
    if (lease) leases.push({ key, text, host, path: path.join("/"), ...lease, live: lease.until > t.height + 1n });
  };
  if (host !== undefined) {
    const offer = await get(load, root, offerKey(host));
    if (offer !== undefined) offers.set(host, offer);
    for await (const [key, text] of list(load, root, leaseKey(host, ""))) add(key, text);
  } else {
    for await (const [key, text] of list(load, root, "offer/")) { if (offers.size >= max) { complete = false; break; } offers.set(key.slice(6), text); }
    let read = 0;
    for await (const [key, text] of list(load, root, "lease/")) { if (read++ >= max) { complete = false; break; } add(key, text); }
    if (!complete) for (const key of new Set(keys)) {
      if (leases.some((l) => l.key === key)) continue;
      const text = await get(load, root, key);
      if (text !== undefined) add(key, text);
    }
  }
  const left = async (host) => { const paths = []; for await (const [key] of list(load, root, genesisKey(host, ""))) paths.push(key.split("/").slice(2).join("/")); return paths; };
  return { height: t.height, hash: t.hash, offers, leases, complete, left, genesis: (host, path) => get(load, root, genesisKey(host, path)) };
}

/** Why `value` (an order value) is no genesis for `path` within `terms` (an offer's, or a lease's needs), or undefined: a buyer asks before paying, a host before hosting. */
export function genesisProblem(sdk, { value, path, terms, cid }) {
  const parsed = parseOrderValue(value);
  const genesis = parsed.error ? parsed : parseGenesis(sdk, parsed, path);
  if (genesis.error) return genesis.error;
  if (cid !== undefined && genesis.cid !== cid) return "it is not the genesis the lease names";
  return overLimits(terms, genesis.spec);
}

const assertTerms = (host, terms) => ({ key: offerKey(host), oldValue: terms, newValue: terms });

/**
 * The writes and payment that start a lease of `periods` at `host`, whose
 * terms are `terms` now. `m` is the market as read: the time counts from its
 * next block. Throws, before anything is signed, when the genesis would not
 * be hosted or the path is taken.
 */
export async function startLease(sdk, { m, host, terms, path, value, buyer, periods = 1n }) {
  const t = parseTerms(terms);
  if (!t) throw new Error("the host's terms do not parse");
  if (t.sells !== "new") throw new Error("this host takes no new chains now, only renewals");
  if (!t.under.includes(parentOf(path))) throw new Error(`this host does not sell under ${parentOf(path)}`);
  if (value.length > GENESIS_BYTES) throw new Error(`this genesis is ${value.length} bytes with its policy modules; the market takes at most 480,000 bytes`);
  const why = genesisProblem(sdk, { value, path, terms: t });
  if (why) throw new Error(`this host would not run this genesis: ${why}`);
  const old = m.leases.find((l) => l.host === host && l.path === path);
  if (old?.live) throw new Error(`${path} is leased at this host until market block ${old.until}`);
  // An ended lease of the same genesis and buyer can only be renewed, and its host may be deleting that chain now.
  const parsed = parseOrderValue(value), { genesis } = parsed;
  if (old?.genesis === genesis && old.buyer === buyer) throw new Error(`your lease of this chain has ended: once this host clears it, start it again, or renew it now`);
  const left = await m.genesis(host, path), until = m.height + 1n + periods * t.period, amount = periods * t.price;
  return {
    until,
    actions: [assertTerms(host, terms), { key: leaseKey(host, path), ...(old ? { oldValue: old.text } : {}), newValue: formatLease({ genesis, until, buyer, hashrate: t.hashrate, ...needsOf(parseGenesis(sdk, parsed, path).spec) }) },
      { key: genesisKey(host, path), ...(left === undefined ? {} : { oldValue: left }), newValue: value }],
    payments: [{ to: host, amount }],
  };
}

/**
 * The writes and payment for `periods` more of `lease` (as `leaseMarket`
 * lists it), from its end or the next block, at the hash rate it has. A host
 * that now promises less renews at that, for the buyer alone (`payer`).
 */
export function renewLease({ m, lease, terms, payer, periods = 1n }) {
  const t = parseTerms(terms);
  if (!t) throw new Error("the host's terms do not parse");
  const why = noRenewal(lease, t, payer);
  if (why) throw new Error(why);
  const from = lease.until > m.height + 1n ? lease.until : m.height + 1n, until = from + periods * t.period, hashrate = t.hashrate < lease.hashrate ? t.hashrate : lease.hashrate;
  return { until, actions: [assertTerms(lease.host, terms), { key: lease.key, oldValue: lease.text, newValue: formatLease({ ...lease, until, hashrate }) }], payments: [{ to: lease.host, amount: periods * t.price }] };
}

/** Why `payer` cannot renew `lease` at the terms `t`, or undefined. */
export function noRenewal(lease, t, payer) {
  if (!t.under.includes(parentOf(lease.path))) return "this host no longer sells under this chain's parent";
  if (t.throughput < lease.throughput || t.storage < lease.storage) return "this host no longer takes chains as large as this one";
  if (t.hashrate < lease.hashrate && payer !== lease.buyer) return `this host now promises ${formatRate(t.hashrate)}, less than this lease's ${formatRate(lease.hashrate)}: only its buyer may renew at that`;
  return undefined;
}

/** The write that removes an ended lease. */
export const removeLease = (lease) => ({ key: lease.key, oldValue: lease.text });

/** Fewer blocks than this say too little to call a promise kept. */
export const ENOUGH_BLOCKS = 30;

/**
 * What the chain at `path` run from `genesis` got, whoever mined it, over its
 * blocks since `since` (ms; the last day), at most `max` of them: `{ rate,
 * blocks, last, started, warming, proven }`. `rate` is hashes a second up to now, not
 * to the newest block, so a chain nobody mines any more falls behind;
 * `blocks` is how many it counts, `last` the newest one's timestamp,
 * `proven` whether every block counted proved its work, so the rate is no
 * node's word; `started` its first block's when they were read back to it, else the
 * genesis's (undefined when the node no longer holds it).
 *
 * A new chain's difficulty starts at next to nothing and climbs under 1% a
 * block, so its first few thousand blocks come as fast as they can be sent,
 * proving little work. One started since `since` is `warming` while its
 * blocks still come over four times as fast as its spec says, or are fewer
 * than ENOUGH_BLOCKS. An older one has no such excuse. `reader` is of a node
 * that serves the chain.
 */
export async function deliveredHashrate(reader, path, { genesis, since = Date.now() - 86_400_000, now = Date.now(), max = 500 }) {
  const [read, started] = await Promise.all([reader.recentBlocks(path, { since, max }), reader.timestamp(genesis).catch(() => undefined)]);
  // A genesis says when it was made, and may lie; reading back to block 1 shows when the chain really began.
  const oldest = read.at(-1), began = oldest?.height === 1n ? Math.max(oldest.timestamp, started ?? 0) : started;
  const last = read.length ? Math.max(...read.map((b) => b.timestamp)) : undefined, young = began > since;
  // From `since` when the read reaches back that far; else from the oldest block, whose own work came before it.
  const whole = !young && read.complete === true, blocks = Math.max(0, whole ? read.length : read.length - 1);
  const warming = young && (blocks < ENOUGH_BLOCKS || 4 * (last - read.at(-1).timestamp) < blocks * Number((await reader.spec(path)).targetBlockTime));
  return { rate: whole || blocks ? creditedHashrate(read, { from: whole ? since : undefined, to: now }).totalRate : undefined, blocks, last, started: began, warming, proven: blocks > 0 && read.proven === true };
}

/**
 * What `got` (`deliveredHashrate`) says of a promise of `promised` hashes a
 * second: `warming`, `short`, `few` (too few blocks to tell) or `kept`.
 * Blocks come at random, a count of `n` off by about the square root of `n`:
 * `short` is less than bad luck explains, about one time in forty at most.
 */
export function promiseState({ rate, blocks, warming }, promised) {
  if (warming) return "warming";
  if (rate === undefined) return "few";
  const most = blocks ? Number(rate) * (1 + 2 / Math.sqrt(blocks) + 2 / blocks) : 0;
  return most < Number(promised) ? "short" : blocks < ENOUGH_BLOCKS ? "few" : "kept";
}
