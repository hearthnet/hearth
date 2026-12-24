// `hearth stop`: deletes the seller's offer, so no lease starts or renews on
// it again (each asserts the offer it pays). Leases already in a block run
// to their end. A running seller then serves what is paid
// itself (closing mode, host/sell-hosting.mjs); with no seller, or `--now`,
// this rewrites the seller's fragment to the paid chains, or deletes it.
import { leaseMarket, leaseMismatch, offerKey } from "../client/leases.mjs";
import { reader } from "../client/market.mjs";
import { recordsBody, submit } from "../client/tx.mjs";
import { sellerChains } from "./hearth.mjs";
import { SETTLED } from "./leases.mjs";
import { paidChains } from "./status.mjs";

/**
 * Deletes the key's offer, waits (up to `patience` market blocks'
 * time) until the deletion is in a block, and, unless `sellerRuns` (and not
 * `now`), rewrites the seller's fragment. `rpc(path, body, method,
 * headers)` is the node's operator API. Returns what it did, for the caller
 * to say: `paid` maps each chain with paid time left to the market block it
 * ends at. `pending()` is the seller's last offer while it may still land
 * (hearth.mjs, `offerSent`).
 */
export async function stop({ sdk, node, fetchImpl, rpc, privateKey, market, fee, now = false, sellerRuns = false, pending, log = console.log, every = 5000, patience = 10 }) {
  const self = sdk.accountFromPrivateKey(privateKey).address;
  const r = reader(sdk, node, { fetchImpl });
  const blockTime = Number((await r.api("/api/chain/spec", market)).targetBlockTime);
  // Its leases decide what stays hosted: never on a market this version cannot read.
  const wrong = leaseMismatch(await r.spec(market), market);
  if (wrong) throw new Error(wrong);
  const read = () => leaseMarket(sdk, r, market, { host: self });
  let m = await read();
  // An offer the seller sent just before may be in no block yet: it would land, and stay, after this.
  for (const deadline = Date.now() + patience * blockTime; pending?.() && !m.offers.has(self) && Date.now() < deadline;) {
    if ((await r.account(market, self)).nonce > pending().nonce) { m = await read(); break; }
    await new Promise((ok) => setTimeout(ok, every));
    m = await read();
  }
  const closed = m.offers.has(self);
  let tx, landed = !closed, extra = 0n, said;
  // The seller's own last write, or a buyer's lease, may be waiting for the
  // same block: the close is sent again, a coin dearer each time it is
  // outbid, until the offer is gone.
  for (const deadline = Date.now() + patience * blockTime; !landed;) {
    const [{ nonce, balance }, info] = await Promise.all([r.account(market, self), r.api("/api/chain/info", market)]);
    const least = BigInt(fee ?? info.minRelayFee ?? 1), cost = least + extra;
    if (balance < least) throw new Error(`closing needs ${least} market coin on ${market} at ${self} for the fee: send it, or earn it with hearth earn`);
    try {
      const sent = await submit(sdk, node, recordsBody({ signer: self, nonce, chainPath: market.split("/"), actions: [{ key: offerKey(self), oldValue: m.offers.get(self) }], fee: cost < balance ? cost : balance }), privateKey, fetchImpl);
      if (sent !== tx) log(`closing the offer at market block ${m.height}: ${(tx = sent)}`);
    } catch (e) {
      if (e.status !== 400) throw e;
      if (/feeTooLow/.test(e.message) && fee === undefined) extra += 1n;
      if (e.message !== said) log(`the close waits its turn (${(said = e.message)}): trying again`);
    }
    if (Date.now() >= deadline) break;
    await new Promise((ok) => setTimeout(ok, every));
    m = await read();
    landed = !m.offers.has(self);
  }
  const paid = paidChains(m, self);

  // The fragment keeps only the market and the chains with paid time (with
  // the chains above them); with none, or `--now`, it goes. A running
  // seller keeps it itself.
  // A lease just ended keeps its chain as long as a seller would (leases.mjs, SETTLED).
  const owed = m.leases.filter((l) => l.host === self && l.until + SETTLED > m.height).map((l) => l.path);
  const keep = now || !owed.length ? [] : sellerChains({ market, owed });
  let fragment, condition;
  if (now || !sellerRuns) {
    try {
      const got = await rpc("/config/fragments/hostmarket");
      fragment = got.body; condition = { "If-Match": got.etag };
    } catch (e) { if (e.status !== 404) throw e; }
    if (fragment && keep.length) await rpc("/config/fragments/hostmarket", { ...fragment, hostedChains: keep }, "PUT", condition);
    else if (fragment) await rpc("/config/fragments/hostmarket", undefined, "DELETE", condition);
  }
  return { self, height: m.height, blockTime, closed, tx, landed, paid, kept: keep,
    dropped: (fragment?.hostedChains ?? []).filter((p) => !keep.includes(p)) };
}
