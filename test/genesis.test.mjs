// The genesis a buyer hands its host (client/records.mjs), checked from
// blocks minted as the web app mints them (test/minted.mjs), and what a
// launch pins (host/launch.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import * as sdk from "../vendor/lattice-sdk.js";
import { formatOrderValue, moduleCID, overLimits, parseGenesis, parseOrderValue } from "../client/records.mjs";
import { launch, launchPins, launchPinsFile, unpin } from "../host/launch.mjs";
import { base64, chainSpec, genesisRefused, mintGenesis } from "../app/genesis.mjs";
import { loadGenesis } from "../vendor/lattice-genesis.js";
import { SIZES, mint, respec } from "./minted.mjs";

const PATH = "Nexus/testnet/app", MARKET = "Nexus/testnet/hearth";
const { cid: GENESIS, value: VALUE } = mint(PATH);
const LIMITS = { throughput: 16667n, storage: 1000000n };
const BASE_SPEC = { ...SIZES, premine: 0, initialReward: 100, halvingInterval: 1000000, halfLife: 100, wasmPolicies: [] };
const why = (value, path = PATH) => parseGenesis(sdk, parseOrderValue(value), path).error;

test("an offer's limits: block rate in bytes a second, state growth in bytes a block, compared without rounding", () => {
  const spec = { maxBlockSize: 1000000, targetBlockTime: 60000, maxStateGrowth: 1000000 };
  assert.equal(overLimits(LIMITS, spec), undefined, "16,666.67 bytes a second under 16,667");
  assert.match(overLimits({ ...LIMITS, throughput: 16666n }, spec), /throughput/, "above 16,666");
  assert.equal(overLimits({ ...LIMITS, throughput: 1n }, { ...spec, maxBlockSize: 60, targetBlockTime: 60000 }), undefined, "exactly 1 byte a second");
  assert.match(overLimits(LIMITS, { ...spec, maxStateGrowth: 1000001 }), /storage/);
});

