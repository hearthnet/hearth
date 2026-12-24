// The buyer's chain, minted in this browser: its spec from what the buyer
// chose, and its genesis built by vendor/lattice-genesis.js exactly as a node
// builds it. The order carries the genesis (client/records.mjs,
// `formatOrderValue`), so a host runs the chain the buyer made.
import { formatOrderValue, parseGenesis, parseOrderValue } from "../client/records.mjs";

/** Coin each block pays whoever makes it. */
export const BLOCK_REWARD = 100;

/** Bytes as base64, in slices (a large spread overflows the stack). */
export function base64(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * A ChainSpec, numbers as the genesis builder reads them (plain JSON
 * numbers): blocks of `maxBlockSize` bytes every `targetBlockTime` ms, at
 * most `maxStateGrowth` bytes of new state a block, `premineCoin` (rounded
 * up to whole block rewards) to the buyer, and one transaction policy per
 * module CID.
 */
export function chainSpec({ maxBlockSize, targetBlockTime, maxStateGrowth, maxNumberOfTransactionsPerBlock, premineCoin = 0, moduleCIDs = [] }) {
  return {
    maxNumberOfTransactionsPerBlock, maxStateGrowth, maxBlockSize,
    premine: Math.ceil(premineCoin / BLOCK_REWARD), targetBlockTime,
    initialReward: BLOCK_REWARD, halvingInterval: 1000000, halfLife: 100,
    wasmPolicies: moduleCIDs.map((moduleCID) => ({ moduleCID, abiVersion: 1, scope: "transaction", entrypoint: "lattice_validate_transaction" })),
  };
}

/**
 * The genesis of `path` on top of the parent's state `parentStateCID`, and
 * the order value that carries it: `{ cid, value }`. `build` is
 * `buildChildGenesis` (vendor/lattice-genesis.js); `modules` the policy
 * modules by CID, base64. Throws when the builder gives no proof of the
 * genesis's work: a host cannot start the chain without one.
 */
export function mintGenesis(build, { spec, path, premineTo, modules = {}, parentStateCID, timestamp = Date.now() }) {
  const out = build({ spec, chainPath: path, premineTo: spec.premine > 0 ? premineTo : null, genesisTransactions: [], parentStateCID, timestamp });
  if (!Array.isArray(out.proofs) || out.proofs.length === 0) {
    throw new Error("This page's genesis builder made no proof of the genesis's work (vendor/lattice-genesis.js returned no proofs), so a host could not start the chain. Nothing was paid; reload the page for a newer builder.");
  }
  const volumes = Object.fromEntries(Object.entries(out.volumes).map(([cid, bytes]) => [cid, base64(bytes)]));
  const proofs = out.proofs.map((p) => (typeof p === "string" ? p : base64(p)));
  return { cid: out.cid, value: formatOrderValue({ genesis: out.cid, volumes, modules, proofs }) };
}

const be = (value, bytes) => { const out = new Uint8Array(bytes); for (let i = bytes - 1, v = BigInt(value); i >= 0; i--, v >>= 8n) out[i] = Number(v & 255n); return out; };

/** The bytes a transaction policy is given for `body` in a block at `height` (Lattice's WasmPolicyContext, encoding 2). */
function policyContext({ body, spec, path, height, timestamp }) {
  const text = (t) => new TextEncoder().encode(t), sized = (b) => [be(b.length, 4), b], names = path.split("/");
  const parts = [text("LWPCTX"), be(2, 2), be(1, 2), be(0, 1), be(height, 8), be(timestamp, 8), ...sized(spec), be(names.length, 4), ...names.flatMap((n) => sized(text(n))), be(1, 1), ...sized(body), be(0, 1), be(0, 1)];
  const out = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of parts) { out.set(b, at); at += b.length; }
  return out;
}

/**
 * Why no node would run the genesis in the order value `value`, or undefined:
 * its rules refuse its own first transaction, or are no policy module, or its
 * blocks are too small to hold it. Asked before a buyer pays for hosting it.
 */
export function genesisRefused(sdk, { value, path }) {
  const parsed = parseOrderValue(value), genesis = parsed.error ? parsed : parseGenesis(sdk, parsed, path);
  if (genesis.error) return genesis.error;
  const isBody = ({ bytes }) => { try { const v = sdk.decodeDagCbor(bytes); return Array.isArray(v?.signers) && Array.isArray(v?.accountActions); } catch { return false; } };
  const volumes = Object.values(genesis.volumes), entries = volumes.flatMap((v) => v.entries), bodies = entries.filter(isBody);
  // What Lattice counts toward maxBlockSize: the block's own Volume and its transactions'.
  const size = volumes.filter((v) => v.rootCID === genesis.cid || v.entries.some(isBody)).flatMap((v) => v.entries).reduce((n, e) => n + e.bytes.length, 0);
  if (Number(genesis.spec.maxBlockSize) < size) return `its largest block must be at least ${size} bytes, to hold the chain's own first block`;
  const spec = entries.find((e) => e.cid === genesis.block.specCID).bytes;
  for (const { moduleCID, entrypoint } of genesis.spec.wasmPolicies ?? []) {
    let exports;
    try { ({ exports } = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(atob(parsed.modules[moduleCID]), (c) => c.charCodeAt(0))))); } catch { return "a rules file is not a WebAssembly module a node can run"; }
    if (!(exports.memory instanceof WebAssembly.Memory) || typeof exports.lattice_alloc !== "function" || typeof exports[entrypoint] !== "function") return `a rules file is not a Lattice policy: it must export memory, lattice_alloc and ${entrypoint}`;
    for (const { bytes: body } of bodies) {
      let accepted = false;
      try {
        const context = policyContext({ body, spec, path, height: 0n, timestamp: genesis.block.timestamp }), at = exports.lattice_alloc(context.length) >>> 0;
        new Uint8Array(exports.memory.buffer).set(context, at);
        accepted = exports[entrypoint](at, context.length) === 1;
      } catch { /* a trap is a refusal */ }
      if (!accepted) return "its rules refuse the chain's own first transaction, the one that pays your premine. Set the premine to 0, or use other rules";
    }
  }
  return undefined;
}
