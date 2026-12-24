// A host's pass on the lease market: run what is leased, take what buyers
// left, clear what ended. The chain's state is the whole record, so a host
// that restarts, or whose block is reorganized away, just reads it again.
import { createHash } from "node:crypto";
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
/** Market blocks before a path another chain held is tried again. */
const RETRY = 60n;
/** The most bytes of writes a pass sends: deleting a record carries it whole. */
const CLEAR_BYTES = 400_000;
/** What a buyer wrote, for a terminal: no control characters, and not endless. */
const plain = (text) => String(text).replace(/[\p{C}]/gu, "?").slice(0, 300);

/** One lease's chain: its genesis at its path. A genesis can be proven at several paths, so neither alone says which. */
const idOf = (l) => `${l.genesis} ${l.path}`;

/** The genesis contents a host keeps in `dir`, one file per chain (`idOf`): `{ all, save, forget }`. */
export function genesisFiles(dir) {
  mkdirSync(dir, { recursive: true });
  const file = (id) => join(dir, `${id.split(" ")[0]}-${createHash("sha256").update(id).digest("hex").slice(0, 16)}.json`);
  return {
    // A file that is not one of these (damaged, or an older version's) is passed over: the rest still run.
    all: () => new Map(readdirSync(dir).filter((f) => f.endsWith(".json")).flatMap((f) => {
      try { const { id, value } = JSON.parse(readFileSync(join(dir, f), "utf8")); return typeof id === "string" && !parseOrderValue(value).error ? [[id, value]] : []; } catch { return []; }
    })),
    save: (id, value) => { writeFileSync(`${file(id)}.tmp`, JSON.stringify({ id, value })); renameSync(`${file(id)}.tmp`, file(id)); },
    forget: (id) => rmSync(file(id), { force: true }),
  };
}

/**
 * What a host carries from pass to pass, starting at market block `height`:
 * the chains it `hosted` before (it may be starting again; `path`, or
 * `{ path, genesis }` when it is known which the node runs), the genesis
 * contents in `files` (`genesisFiles`), and what its launches `pinned`
 * (launch.mjs, `launchPins`).
 */
export const hostState = ({ height, hosted = [], files, pinned }) => {
  const kept = files.all();
  return {
    files, pinned, kept,
    live: new Map([...kept.keys()].map((id) => [id, height])),         // chain → the last height it was leased at
    paths: new Map(hosted.map((h) => [h.path ?? h, { at: height, ran: h.genesis }])),  // path → that height, its chain, since when the node has run another there, and the lease last judged
    launched: new Map(),                                               // chain → the height the node first weighed it at
    dropped: new Map(),                                                // chain → the lease another chain was dropped for, once each
    said: new Map(),                                                   // lease → why it was last said not to be hosted, to say it once
  };
};

/**
 * One pass over `m` (`leaseMarket`) for the host `self`. It keeps each
 * leased genesis that is one for its path, within what its lease says the
 * chain needs, lists through `list(paths)` the leased chains and those
 * whose lease went less than SETTLED blocks ago, and launches each genesis.
 *
 * `running(path)` gives the genesis the node runs there. When that has not
 * been the leased one for SETTLED blocks on end (the market reorganized to another buyer after the first
 * one's chain gathered work), the chain is dropped with its data and
 * launched from the leased genesis: once, since a heavier chain other nodes
 * serve comes back. That one nobody paid for, and it may need far more than
 * the lease says: the path is then left out for RETRY blocks, or until
 * the lease changes, and tried again.
 *
 * `others()` names the pins others on this node need (its sponsor's files).
 *
 * Returns the writes that clear the market: ended leases, and genesis
 * contents it has taken or no lease needs.
 */