test("a genesis checks out against its CIDs", () => {
  const g = parseGenesis(sdk, parseOrderValue(VALUE), PATH);
  assert.equal(g.error, undefined);
  assert.equal(g.cid, GENESIS);
  assert.equal(BigInt(g.spec.maxBlockSize), 1000000n);
  const v = parseOrderValue(VALUE);
  const other = Object.keys(v.volumes).find((c) => c !== GENESIS);
  const swapped = { ...v.volumes, [GENESIS]: v.volumes[other] };
  assert.match(parseGenesis(sdk, parseOrderValue(formatOrderValue({ ...v, volumes: swapped }))).error, /does not match its CID/);
  assert.match(parseGenesis(sdk, parseOrderValue(formatOrderValue({ ...v, modules: {} })), PATH).error, /not exactly the spec's/);
  assert.match(parseOrderValue("{}").error, /keys/);
});

test("a malformed spec is an answer, not a throw", () => {
  for (const [bad, reason] of [[{ maxBlockSize: "x" }, /maxBlockSize is out of range/], [{ wasmPolicies: "x" }, /wasmPolicies/], [{ wasmPolicies: [null] }, /wasmPolicies/], [{ maxBlockSize: 0 }, /maxBlockSize is zero/], [{ maxStateGrowth: 0 }, /maxStateGrowth is zero/]]) {
    assert.match(why(respec(VALUE, { ...BASE_SPEC, ...bad })), reason);
  }
});

test("a genesis must be runnable: its proofs prove it at this path, its volumes hold its children index, and nothing not its own", () => {
  const v = parseOrderValue(VALUE);
  assert.match(why(formatOrderValue({ ...v, proofs: ["AAAA"] })), /proof/);
  assert.match(why(VALUE, "Nexus/testnet/elsewhere"), /does not prove this genesis at Nexus\/testnet\/elsewhere/);
  const volume = sdk.decodeVolumeArchive(GENESIS, Buffer.from(v.volumes[GENESIS], "base64"));
  const { childrenCID } = sdk.decodeCanonicalBlock(volume.entries.find((e) => e.cid === GENESIS).bytes);
  const noChildren = base64(sdk.encodeVolumeArchive({ rootCID: GENESIS, entries: volume.entries.filter((e) => e.cid !== childrenCID) }));
  assert.match(why(formatOrderValue({ ...v, volumes: { ...v.volumes, [GENESIS]: noChildren } })), /children index/);
  const stranger = parseOrderValue(mint(PATH, { timestamp: 1_700_000_000_000 }).value);
  assert.match(why(formatOrderValue({ ...v, volumes: { ...v.volumes, [stranger.genesis]: stranger.volumes[stranger.genesis] } })), /is not the genesis's own/);
});

test("a proof that is well formed but whose hash misses the genesis's target proves nothing", () => {
  const noWork = { ...sdk, verifyChildBlockProof: (...a) => ({ ...sdk.verifyChildBlockProof(...a), evidence: {} }) };
  assert.equal(parseGenesis(sdk, parseOrderValue(VALUE), PATH).error, undefined);
  assert.match(parseGenesis(noWork, parseOrderValue(VALUE), PATH).error, /does not prove this genesis/);
});

test("the seller unpins only what its own launches pinned", async () => {
  const calls = [];
  const rpc = async (route, body, method = "GET") => { calls.push(`${method} ${route}`); return { body: { pins: [GENESIS] } }; };
  const file = join(mkdtempSync(join(tmpdir(), "hearth-pins-")), "launch-pins.json");
  assert.deepEqual(await unpin({ rpc, released: [GENESIS], pinned: launchPins(file) }), [], "pinned by someone else (its sponsor)");
  assert.deepEqual(calls, []);
});

test("launch records only what the node did not pin already, so what its sponsor pinned is never unpinned", async () => {
  const v = parseOrderValue(VALUE);
  const sponsors = Object.keys(v.volumes).find((c) => c !== GENESIS);
  const nodePins = new Set([sponsors]);
  const deleted = [];
  const rpc = async (route, body, method = body === undefined ? "GET" : "POST") => {
    if (route === "/pins" && method === "GET") return { body: { pins: [...nodePins] } };
    if (route === "/pins") { nodePins.add(body.cid); return { body: {} }; }
    if (method === "DELETE") { deleted.push(route.slice(6)); return { body: {} }; }
    return { body: { status: "tree" } };
  };
  const file = launchPinsFile(mkdtempSync(join(tmpdir(), "hearth-pins-")), MARKET);
  const pinned = launchPins(file);
  await launch({ rpc, path: PATH, genesis: { cid: GENESIS, volumes: v.volumes, modules: v.modules, proofs: v.proofs }, pinned });
  assert.equal(launchPins(file).has(sponsors), false, "already pinned: not recorded");
  assert.equal(launchPins(file).has(GENESIS), true);
  await unpin({ rpc, released: [sponsors, GENESIS], pinned });
  assert.deepEqual(deleted, [GENESIS], "the sponsor's pin stays");
});

test("launch-pins is one file per market, written whole, and a damaged one reads as empty with a warning", () => {
  const dir = mkdtempSync(join(tmpdir(), "hearth-pins-"));
  assert.equal(launchPinsFile(dir, "Nexus/testnet/hearth"), join(dir, "launch-pins-Nexus_testnet_hearth.json"));
  const file = launchPinsFile(dir, MARKET);
  launchPins(file).add(["b", "a"]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), ["a", "b"]);
  assert.deepEqual(readdirSync(dir), [basename(file)], "no temporary file left");
  for (const bad of ["{not json", '{"a":1}', "[1,2]"]) {
    writeFileSync(file, bad);
    const warnings = [];
    const pins = launchPins(file, (l) => warnings.push(l));
    assert.equal(pins.has("a"), false);
    assert.equal(warnings.length, 1, bad);
  }
});

test("a buyer is told of a genesis no node would run, before paying", async () => {
  const file = (name) => readFileSync(new URL(name, import.meta.url));
  const { buildChildGenesis } = await loadGenesis(file("../vendor/lattice-genesis.wasm"));
  const me = sdk.accountFromPrivateKey(new Uint8Array(32).fill(1)).address;
  const refused = (module, more = {}) => {
    const modules = module ? { [moduleCID(sdk, base64(module))]: base64(module) } : {};
    const spec = chainSpec({ maxBlockSize: 20000, targetBlockTime: 30000, maxStateGrowth: 10000, maxNumberOfTransactionsPerBlock: 100, premineCoin: 21000, moduleCIDs: Object.keys(modules), ...more });
    return genesisRefused(sdk, { path: "Nexus/s1147", value: mintGenesis(buildChildGenesis, { spec, path: "Nexus/s1147", premineTo: me, modules, parentStateCID: GENESIS }).value });
  };
  // Each preset the page offers, with a premine.
  assert.equal(refused(), undefined);
  assert.equal(refused(file("../app/rules/own_keys.wasm")), undefined);
  assert.equal(refused(file("../app/rules/write_once.wasm")), undefined);
  assert.match(refused(Buffer.from("not wasm")), /not a WebAssembly module/);
  assert.match(refused(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0)), /not a Lattice policy/);
  // allocates at 1024, accepts nothing: (memory 2) (alloc → 1024) (validate → 0)
  const no = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 12, 2, 96, 1, 127, 1, 127, 96, 2, 127, 127, 1, 127, 3, 3, 2, 0, 1, 5, 3, 1, 0, 2, 7, 57, 3, 6, ...Buffer.from("memory"), 2, 0, 13, ...Buffer.from("lattice_alloc"), 0, 0, 28, ...Buffer.from("lattice_validate_transaction"), 0, 1, 10, 12, 2, 5, 0, 65, 128, 8, 11, 4, 0, 65, 0, 11]);
  assert.match(refused(no), /refuse the chain's own first transaction/);
  assert.equal(refused(no, { premineCoin: 0 }), undefined, "no premine, no first transaction");
  // lattice-node 7.0.1 runs this one at 1,147 bytes a block, and not at 1,146.
  assert.equal(refused(undefined, { maxBlockSize: 1147 }), undefined);
  assert.match(refused(undefined, { maxBlockSize: 1146 }), /at least 1147 bytes/);
});
