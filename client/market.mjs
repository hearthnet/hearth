// Reading the market from any node that hosts it. Every record is read by
// CID from a block the node names (state.mjs), so a node can withhold or
// serve an old tip, and cannot alter a block; but no work is checked here, so
// a node can make up blocks of its own. What costs a buyer coin on one node's
// word is asked of others first (app/purchase.mjs, `confirmSale`).
import { get, list, volumeLoader } from "./state.mjs";

/**
 * The market the web app and `hearth` use unless told otherwise, its path
 * and genesis (chain/market.json): Nexus/hearth, on the v4 policy.
 */
export const HEARTH_MARKET = { path: "Nexus/hearth", genesis: "bafyreichb3jol3kzjkabv6ii6dx4qpooe62stbudj35fuw4mcame3iiss4" };

/** Where receipt state keeps a receipt: a domain-separated SHA-256 of its key, in hex. */
export async function receiptStorageKey(key) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`lattice/receipt-state/v1\u0000${key}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The most blocks a reader keeps what `recentBlocks` read of. */
const BLOCK_FACTS = 5000;

/** A reader over one node: `node` is its public read URL. */
export function reader(sdk, node, { fetchImpl = (...a) => fetch(...a), cache } = {}) {
  const volumes = new sdk.VolumeClient(new sdk.HTTPVolumeTransport(new URL("/volumes/", node).toString(), { fetch: fetchImpl }), undefined, cache ? { cache } : {});
  const load = volumeLoader(volumes, sdk.decodeDagCbor);
  const api = async (path, chainPath) => {
    const url = new URL(path, node);
    if (chainPath) url.searchParams.set("chainPath", chainPath);
    const response = await fetchImpl(url, { cache: "no-store" });
    if (!response.ok) throw Object.assign(new Error(`${url.pathname}: HTTP ${response.status}`), { status: response.status });
    return response.json();
  };

  /** Whether `parentPath` has committed a child directory named `directory` (every page of /api/chain/children). */
  const hasChild = async (parentPath, directory) => {
    for (let after; ;) {
      const page = await api(`/api/chain/children?limit=200${after ? `&after=${encodeURIComponent(after)}` : ""}`, parentPath);
      if ((page.directories ?? []).includes(directory)) return true;
      // Pages go on in order; one that does not would never end.
      if (!page.next || (after !== undefined && page.next <= after)) return false;
      after = page.next;
    }
  };

  /** The node's tip of `chainPath`: its hash, height, spec and state roots, read by CID. */
  async function tip(chainPath) {
    const { hash } = await api("/api/block/latest", chainPath);
    return block(hash);
  }

  async function block(hash) {
    const volume = await volumes.get(hash);
    const decoded = sdk.decodeCanonicalBlock(volume.rootBytes());
    const state = sdk.decodeCanonicalLatticeState((await volumes.get(decoded.postStateCID)).rootBytes());
    return { hash, height: decoded.height, specCID: decoded.specCID, block: decoded, volume, state };
  }

  const blockFacts = new Map();  // block hash → what recentBlocks reads of it (a block never changes)

  const proofless = new Set();   // the chains this node gave no headers of
  /** Keeps what a block says, and whether its work was shown to have been done. */
  const keep = (hash, b, proven) => {
    // Bounded: past BLOCK_FACTS entries, the oldest read goes.
    if (blockFacts.size >= BLOCK_FACTS) blockFacts.delete(blockFacts.keys().next().value);
    blockFacts.set(hash, { hash, height: b.height, target: b.target, rewardRecipient: b.rewardRecipient, timestamp: Number(b.timestamp), parent: b.parentCID, proven });
  };
  const bytesOf = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  /**
   * Reads `from` and the blocks before it with the proofs of their work
   * (`GET /api/headers`, lattice-node 7.1.0): each block is checked against
   * its CID, and its work by a proof whose hash meets its target. Nothing is
   * kept of an answer that is not those blocks.
   */
  async function readHeaders(chainPath, from) {
    let page;
    try { page = await api(`/api/headers?from=${from}`, chainPath); } catch (e) {
      if (e.status === 404 || e.status === 400) { proofless.add(chainPath); return; }
      throw e;
    }
    const path = chainPath.split("/");
    let expected = from;
    for (const { hash, block, proofs } of page.headers ?? []) {
      const bytes = bytesOf(block);
      if (hash !== expected || sdk.cidV1DagCbor(bytes) !== hash) return;
      const b = sdk.decodeCanonicalBlock(bytes);
      const proven = path.length > 1 && (proofs ?? []).some((proof) => {
        try {
          const verified = sdk.verifyChildBlockProof(sdk.decodeChildBlockProof(bytesOf(proof)), bytes, path);
          // `ok` alone says the proof names this block; `work`, that its hash meets the block's target.
          return verified.ok && verified.evidence.work !== undefined;
        } catch { return false; }
      });
      keep(hash, b, proven);
      expected = b.parentCID;
    }
  }

  return {
    node, fetch: fetchImpl, volumes, api, hasChild, tip, block,

    /** The timestamp (ms) in the block `hash`, read by its CID. */
    async timestamp(hash) { return Number(sdk.decodeCanonicalBlock((await volumes.get(hash)).rootBytes()).timestamp); },

    /** The spec `chainPath` runs, from its tip block by CID, or undefined when the node holds no such chain. */
    async spec(chainPath) {
      let t;
      try { t = await tip(chainPath); } catch (e) { if (e.status === 404 || e.status === 400) return undefined; throw e; }
      return (await load(t.block.specCID, t.volume)).node;
    },

    /**
     * Open deposits on `chainPath`: coin locked there for a payment on its
     * parent. A bounded read: at most `limit` entries of deposit state (spent
     * ones, kept as a zero marker, count too), in key order, of the keys
     * starting with `prefix` (`<demander>/` reads one seller's). The array's
     * `complete` is false when it stopped at `limit`.
     */
    async deposits(chainPath, { prefix = "", limit = 1000 } = {}) {
      const t = await tip(chainPath);
      const out = [];
      out.complete = true;
      let read = 0;
      for await (const [key, value] of list(load, t.state.depositStateCID, prefix)) {
        if (read++ >= limit) { out.complete = false; break; }
        const [demander, amountDemanded, nonce] = key.split("/");
        const amountDeposited = BigInt(value);
        if (amountDeposited > 0n) out.push({ demander, amountDemanded: BigInt(amountDemanded), nonce: BigInt(nonce), amountDeposited, key });
      }
      return out;
    },

    /** Whether a deposit is still open (its amount) on `chainPath`: 0n once withdrawn, undefined if absent. */
    async deposit(chainPath, d) {
      const t = await tip(chainPath);
      const value = await get(load, t.state.depositStateCID, `${d.demander}/${d.amountDemanded}/${d.nonce}`);
      return value === undefined ? undefined : BigInt(value);
    },

    /** The withdrawer the parent's receipt for a deposit records, or undefined. */
    async receipt(parentPath, directory, d) {
      const t = await tip(parentPath);
      return get(load, t.state.receiptStateCID, await receiptStorageKey(`${directory}/${d.demander}/${d.amountDemanded}/${d.nonce}`));
    },

    /** An account's balance and nonce on `chainPath`, as the node reports them. */
    async account(chainPath, address) {
      const a = await api(`/api/state/account/${address}`, chainPath);
      return { balance: BigInt(a.balance ?? 0), nonce: BigInt(a.nonce ?? 0) };
    },

    /**
     * `chainPath`'s newest blocks back to `since` (ms), at most `max` of
     * them, each `{ hash, height, target, rewardRecipient, timestamp }`: from
     * the tip the node names, each block read by its CID and the next by the
     * parent it links. The array's `proven` is true when every one came with
     * a proof that its work was done; else the node may have made them up. It stops after the first block `stop(block)` is true of.
     * `pages` (blocks / 25) is kept for older callers. The array's
     * `complete` is false when it stopped at `max` before reaching `since`
     * (or genesis, or a `stop` block): a capped read, which says nothing of
     * the blocks before it.
     */
    async recentBlocks(chainPath, { since = 0, max = 100, pages, stop = () => false } = {}) {
      const limit = pages === undefined ? max : Math.min(max, pages * 25);
      const out = [];
      out.complete = out.proven = true;
      let { hash } = await api("/api/block/latest", chainPath);
      for (;;) {
        if (!hash) break;
        if (out.length >= limit) { out.complete = false; break; }
        if (!blockFacts.has(hash) && !proofless.has(chainPath)) await readHeaders(chainPath, hash);
        if (!blockFacts.has(hash)) keep(hash, sdk.decodeCanonicalBlock((await volumes.get(hash)).rootBytes()), false);
        const { parent, proven, ...facts } = blockFacts.get(hash);
        if (facts.timestamp <= since) break;
        out.push(facts);
        out.proven &&= proven;
        if (stop(facts)) break;
        hash = parent;
      }
      return out;
    },

  };
}

/**
 * Whether the node at `readURL` itself holds the Volume `root`: its public
 * `GET /volumes?cids=` answers only what the node holds, never reading from
 * peers, and the archive must decode to `root`.
 */
export async function holdsVolume(sdk, readURL, root, fetchImpl = (...a) => fetch(...a)) {
  const response = await fetchImpl(`${readURL.replace(/\/$/, "")}/volumes?cids=${root}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const record = sdk.decodeVolumeRecords(new Uint8Array(await response.arrayBuffer())).find((r) => r.rootCID === root);
  if (!record) return false;
  sdk.decodeVolumeArchive(root, record.archive);
  return true;
}