export async function leasePass({ sdk, m, self, rpc, list, running, state, log = () => {}, others = () => [] }) {
  const { kept, live, paths, launched, dropped, said, files, pinned } = state;
  const mine = m.leases.filter((l) => l.host === self), run = [], writes = [];
  const not = (l, why) => { if (said.get(l.key) !== why) { said.set(l.key, why); log(`cannot host ${l.path}, leased to market block ${l.until}: ${plain(why)}`); } };
  for (const l of mine.filter((x) => x.live)) {
    const id = idOf(l), was = paths.get(l.path);
    if (was?.gaveUp === l.text && m.height < was.retry) continue;
    if (was?.gaveUp) dropped.delete(id);
    if (was?.judged !== l.text || !kept.has(id)) {
      // What the buyer left for this path, or the copy kept from before.
      // One that breaks the check costs its own lease only, never the pass.
      const problem = (value) => { try { return genesisProblem(sdk, { value, path: l.path, terms: l, cid: l.genesis }); } catch (e) { return `it could not be checked: ${e.message}`; } };
      const left = await m.genesis(self, l.path), value = [left, kept.get(id)].find((v) => v !== undefined && !problem(v));
      if (value !== undefined) { if (kept.get(id) !== value) { files.save(id, value); kept.set(id, value); } }
      // Hosted before a restart that lost its copy: kept while it is paid for. Else nothing is hosted until its buyer leaves a good one.
      else if (kept.has(id) || left !== undefined || !was || (was.id !== undefined && was.id !== id) || (was.ran !== undefined && was.ran !== l.genesis)) {
        const seen = left ?? kept.get(id);
        not(l, seen === undefined ? "its genesis is not on the market" : problem(seen));
        continue;
      }
    }
    said.delete(l.key);
    paths.set(l.path, { at: m.height, id, wrongSince: was?.id === id ? was.wrongSince : undefined, judged: l.text });
    live.set(id, m.height);
    run.push(l);
  }

  const drop = new Set();
  for (const l of run) {
    const id = idOf(l), p = paths.get(l.path);
    if (!kept.has(id)) continue;
    const now = await running(l.path);
    // The node has lost it (its store was replaced, say): launched again below.
    if (now === undefined) launched.delete(id);
    if (now === undefined || now === l.genesis) { p.wrongSince = undefined; continue; }
    p.wrongSince ??= m.height;
    if (m.height < p.wrongSince + SETTLED) continue;
    drop.add(l.path);
    launched.delete(id);
    if (dropped.get(id) === l.text) { not(l, `a heavier chain nobody leased here holds its path: ${now}`); Object.assign(p, { gaveUp: l.text, retry: m.height + RETRY }); continue; }
    log(`dropping ${l.path} from ${now}, for the leased ${l.genesis}`);
    dropped.set(id, l.text); p.wrongSince = undefined;   // listed and launched again next pass, with as long to lead as before
  }
  for (const [path, p] of paths) {
    const lease = p.gaveUp && mine.find((l) => l.live && l.path === path && l.text === p.gaveUp);
    if (lease) p.at = m.height; else if (m.height > p.at + SETTLED) { paths.delete(path); launched.delete(p.id); }
  }
  await list([...paths].filter(([path, p]) => !drop.has(path) && !p.gaveUp).map(([path]) => path));

  for (const l of run) {
    const id = idOf(l);
    if (drop.has(l.path) || launched.has(id) || !kept.has(id)) continue;
    const g = parseOrderValue(kept.get(id));
    try {
      const status = await launch({ rpc, path: l.path, genesis: { cid: g.genesis, volumes: g.volumes, modules: g.modules, proofs: g.proofs }, pinned });
      if (status === "tree") launched.set(id, m.height);
      log(status === "tree" ? "launched" : `launching (the node holds its genesis as ${status}; again next pass)`, l.path, l.genesis);
    } catch (e) { log("the node did not take the genesis of", l.path, `(again next pass): ${e.message}`); }
  }

  // A chain no lease has named for SETTLED blocks: its contents and its pins, but those another still needs. An
  // ended lease still on the market can be renewed, so its contents wait until it is cleared.
  const leased = new Set(mine.map(idOf)), ended = [...kept.keys()].filter((id) => !leased.has(id) && m.height > live.get(id) + SETTLED);
  if (ended.length) {
    const pinsOf = (id) => genesisPins(parseOrderValue(kept.get(id))), needed = new Set([...kept.keys()].filter((id) => !ended.includes(id)).flatMap(pinsOf).concat(others()));
    for (const id of ended) {
      const gone = await unpin({ rpc, released: pinsOf(id).filter((p) => !needed.has(p)), pinned });
      if (gone.length) log(`unpinned ${gone.length} Volumes of the ended ${id}`);
      files.forget(id); kept.delete(id); live.delete(id); launched.delete(id); dropped.delete(id);
    }
  }

  for (const l of mine) if (l.until <= m.height) writes.push(removeLease(l));
  for (const path of await m.left(self)) {
    // A live lease's stays until its chain has run a while: its buyer may still replace a bad one.
    const lease = mine.find((l) => l.live && l.path === path);
    if (lease && !(launched.has(idOf(lease)) && m.height >= launched.get(idOf(lease)) + SETTLED)) continue;
    writes.push({ key: genesisKey(self, path), oldValue: await m.genesis(self, path) });
  }
  let bytes = 0;
  return writes.filter((w, i) => (bytes += w.key.length + w.oldValue.length) <= CLEAR_BYTES || i === 0);
}
