// The lease market (policy-v4/src/lib.rs): who is owed what is the chain's
// state, read as it is.
//
//   offer/<host>                  the host's terms (`OFFER_LINES`, then its parents)
//   lease/<host>/<path>           `<genesis CID> <until> <buyer>`: owed below market block `until`
//   genesis/<host>/<genesis CID>  the order value (records.mjs, `formatOrderValue`), until the host takes it
import { bytesBefore, decimal, isAddress, isPath, overLimits, parentOf, parseGenesis, parseOrderValue } from "./records.mjs";
import { list, get, volumeLoader } from "./state.mjs";

/** The CID of chain/policy-v4.wasm: the policy whose records these are. */
export const LEASE_POLICY = "bafyreifhidiglxxwc5ve5c7fma4b7dx5245kba3uuz2yi7v64xkpvrwvye";

/** Why this version must not work on the market `path` whose spec is `spec` (its policy not exactly LEASE_POLICY), or undefined. */
export function leaseMismatch(spec, path) {
  const cids = Array.isArray(spec?.wasmPolicies) ? spec.wasmPolicies.map((p) => p?.moduleCID) : [];
  if (cids.length === 1 && cids[0] === LEASE_POLICY) return undefined;
  return `${path} does not run the v4 market policy (${LEASE_POLICY}; it runs ${cids.join(", ") || "none"}): this version of Hearth sells leases, which only a v4 market records, so it does nothing on it. `
    + "Give --market a v4 market, or use the Hearth release made for this one.";
}

export const offerKey = (host) => `offer/${host}`;
export const leaseKey = (host, path) => `lease/${host}/${path}`;
export const genesisKey = (host, cid) => `genesis/${host}/${cid}`;

const NUMBERS = ["price", "period", "throughput", "storage"];

/** A host's terms as stored: `sells` is `new` (new chains and renewals) or `renewals`. */
export const formatTerms = (t) => [...NUMBERS.map((n) => `${n} ${t[n]}`), `blocks ${t.blocks}`, `sells ${t.sells}`, ...[...new Set(t.under)].sort((a, b) => (bytesBefore(a, b) ? -1 : 1)).map((p) => `under ${p}`)].join("\n");

/** Terms, or undefined when the text is not exactly its lines. */
export function parseTerms(text) {
  const lines = text?.split("\n") ?? [], t = { under: [] };
  for (const name of [...NUMBERS, "blocks", "sells"]) {
    const line = lines.shift();
    if (!line?.startsWith(`${name} `)) return undefined;
    const value = line.slice(name.length + 1);
    t[name] = NUMBERS.includes(name) ? decimal(value) : value;
    if (t[name] === undefined) return undefined;
  }
  for (const line of lines) t.under.push(line.startsWith("under ") ? line.slice(6) : "");
  return t.price > 0n && t.period > 0n && isAddress(t.blocks) && ["new", "renewals"].includes(t.sells) && t.under.length && t.under.every(isPath) && formatTerms(t) === text ? t : undefined;
}

export const formatLease = ({ genesis, until, buyer }) => `${genesis} ${until} ${buyer}`;
export function parseLease(text) {
  const [genesis, until, buyer, ...more] = text?.split(" ") ?? [];
  return !more.length && isAddress(genesis) && isAddress(buyer) && decimal(until) !== undefined ? { genesis, until: decimal(until), buyer } : undefined;
}

/**
 * The market at its tip, over a `reader` (market.mjs): `{ height, hash,
 * offers, leases, genesis }`. `offers` maps each host to its terms' text,
 * `leases` lists `{ key, text, host, path, genesis, until, buyer, live }`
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
    actions: [assertTerms(host, terms), { key: leaseKey(host, path), ...(old ? { oldValue: old.text } : {}), newValue: formatLease({ genesis, until, buyer }) },
      { key: genesisKey(host, genesis), newValue: value }],
    payments: [{ to: host, amount }],
  };
}

/** The writes and payment for `periods` more of `lease` (as `leaseMarket` lists it), from its end or the next block. */
export function renewLease({ m, lease, terms, periods = 1n }) {
  const t = parseTerms(terms);
  if (!t) throw new Error("the host's terms do not parse");
  const from = lease.until > m.height + 1n ? lease.until : m.height + 1n, until = from + periods * t.period;
  return { until, actions: [assertTerms(lease.host, terms), { key: lease.key, oldValue: lease.text, newValue: formatLease({ ...lease, until }) }], payments: [{ to: lease.host, amount: periods * t.price }] };
}

/** The write that removes an ended lease. */
export const removeLease = (lease) => ({ key: lease.key, oldValue: lease.text });
