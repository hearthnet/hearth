// The "Use it" snippet the web app shows after launch (app/snippet.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { snippet } from "../app/snippet.mjs";

const genesis = "bafyreicbllerm4n3yyknvd7hbwwmwtf27qubbihgp7umj6fzf7cr32zeua";
const use = { sdkURL: "https://cdn.example/sdk@1.2.3/browser.js", chain: "Nexus/testnet/rsvp", genesis, entry: "https://entry.example", nodes: ["https://host.example", "https://other.example"], sponsors: ["https://a.example/sponsor", "https://b.example/sponsor"] };

test("the snippet is a whole page: it loads the pinned SDK, connects to this chain, writes once and reads it back", () => {
  const page = snippet(use);
  assert.match(page, /^<!doctype html>\n<script type="module">/);
  assert.ok(page.includes('import { connect, EndpointResolver, NodeClient } from "https://cdn.example/sdk@1.2.3/browser.js";'));
  assert.ok(page.includes('const chain = "Nexus/testnet/rsvp"') && page.includes(`info.genesisHash === "${genesis}"`));
  assert.ok(page.includes('sponsors: ["https://a.example/sponsor","https://b.example/sponsor"]'));
  assert.equal(page.match(/db\.set\(/g).length, 1);
  assert.equal(page.match(/db\.get\(/g).length, 1);
  assert.ok(page.trimEnd().endsWith("</script>"));
});

// The page itself, run over a stand-in SDK: `up` maps the nodes that answer to
// the genesis they serve, `listed` is who the network says serves the chain.
let runs = 0;
async function run(page, { up, listed, readOnly }) {
  const at = `run${runs++}`, asked = [];
  globalThis[at] = { up, asked, listed, readOnly };
  const sdk = `const t = globalThis.${at};
    export class NodeClient { constructor(url, path) { this.url = url; this.path = path; } async chainInfo() { if (!(this.url in t.up)) throw new Error("down"); return { genesisHash: t.up[this.url], acceptsSubmit: !t.readOnly?.includes(this.url) }; } }
    export class EndpointResolver { constructor(root) { this.root = root; } async resolve(path) { t.asked.push([this.root.url, path.join("/")]); if (!t.listed) throw new Error("down"); return t.listed.map((url) => ({ url })); } }
    export const connect = async (options) => { t.options = options; const kept = {}; return { address: "me", set: async (k, v) => { kept[k] = v; }, get: async (k) => kept[k] }; };`;
  const script = page({ sdkURL: `data:text/javascript,${encodeURIComponent(sdk)}` }).match(/<script type="module">([^]*)<\/script>/)[1];
  globalThis.document = { body: {} };
  await import(`data:text/javascript,${encodeURIComponent(script)}`);
  return { ...globalThis[at].options, asked, shown: globalThis.document.body.textContent };
}
const [A, B, C] = ["https://host.example", "https://other.example", "https://moved.example"];
const one = (more) => snippet({ ...use, nodes: [A], ...more }), two = (more) => snippet({ ...use, ...more });

test("while the hosts answer where they were, the page reads from them and asks nobody else", async () => {
  const alone = await run(one, { up: { [A]: genesis, [C]: genesis }, listed: [C] });
  assert.deepEqual([alone.node, alone.minAgree, alone.asked, alone.shown], [[A], 1, [], "Hello from my page"]);
  const both = await run(two, { up: { [A]: genesis, [B]: genesis }, listed: [C] });
  assert.deepEqual([both.node, both.minAgree, both.asked], [[A, B], 2, []]);
});

test("a host that moved is found again through the network; one serving another chain is not taken for it", async () => {
  const moved = await run(one, { up: { [B]: "another genesis", [C]: genesis }, listed: [B, C] });
  assert.deepEqual([moved.node, moved.asked], [[C], [["https://entry.example", "Nexus/testnet/rsvp"]]]);
  const reused = await run(one, { up: { [A]: "another genesis", [C]: genesis }, listed: [C] });
  assert.deepEqual(reused.node, [C]);
});

test("with two hosts, one that moved is looked up, and one node alone is never enough", async () => {
  const moved = await run(two, { up: { [B]: genesis, [C]: genesis }, listed: [B, C] });
  assert.deepEqual([moved.node, moved.minAgree], [[B, C], 2]);
  await assert.rejects(run(two, { up: { [B]: genesis }, listed: [B] }), /Too few of this app's hosts answer/);
  await assert.rejects(run(one, { up: {}, listed: undefined }), /Too few of this app's hosts answer/);
});

test("writes go to a node that takes them, whoever is listed first", async () => {
  const D = "https://second.example";
  assert.deepEqual((await run(two, { up: { [B]: genesis, [C]: genesis }, readOnly: [B], listed: [C] })).node, [C, B]);
  assert.deepEqual((await run(one, { up: { [D]: genesis, [C]: genesis }, readOnly: [D], listed: [D, C] })).node, [C]);
});

test("while one of two hosts answers, only one looked up joins it: strangers alone never agree", async () => {
  const D = "https://second.example";
  assert.deepEqual((await run(two, { up: { [B]: genesis, [C]: genesis, [D]: genesis }, listed: [C, D] })).node, [B, C]);
});

test("the snippet still runs, on its hosts only, without the line that calls lookup()", async () => {
  const only = (more) => one(more).replace(/\n[^\n]*await lookup\(\)[^\n]*/, "");
  assert.deepEqual((await run(only, { up: { [A]: genesis } })).node, [A]);
  await assert.rejects(run(only, { up: { [C]: genesis }, listed: [C] }), /Too few/);
});

test("with one host's node, the snippet says its reads trust one node", () => {
  assert.ok(one().includes("Reads trust one node") && !two().includes("Reads trust one node"));
});

test("the page is pinned to no block: past 2,000 blocks from one, the SDK would refuse every read", async () => {
  const options = await run(one, { up: { [A]: genesis } });
  assert.ok(!("genesis" in options) && !("checkpoint" in options));
});

test("under the own-keys rules the snippet writes a key ending in the writer's address", () => {
  assert.ok(snippet({ ...use, ownKeys: true }).includes("const key = `hello/${db.address}`;"));
  assert.ok(snippet(use).includes("const key = `hello/${Date.now()}`;"));
});

test("a hostile node or sponsor URL can't close the snippet's script or add markup", () => {
  const evil = "https://x.example/</script><script>alert(1)</script>&amp;";
  const page = snippet({ ...use, nodes: [evil], sponsors: [evil], entry: evil, chain: "Nexus/testnet/<b>" });
  assert.equal(page.match(/<\/script>/g).length, 1, "only the snippet's own closing tag");
  assert.equal(page.match(/<script/g).length, 1);
  // The escapes read back as the same strings.
  const json = page.match(/const known = (.*);\n/)[1];
  assert.ok(!/[<>&]/.test(json));
  assert.deepEqual(JSON.parse(json), [evil]);
});

test("with no sponsor, the snippet names none and says the writing key pays the fee", () => {
  const { sponsors, ...noSponsors } = use;
  const page = snippet(noSponsors);
  assert.ok(sponsors.length && !page.includes('sponsors: ["'));
  assert.ok(page.includes("Writes pay their fee in this chain's coin, from the writing key"));
});
