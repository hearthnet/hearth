// A host's pass on the lease market: run what is leased, take what buyers
// left, clear what ended. The chain's state is the whole record, so a host
// that restarts, or whose block is reorganized away, just reads it again.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { genesisProblem, genesisKey, removeLease } from "../client/leases.mjs";
import { parseOrderValue } from "../client/records.mjs";
import { genesisPins, launch, unpin } from "./launch.mjs";

/**
 * Market blocks before anything is deleted: a genesis from the market, or a
 * chain with its data (this may be its only copy). A short reorganization of
 * the market takes a lease away and brings it back within them.
 */
export const SETTLED = 20n;
/** The most bytes of writes a pass sends: deleting a record carries it whole. */
const CLEAR_BYTES = 400_000;
const ANY_SIZE = { throughput: 1n << 128n, storage: 1n << 128n };

/** The genesis contents a host keeps in `dir`, one file per CID: `{ all, save, forget }`. */
export function genesisFiles(dir) {
  mkdirSync(dir, { recursive: true });
  const file = (cid) => join(dir, `${cid}.json`);
  return {
    all: () => new Map(readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => [f.slice(0, -5), readFileSync(join(dir, f), "utf8")])),
    save: (cid, value) => { if (existsSync(file(cid))) return; writeFileSync(`${file(cid)}.tmp`, value); renameSync(`${file(cid)}.tmp`, file(cid)); },
    forget: (cid) => rmSync(file(cid), { force: true }),
  };
}

/**
 * What a host carries from pass to pass, starting at market block `height`:
 * the chains it `hosted` before (it may be starting again), the genesis
 * contents in `files` (`genesisFiles`), and what its launches `pinned`
 * (launch.mjs, `launchPins`).
 */
export const hostState = ({ height, hosted = [], files, pinned }) => {
  const kept = files.all();
  return {
    files, pinned, kept,
    live: new Map([...kept.keys()].map((cid) => [cid, height])),       // genesis → the last height it was leased at
    paths: new Map(hosted.map((path) => [path, { at: height }])),      // path → that height, its genesis, and since when it held the path
    launched: new Map(),                                               // genesis → the height the node first weighed it at
    dropped: new Set(),                                                // geneses a chain was dropped for, once each
    refused: new Map(),                                                // genesis → why no node could start it
  };
};

/**
 * One pass over `m` (`leaseMarket`) for the host `self`. It keeps each
 * leased genesis, lists through `list(paths)` the leased chains and those
 * whose lease went less than SETTLED blocks ago, and launches each genesis.
 *
 * `running(path)` gives the genesis the node runs there. When that is not
 * the leased one (the market reorganized to another buyer after the first
 * one's chain gathered work), the chain is dropped with its data and
 * launched from the leased genesis: once, since a heavier chain other nodes
 * serve would come back each time.
 *
 * Returns the writes that clear the market: ended leases, and genesis
 * contents it has taken or no lease needs.
 */
export async function leasePass({ sdk, m, self, rpc, list, running, state, log = () => {} }) {
  const { kept, live, paths, launched, dropped, refused, files, pinned } = state;
  const mine = m.leases.filter((l) => l.host === self), run = [], writes = [];
  for (const l of mine.filter((x) => x.live)) {
    if (!kept.has(l.genesis) && !refused.has(l.genesis)) {
      const value = await m.genesis(self, l.genesis);
      // Its size was the buyer's to check at the terms it paid; what no node could start is not hosted.
      const why = value === undefined ? undefined : genesisProblem(sdk, { value, path: l.path, terms: ANY_SIZE, cid: l.genesis });
      if (why) { refused.set(l.genesis, why); log(`cannot host ${l.path}, leased to market block ${l.until}: ${why}`); }
      else if (value !== undefined) { files.save(l.genesis, value); kept.set(l.genesis, value); }
    }
    if (refused.has(l.genesis)) continue;
    const was = paths.get(l.path);
    paths.set(l.path, { at: m.height, genesis: l.genesis, since: was?.genesis === l.genesis ? was.since : m.height });
    live.set(l.genesis, m.height);
    run.push(l);
  }

  const drop = new Set();
  for (const l of run) {
    if (!kept.has(l.genesis) || m.height < paths.get(l.path).since + SETTLED) continue;
    const now = await running(l.path);
    if (now === undefined || now === l.genesis) continue;
    if (dropped.has(l.genesis)) { log(`a heavier chain holds ${l.path}: ${now}, not the leased ${l.genesis}`); continue; }
    log(`dropping ${l.path} from ${now}, for the leased ${l.genesis}`);
    dropped.add(l.genesis); launched.delete(l.genesis); drop.add(l.path);   // listed and launched again next pass
  }
  for (const [path, { at }] of paths) if (m.height > at + SETTLED) paths.delete(path);
  await list([...paths.keys()].filter((path) => !drop.has(path)));

  for (const l of run) {
    if (drop.has(l.path) || launched.has(l.genesis) || !kept.has(l.genesis)) continue;
    const g = parseOrderValue(kept.get(l.genesis));
    try {
      const status = await launch({ rpc, path: l.path, genesis: { cid: g.genesis, volumes: g.volumes, modules: g.modules, proofs: g.proofs }, pinned });
      if (status === "tree") launched.set(l.genesis, m.height);
      log(status === "tree" ? "launched" : `launching (the node holds its genesis as ${status}; again next pass)`, l.path, l.genesis);
    } catch (e) { log("the node did not take the genesis of", l.path, `(again next pass): ${e.message}`); }
  }

  // A genesis no lease has named for SETTLED blocks: its contents and its pins, but those another still needs.
  const ended = [...kept.keys()].filter((cid) => m.height > live.get(cid) + SETTLED);
  if (ended.length) {
    const pinsOf = (cid) => genesisPins(parseOrderValue(kept.get(cid))), needed = new Set([...kept.keys()].filter((cid) => !ended.includes(cid)).flatMap(pinsOf));
    for (const cid of ended) {
      const gone = await unpin({ rpc, released: pinsOf(cid).filter((p) => !needed.has(p)), pinned });
      if (gone.length) log(`unpinned ${gone.length} Volumes of the ended ${cid}`);
      files.forget(cid); kept.delete(cid); live.delete(cid); launched.delete(cid); dropped.delete(cid);
    }
  }

  for (const l of mine) if (l.until <= m.height) writes.push(removeLease(l));
  for (const cid of await m.left(self)) {
    const leased = run.some((l) => l.genesis === cid);
    if (leased && !(launched.has(cid) && m.height >= launched.get(cid) + SETTLED)) continue;
    writes.push({ key: genesisKey(self, cid), oldValue: await m.genesis(self, cid) });
  }
  let bytes = 0;
  return writes.filter((w, i) => (bytes += w.key.length + w.oldValue.length) <= CLEAR_BYTES || i === 0);
}
