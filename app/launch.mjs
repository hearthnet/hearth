// The one transaction that launches a chain at several hosts: a lease at
// each chosen host, all naming the same path and carrying the same genesis.
import { recordsBody } from "../client/tx.mjs";
import { leaseKey, leaseMarket, startLease } from "../client/leases.mjs";
import { overLimits } from "../client/records.mjs";

/**
 * The hosts (`terms`, host → parsed terms) that take a new chain with `spec`
 * under `parent`: `[{ host, offer, price, perBlock }]`, cheapest per market
 * block first.
 */
export function offersFor({ terms, parent, spec }) {
  return [...terms].filter(([, offer]) => offer.sells === "new" && offer.under.includes(parent) && !overLimits(offer, spec))
    .map(([host, offer]) => ({ host, offer, price: offer.price, perBlock: Number(offer.price) / Number(offer.period) }))
    .sort((a, b) => a.perBlock - b.perBlock || (a.host < b.host ? -1 : 1));
}

/** How many times one host's hash rate may be the other's for the two to be picked together. */
const ALIKE = 4n;

/**
 * The hosts picked for a buyer, of `offers` (cheapest first): the cheapest
 * two that promise hash rates alike, else the cheapest two. A chain's
 * difficulty follows the hash rate it gets, so if a far faster host stops,
 * the one left takes hours over the next block: a thousand times faster, and
 * a block due in 30 seconds takes some eight hours.
 */
export function pick(offers) {
  let best;
  for (const [i, a] of offers.entries()) for (const b of offers.slice(i + 1)) {
    const [low, high] = a.offer.hashrate < b.offer.hashrate ? [a.offer.hashrate, b.offer.hashrate] : [b.offer.hashrate, a.offer.hashrate];
    if (high <= low * ALIKE && (!best || a.perBlock + b.perBlock < best[0].perBlock + best[1].perBlock)) best = [a, b];
  }
  return best ?? offers.slice(0, 2);
}

/**
 * Throws when a lease of `path` can't start on the terms the buyer was shown
 * (`chosen`, `[{ host, terms }]`) in the market `m`: a host's terms changed
 * or are gone, or the path is leased already, at any host. The buyer's own
 * lease there is a payment that landed: launching again would pay twice.
 */
export function launchCheck({ m, chosen, payer, path, name = (host) => host }) {
  const held = m.leases.find((l) => l.path === path && l.live);
  if (held) throw new Error(held.buyer === payer ? `You already paid for ${path} at ${name(held.host)}: see Your apps.` : `Someone else leases ${path}; pick another name.`);
  for (const { host, terms } of chosen) {
    const now = m.offers.get(host);
    if (now === undefined || now !== terms) throw new Error(`${name(host)} ${now === undefined ? "has closed its offer" : "changed its terms"} since you chose it. Check your hosts and launch again.`);
  }
}

/** The body leasing `path` for `periods` periods at each chosen host, carrying `value`: `{ keys, until, body }`, `until` the earliest end. */
export async function launchBody(sdk, { m, chosen, payer, nonce, path, value, periods, chainPath, fee }) {
  if (new Set(chosen.map((c) => c.host)).size !== chosen.length) throw new Error("each host once");
  const starts = await Promise.all([...chosen].sort((a, b) => (a.host < b.host ? -1 : 1)).map(async ({ host, terms }) => ({ key: leaseKey(host, path), ...await startLease(sdk, { m, host, terms, path, value, buyer: payer, periods }) })));
  return {
    keys: starts.map((s) => s.key),
    until: starts.reduce((lo, s) => (s.until < lo ? s.until : lo), starts[0].until),
    body: recordsBody({ signer: payer, nonce, chainPath, actions: starts.flatMap((s) => s.actions), payments: starts.flatMap((s) => s.payments), fee }),
  };
}

/**
 * One attempt at the launch transaction, read fresh from `reader`: the
 * nonce first, then the market. A payment that lands between the two reads
 * then shows as a lease (refused by `launchCheck`) while the nonce is the
 * one it used, so a second payment is never signed with a fresh nonce.
 */
export async function launchAttempt(sdk, { reader, market, chosen, payer, path, value, periods, fee, name, read = leaseMarket }) {
  const { nonce } = await reader.account(market, payer);
  const m = await read(sdk, reader, market, { max: MOST_READ, keys: chosen.map(({ host }) => leaseKey(host, path)) });
  launchCheck({ m, chosen, payer, path, name });
  return { ...await launchBody(sdk, { m, chosen, payer, nonce, path, value, periods, chainPath: market.split("/"), fee: await fee() }), height: m.height };
}

/** The most offers, and leases, a page reads of a market: anyone can add more. */
export const MOST_READ = 5000;

/** Market blocks a payment may take to land before this page says it has not. */
export const LANDING = 20n;

/**
 * What became of a launch this browser sent (`{ key, genesis, until, height
 * }`, the last two market blocks: its end, and the tip it was signed at), in
 * the market `m`: `paid`, `ended`, `paying`, `taken` (another lease holds the
 * path: it landed first, and this one paid nothing) or `lost` (not in a
 * block after LANDING of them: nothing is paid while it is not).
 */
export function standing(m, { key, genesis, until, height }) {
  const lease = m.leases.find((l) => l.key === key);
  if (lease?.genesis === genesis) return lease.live ? "paid" : "ended";
  if (m.height >= until) return "ended";
  if (lease?.live) return "taken";
  return m.height > height + LANDING ? "lost" : "paying";
}

/**
 * What became of a renewal this page sent (`{ key, was, text, until, nonce,
 * height }`: the lease before and after it), in the market `m`, `nonce` its
 * buyer's next one there now: `paid`, `refused` (it can't land any more),
 * `lost` (not in a block after LANDING of them) or `paying`.
 */
export function renewalStanding(m, sent, nonce) {
  const lease = m.leases.find((l) => l.key === sent.key);
  if (lease?.text === sent.text) return "paid";
  // Renewed on top since, by anyone: its end is past ours only if ours counted, when our turn is used too.
  if (nonce > sent.nonce) return lease && lease.text !== sent.was && lease.until >= sent.until ? "paid" : "refused";
  if (lease?.text !== sent.was) return "refused";
  return m.height > sent.height + LANDING ? "lost" : "paying";
}
