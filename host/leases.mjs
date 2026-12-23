// One pass of a host on the lease market: run what is leased, take what
// buyers left, clear what ended. The chain's state is the whole record, so a
// host that restarts, or whose block is reorganized away, just reads it again.
import { genesisProblem, genesisKey, parseTerms, removeLease } from "../client/leases.mjs";
import { parseOrderValue } from "../client/records.mjs";
import { launch } from "./launch.mjs";

/**
 * Market blocks before anything is deleted: a genesis from the market, or a
 * chain with its data (this may be its only copy). A short reorganization of
 * the market takes a lease away and brings it back within them.
 */
export const SETTLED = 20n;

/**
 * `m` as `leaseMarket` reads it; `kept` a Map of genesis CID → order value,
 * the host's own copy (`onKeep` stores it); `launched` a Map of genesis CID →
 * the market height the node first weighed it at. `running(path)` gives the
 * genesis CID the node runs at `path` now, or undefined. When that is not the
 * leased one (the market reorganized to another buyer after the first one's
 * chain gathered work), the chain is dropped with its data and launched from
 * the leased genesis: once (`dropped`, a Set of genesis CIDs), since a heavier
 * chain other nodes serve would come back each time. `seen` maps each path to
 * its last live lease, `{ at, genesis, since }`: the market height it was last
 * live at, and the one that genesis took the path at (a host starting again
 * puts `{ at: <height now> }` for each chain it hosts). Lists the live leases, and those
 * gone for less than SETTLED blocks, through `list(paths)`, launches each genesis, and returns the
 * writes to send: ended leases and genesis contents no longer needed.
 */
export async function leasePass({ sdk, m, self, rpc, list, running, kept, launched, dropped, seen, onKeep = () => {}, log = () => {} }) {
  const terms = parseTerms(m.offers.get(self));
  const mine = m.leases.filter((l) => l.host === self), live = mine.filter((l) => l.live), run = [], writes = [];
  for (const l of live) {
    const was = seen.get(l.path);
    seen.set(l.path, { at: m.height, genesis: l.genesis, since: was?.genesis === l.genesis ? was.since : m.height });
    let value = kept.get(l.genesis);
    if (value === undefined && (value = await m.genesis(self, l.genesis)) !== undefined) {
      // Limits were the buyer's to check at the terms it paid; only a genesis no node could start is refused.
      const why = genesisProblem(sdk, { value, path: l.path, terms: { ...terms, throughput: 1n << 128n, storage: 1n << 128n }, cid: l.genesis });
      if (why) { log("cannot start", l.path, why); continue; }
      kept.set(l.genesis, value); onKeep(l.genesis, value);
    }
    run.push({ ...l, value });
  }
  for (const l of run) {
    if (l.value === undefined || m.height < seen.get(l.path).since + SETTLED) continue;
    const now = await running(l.path);
    if (now === undefined || now === l.genesis) continue;
    if (dropped.has(l.genesis)) { log("a heavier chain holds", l.path, now, "not the leased", l.genesis); continue; }
    log("dropping", l.path, now, "for the leased", l.genesis);
    dropped.add(l.genesis); launched.delete(l.genesis); l.drop = true;
  }
  for (const [path, { at }] of seen) if (m.height > at + SETTLED) seen.delete(path);
  await list([...seen.keys()].filter((path) => !run.some((l) => l.path === path && l.drop)));
  for (const l of run) {
    if (l.drop) continue;   // listed and launched again next pass
    if (l.value !== undefined && !launched.has(l.genesis)) {
      const g = parseOrderValue(l.value);
      try {
        const status = await launch({ rpc, path: l.path, genesis: { cid: g.genesis, volumes: g.volumes, modules: g.modules, proofs: g.proofs } });
        log(status === "tree" ? "launched" : `launching (${status})`, l.path, l.genesis);
        if (status === "tree") launched.set(l.genesis, m.height);
      } catch (e) { log("could not launch (again next pass)", l.path, e.message); }
    }
  }
  // What buyers left: taken and settled, or for no live lease (one may end before it settles).
  for (const cid of await m.left(self)) {
    if (live.some((l) => l.genesis === cid) && !(launched.has(cid) && m.height >= launched.get(cid) + SETTLED)) continue;
    writes.push({ key: genesisKey(self, cid), oldValue: await m.genesis(self, cid) });
  }
  for (const l of mine) if (!l.live && l.until <= m.height) writes.push(removeLease(l));
  return writes;
}
