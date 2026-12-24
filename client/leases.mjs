// The lease market (policy-v4/src/lib.rs): who is owed what is the chain's
// state, read as it is.
//
//   offer/<host>                  the host's terms (`OFFER_LINES`, then its parents)
//   lease/<host>/<path>           `<genesis CID> <until> <buyer> <hashrate>`: owed below market block `until`,
//                                 the chain promised `hashrate` hashes a second, whoever mines it
//   genesis/<host>/<genesis CID>  the order value (records.mjs, `formatOrderValue`), until the host takes it
import { bytesBefore, decimal, isAddress, isPath, overLimits, parentOf, parseGenesis, parseOrderValue } from "./records.mjs";
import { creditedHashrate, workOf } from "./mining.mjs";
import { list, get, volumeLoader } from "./state.mjs";

/** The CID of chain/policy-v4.wasm: the policy whose records these are. */
export const LEASE_POLICY = "bafyreiabvlalza6pqtuuue6agziponlxonhvq372uhklz3pn3lip6iycqy";

/** Why this version must not work on the market `path` whose spec is `spec` (its policy not exactly LEASE_POLICY), or undefined. */
export function leaseMismatch(spec, path) {
  const cids = Array.isArray(spec?.wasmPolicies) ? spec.wasmPolicies.map((p) => p?.moduleCID) : [];
  if (cids.length === 1 && cids[0] === LEASE_POLICY) return undefined;
  return `${path} does not run the v4 market policy (${LEASE_POLICY}; it runs ${cids.join(", ") || "none"}): this version of Hearth sells leases, which only a v4 market records, so it does nothing on it. `
    + "Give --market (or ?market= and ?genesis=) a v4 market, or use the Hearth release made for this one.";
}

export const offerKey = (host) => `offer/${host}`;
export const leaseKey = (host, path) => `lease/${host}/${path}`;
export const genesisKey = (host, cid) => `genesis/${host}/${cid}`;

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

export const formatLease = ({ genesis, until, buyer, hashrate }) => `${genesis} ${until} ${buyer} ${hashrate}`;
export function parseLease(text) {
  const [genesis, until, buyer, hashrate, ...more] = text?.split(" ") ?? [];
  return !more.length && isAddress(genesis) && isAddress(buyer) && decimal(until) !== undefined && decimal(hashrate) !== undefined ? { genesis, until: decimal(until), buyer, hashrate: decimal(hashrate) } : undefined;
}

/**
 * The market at its tip, over a `reader` (market.mjs): `{ height, hash,
 * offers, leases, genesis }`. `offers` maps each host to its terms' text,
 * `leases` lists `{ key, text, host, path, genesis, until, buyer, hashrate, live }`
 * (`live`: owed in the next block), `genesis(host, cid)` reads what a
 * buyer left for its host, and `left(host)` lists the CIDs of all of it.
 */
export async function leaseMarket(sdk, reader, market) {
  const t = await reader.tip(market), root = t.state.generalStateCID;
  const load = volumeLoader(reader.volumes, sdk.decodeDagCbor);
  const offers = new Map(), leases = [];
  for await (const [key, text] of list(load, root, "offer/")) offers.set(key.slice(6), text);
  for await (const [key, text] of list(load, root, "lease/")) {
    const [, host, ...path] = key.split("/");
    const lease = parseLease(text);
    if (lease) leases.push({ key, text, host, path: path.join("/"), ...lease, live: lease.until > t.height + 1n });
  }
  const left = async (host) => { const cids = []; for await (const [key] of list(load, root, genesisKey(host, ""))) cids.push(key.split("/")[2]); return cids; };
  return { height: t.height, hash: t.hash, offers, leases, left, genesis: (host, cid) => get(load, root, genesisKey(host, cid)) };
}

/** Why `value` (an order value) is no genesis `terms` takes at `path`, or undefined: a buyer asks before paying, a host before hosting. */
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
export function startLease(sdk, { m, host, terms, path, value, buyer, periods = 1n }) {
  const t = parseTerms(terms);
  if (!t) throw new Error("the host's terms do not parse");
  if (t.sells !== "new") throw new Error("this host takes no new chains now, only renewals");
  if (!t.under.includes(parentOf(path))) throw new Error(`this host does not sell under ${parentOf(path)}`);
  const why = genesisProblem(sdk, { value, path, terms: t });
  if (why) throw new Error(`this host would not run this genesis: ${why}`);
  const old = m.leases.find((l) => l.host === host && l.path === path);
  if (old?.live) throw new Error(`${path} is leased at this host until market block ${old.until}`);
  const genesis = parseOrderValue(value).genesis, until = m.height + 1n + periods * t.period, amount = periods * t.price;
  return {
    until,
    actions: [assertTerms(host, terms), { key: leaseKey(host, path), ...(old ? { oldValue: old.text } : {}), newValue: formatLease({ genesis, until, buyer, hashrate: t.hashrate }) },
      { key: genesisKey(host, genesis), newValue: value }],
    payments: [{ to: host, amount }],
  };
}

/**
 * The writes and payment for `periods` more of `lease` (as `leaseMarket`
 * lists it), from its end or the next block, at the hash rate the host
 * promises now. A lower one than the lease's is the buyer's alone to take
 * (`payer`).
 */
export function renewLease({ m, lease, terms, payer, periods = 1n }) {
  const t = parseTerms(terms);
  if (!t) throw new Error("the host's terms do not parse");
  if (t.hashrate < lease.hashrate && payer !== lease.buyer) throw new Error(`the host now promises ${t.hashrate} hashes a second, less than this lease's ${lease.hashrate}: only its buyer may renew at that`);
  const from = lease.until > m.height + 1n ? lease.until : m.height + 1n, until = from + periods * t.period;
  return { until, actions: [assertTerms(lease.host, terms), { key: lease.key, oldValue: lease.text, newValue: formatLease({ ...lease, until, hashrate: t.hashrate }) }], payments: [{ to: lease.host, amount: periods * t.price }] };
}

/** The write that removes an ended lease. */
export const removeLease = (lease) => ({ key: lease.key, oldValue: lease.text });

/** Fewer blocks than this say too little to call a promise kept. */
export const ENOUGH_BLOCKS = 30;

/**
 * What the chain at `path` run from `genesis` got, whoever mined it, over its
 * blocks since `since` (ms; the last day), at most `max` of them: `{ rate,
 * blocks, last, started, warming }`. `rate` is hashes a second up to now, not
 * to the newest block, so a chain nobody mines any more falls behind;
 * `blocks` is how many it counts, `last` the newest one's timestamp,
 * `started` the genesis's (undefined when the node no longer holds it).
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
  const last = read.length ? Math.max(...read.map((b) => b.timestamp)) : undefined, young = started > since;
  // From `since` when the read reaches back that far; else from the oldest block, whose own work came before it.
  const whole = !young && read.complete === true, blocks = Math.max(0, whole ? read.length : read.length - 1);
  const warming = young && (blocks < ENOUGH_BLOCKS || 4 * (last - read.at(-1).timestamp) < blocks * Number((await reader.spec(path)).targetBlockTime));
  return { rate: whole || blocks ? creditedHashrate(read, { from: whole ? since : undefined, to: now }).totalRate : undefined, blocks, last, started, warming };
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
