// Which offers' hosts the web app hears from (app/answering.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as sdk from "../vendor/lattice-sdk.js";
import { answeringHosts } from "../app/answering.mjs";

const MARKET = "Nexus/hearth", GENESIS = "bafygenesis", at = (n) => `https://${n}.example.org`;
/** A network: node → `{ lists, host, genesis, height, market, hangs }`. */
const network = (nodes, asked = []) => async (input, init) => {
  const url = new URL(input), node = nodes[url.hostname.split(".")[0]];
  asked.push(url.href);
  if (!node) throw new TypeError("no such host");
  if (node.hangs) return new Promise((_, no) => { const held = setTimeout(() => {}, 10_000); init.signal.addEventListener("abort", () => { clearTimeout(held); no(init.signal.reason); }); });
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  if (url.pathname === "/api/chain/endpoints") return json({ chainPath: MARKET.split("/"), endpoints: (node.lists ?? []).map((n) => (n.includes(":") ? n : at(n))), submitEndpoints: [] });
  if (url.pathname === "/hearth/host") return node.host ? json({ market: node.market ?? MARKET, host: node.host }) : json({}, 404);
  return json({ genesisHash: node.genesis ?? GENESIS, height: String(node.height ?? 100) });
};
const heard = async (nodes, o = {}) => [...await answeringHosts(sdk, { entry: at("entry"), market: MARKET, genesis: GENESIS, height: 100n, fetchImpl: network(nodes, o.asked), timeoutMs: 100, ...o })].sort();

test("a host no single node lists with the others is found through those that are", async () => {
  assert.deepEqual(await heard({ entry: { lists: ["a", "plain"] }, a: { host: "A", lists: ["a", "b"] }, plain: { lists: ["c"] }, b: { host: "B", lists: ["a"] }, c: { host: "C" } }), ["A", "B", "C"]);
});

test("a host that is gone, silent, stuck, or on another market or chain is not heard, and holds up no other", async () => {
  assert.deepEqual(await heard({ entry: { lists: ["gone", "hangs", "stuck", "other", "fork", "a"] }, hangs: { hangs: true, host: "H" }, stuck: { host: "S", height: 79 }, other: { host: "O", market: "Nexus/else" }, fork: { host: "F", genesis: "bafyother" }, a: { host: "A", height: 80 } }), ["A"]);
});

test("nobody listed, or an entry that is down: no hosts, and no error", async () => {
  assert.deepEqual(await heard({ entry: {} }), []); assert.deepEqual(await heard({}), []);
});

test("only public https nodes are asked, and no more than the most", async () => {
  const asked = [], many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`n${i}`, { host: `N${i}`, lists: [`n${i + 1}`, `n${i + 2}`] }]));
  assert.equal((await heard({ entry: { lists: ["n0", "http://10.0.0.1:80", "https://192.168.1.1", "https://localhost"] }, ...many }, { asked, most: 10 })).length, 10);
  assert.ok(asked.every((u) => u.includes(".example.org")), asked.join());
});
