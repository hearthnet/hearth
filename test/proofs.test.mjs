// The proofs of a chain's work, as a node serves them (GET /api/headers) and
// the page checks them (client/market.mjs): from blocks minted with the
// vendored builder, whose proofs are real ones for their paths.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as sdk from "../vendor/lattice-sdk.js";
import { reader } from "../client/market.mjs";
import { parseOrderValue } from "../client/records.mjs";
import { mint } from "./minted.mjs";

const PATH = "Nexus/testnet/app", G = mint(PATH), OTHER = mint("Nexus/testnet/other", { timestamp: 1_800_000_009_000 });
const parts = (g) => { const v = parseOrderValue(g.value), volume = sdk.decodeVolumeArchive(g.cid, Buffer.from(v.volumes[g.cid], "base64")); return { cid: g.cid, bytes: volume.entries.find((e) => e.cid === g.cid).bytes, archive: Buffer.from(v.volumes[g.cid], "base64"), proofs: v.proofs }; };
const own = parts(G), other = parts(OTHER), b64 = (b) => Buffer.from(b).toString("base64");

/** Reads the chain from a node whose headers route answers `headers` (a page, or a status). */
async function read(headers) {
  const asked = [];
  const fetchImpl = async (input) => {
    const url = new URL(input); asked.push(url.pathname);
    if (url.pathname === "/api/block/latest") return Response.json({ hash: own.cid });
    if (url.pathname === "/api/headers") return typeof headers === "number" ? new Response("", { status: headers }) : Response.json({ headers });
    if (url.pathname.startsWith("/volumes/")) return new Response(own.archive, { headers: { "content-type": sdk.VOLUME_ARCHIVE_MEDIA_TYPE } });
    return new Response("", { status: 404 });
  };
  const r = reader(sdk, "http://127.0.0.1:1", { fetchImpl }), blocks = await r.recentBlocks(PATH, { max: 5 });
  return { proven: blocks.proven, hashes: blocks.map((b) => b.hash), asked, again: async () => { asked.length = 0; await r.recentBlocks(PATH, { max: 5 }); return asked; } };
}

test("a block is proven by a proof of its own work, checked here", async () => {
  const page = [{ hash: own.cid, block: b64(own.bytes), proofs: own.proofs }], got = await read(page);
  assert.deepEqual([got.proven, got.hashes], [true, [own.cid]]);
  assert.ok(!got.asked.some((p) => p.startsWith("/volumes/")), "nothing more to fetch");
  assert.equal((await read([{ ...page[0], proofs: ["AAAA", ...own.proofs] }])).proven, true, "one good proof is enough");
});

test("no proof, a broken one, or another block's proves nothing, and the block is still read", async () => {
  const torn = Buffer.from(own.proofs[0], "base64"); torn[torn.length - 1] ^= 1;
  for (const proofs of [[], undefined, ["AAAA"], ["%"], other.proofs, [b64(torn)]]) {
    const got = await read([{ hash: own.cid, block: b64(own.bytes), proofs }]);
    assert.deepEqual([got.proven, got.hashes], [false, [own.cid]]);
  }
});

test("a node that serves no headers, or other blocks', is read as before, unproven", async () => {
  for (const headers of [404, [], [{ hash: other.cid, block: b64(other.bytes), proofs: other.proofs }], [{ hash: own.cid, block: b64(other.bytes), proofs: other.proofs }]]) {
    const got = await read(headers);
    assert.deepEqual([got.proven, got.hashes], [false, [own.cid]]);
    assert.ok(got.asked.some((p) => p.startsWith("/volumes/")));
  }
  assert.ok(!(await (await read(404)).again()).includes("/api/headers"), "not asked again and again");
});
