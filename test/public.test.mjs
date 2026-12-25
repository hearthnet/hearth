// hearth sell --public: the proxy the public reaches through the tunnel, the tunnel's URL, and cloudflared's install.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { announce, openTunnel, ownTunnel, startOwnTunnel, startProxy, startTunnel, unannounce } from "../host/public.mjs";
import { installTools } from "../host/runtime.mjs";

const temp = () => mkdtempSync(join(tmpdir(), "hearth-public-"));
const echo = (name) => new Promise((ok) => {
  const s = createServer((req, res) => { let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => { res.setHeader("X-From", name); res.end(JSON.stringify({ name, method: req.method, url: req.url, body })); }); });
  s.listen(0, "127.0.0.1", () => ok(s));
});

test("the proxy: /sponsor goes to the sponsor without the prefix, the rest to the node", async () => {
  const node = await echo("node"), sponsor = await echo("sponsor");
  const proxy = await startProxy({ nodePort: node.address().port, sponsorPort: sponsor.address().port });
  const at = (p, init) => fetch(`http://127.0.0.1:${proxy.port}${p}`, init);
  try {
    assert.equal((await (await at("/.well-known/lattice.json")).json()).name, "node", "no proof of a domain: there are no url records");
    assert.deepEqual(await (await at("/sponsor/terms")).json(), { name: "sponsor", method: "GET", url: "/terms", body: "" });
    assert.deepEqual(await (await at("/sponsor/work", { method: "POST", body: "{\"a\":1}" })).json(), { name: "sponsor", method: "POST", url: "/work", body: "{\"a\":1}" });
    assert.equal((await (await at("/api/chain/info?chainPath=Nexus")).json()).url, "/api/chain/info?chainPath=Nexus");
    assert.equal((await at("/sponsorship")).headers.get("x-from"), "node", "only the /sponsor path itself is the sponsor's");
    assert.equal((await (await at("/sponsor?x=1")).json()).url, "/?x=1", "a query on the sponsor's root");
    assert.equal((await (await at("/sponsor")).json()).url, "/");
  } finally { proxy.close(); node.close(); sponsor.close(); }
});

test("the proxy says whose offer this host answers for, to any page, only while it sells", async () => {
  const node = await echo("node"); let selling;
  const proxy = await startProxy({ nodePort: node.address().port, sponsorPort: 1, selling: () => selling }), ask = () => fetch(`http://127.0.0.1:${proxy.port}/hearth/host`);
  try {
    assert.equal((await ask()).status, 503, "not selling yet");
    selling = { market: "Nexus/hearth", host: "bafyhost" };
    const r = await ask();
    assert.equal(r.status, 200); assert.equal(r.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await r.json(), selling);
    selling = undefined; assert.equal((await ask()).status, 503, "stopping");
  } finally { proxy.close(); node.close(); }
});

test("the proxy forwards no header a client could pose as another address with, nor hop-by-hop ones", async () => {
  const seen = [];
  const node = await new Promise((ok) => { const s = createServer((req, res) => { seen.push(req.headers); res.setHeader("Connection", "close"); res.end("ok"); }); s.listen(0, "127.0.0.1", () => ok(s)); });
  const proxy = await startProxy({ nodePort: node.address().port, sponsorPort: 1 });
  try {
    await fetch(`http://127.0.0.1:${proxy.port}/api/chain/info`, { headers: { "X-Forwarded-For": "6.6.6.6", Forwarded: "for=6.6.6.6", "X-Real-IP": "6.6.6.6", "Proxy-Authorization": "x", Accept: "application/json" } });
    const h = seen[0];
    for (const k of ["x-forwarded-for", "forwarded", "x-real-ip", "proxy-authorization"]) assert.equal(h[k], undefined, k);
    assert.equal(h.accept, "application/json", "end-to-end headers pass");
    assert.equal(h.host, `127.0.0.1:${node.address().port}`);
  } finally { proxy.close(); node.close(); }
});

test("a body stays framed though Connection names content-length: one request reaches the node, never two", async () => {
  const { connect } = await import("node:net");
  const seen = [];
  const node = await new Promise((ok) => { const s = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { seen.push({ url: req.url, body: b }); res.end("ok"); }); }); s.listen(0, "127.0.0.1", () => ok(s)); });
  const proxy = await startProxy({ nodePort: node.address().port, sponsorPort: 1 });
  try {
    const inner = "GET /smuggled HTTP/1.1\r\nHost: x\r\n\r\n";
    await new Promise((ok) => {
      const c = connect(proxy.port, "127.0.0.1", () => c.write(`GET /api/x HTTP/1.1\r\nHost: x\r\nConnection: content-length\r\nContent-Length: ${inner.length}\r\n\r\n${inner}`));
      c.on("data", () => { c.end(); ok(); });
    });
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(seen.map((x) => x.url), ["/api/x"], "no second request");
    assert.equal(seen[0].body, inner, "the body arrives as the body");
  } finally { proxy.close(); node.close(); }
});

test("the proxy says which side does not answer", async () => {
  const proxy = await startProxy({ nodePort: 1, sponsorPort: 1 });
  try {
    const r = await fetch(`http://127.0.0.1:${proxy.port}/sponsor/terms`);
    assert.equal(r.status, 502);
    assert.match(await r.text(), /sponsor does not answer/);
  } finally { proxy.close(); }
});

test("the tunnel's URL is the one cloudflared prints; one that prints none fails with its last lines", async () => {
  const dir = temp();
  const fake = (name, script) => { const f = join(dir, name); writeFileSync(f, `#!/bin/sh\n${script}\n`); chmodSync(f, 0o755); return f; };
  const { url, child } = await startTunnel({ bin: fake("good", "echo 'INF Requesting new quick Tunnel' >&2; echo 'INF |  https://brave-otter-12.trycloudflare.com  |' >&2; sleep 30"), port: 1 });
  assert.equal(url, "https://brave-otter-12.trycloudflare.com");
  child.kill("SIGTERM");
  await assert.rejects(startTunnel({ bin: fake("bad", "echo 'ERR failed to request quick Tunnel' >&2; exit 1"), port: 1 }), /exited \(1\) before giving a URL:\nERR failed to request quick Tunnel/);
});

test("a pinned tool from its own URL: a bare binary, or a tarball with it at the top, checked against its SHA-256", async () => {
  const bare = Buffer.from("#!/bin/sh\necho bare\n");
  const sha = (b) => createHash("sha256").update(b).digest("hex");
  const pinned = { tun: { version: "1", bins: ["tun"], urls: { "linux-amd64": "https://example.test/tun" }, sha256: { "linux-amd64": sha(bare) } } };
  const fetches = [];
  const fetchImpl = async (u) => { fetches.push(u); return new Response(bare); };
  const home = temp();
  const paths = await installTools({ home, platform: "linux-amd64", fetchImpl, log: () => {}, pinned });
  assert.deepEqual(fetches, ["https://example.test/tun"], "no releases.json for a tool with its own URL");
  assert.equal(readFileSync(paths.tun, "utf8"), bare.toString());
  await assert.rejects(installTools({ home: temp(), platform: "linux-amd64", fetchImpl: async () => new Response("other"), log: () => {}, pinned }), /not the pinned/);
});

test("behind the proxy the sponsor stays on loopback; without one, a public sponsor URL opens every interface", async () => {
  const { sponsorArgs } = await import("../host/sponsor.mjs");
  const base = { node: "http://127.0.0.1:8080", cookieFile: "c", key: "k", port: 8650, market: "Nexus/hearth", storageRate: 1, storageFile: "s", storageBudget: 1, payTo: "p" };
  const host = (o) => { const a = sponsorArgs({ ...base, ...o }); return a[a.indexOf("--host") + 1]; };
  assert.equal(host({ publicURL: "https://x.trycloudflare.com/sponsor", loopback: true }), "127.0.0.1");
  assert.equal(host({ publicURL: "https://host.example/sponsor" }), "0.0.0.0");
  assert.equal(host({}), "127.0.0.1");
});

test("a quick tunnel Cloudflare refuses for now is tried again, then the last failure stands", async () => {
  let n = 0; const said = [];
  const start = async () => { if (++n < 3) throw new Error("cloudflared exited (1) before giving a URL:\nquick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed"); return { url: "https://ok.trycloudflare.com" }; };
  assert.deepEqual(await openTunnel({ start, delaysMs: [1, 1, 1], log: (l) => said.push(l) }), { url: "https://ok.trycloudflare.com" });
  assert.equal(n, 3);
  assert.match(said[0], /no tunnel yet \(status 429: \[10000\] Tunnelstore request failed\): trying again in 0.001 s/);
  n = 0;
  await assert.rejects(openTunnel({ start: async () => { n++; throw new Error("boom"); }, delaysMs: [1, 1] }), /boom/);
  assert.equal(n, 3, "the first try and one per wait");
});

/** A `lattice` command over a config held here (never `lattice.json`: `config set` writes elsewhere), and what it was asked. */
function latticeOf(config = {}) {
  const asked = [];
  return { asked, config, run: async (...args) => {
    asked.push(args.join(" "));
    const [, how, what] = args;
    if (how === "get") { if (config[what] === undefined) throw new Error("not set"); return `${JSON.stringify(config[what])}\n`; }
    if (how === "set") { const at = what.indexOf("="); config[what.slice(0, at)] = what.slice(at + 1); }
    if (how === "unset") delete config[what];
    return "";
  } };
}
const A = "https://a.trycloudflare.com", B = "https://b.trycloudflare.com";

test("a node about to start is told the tunnel's address; one that runs restarts for each new one", async () => {
  const l = latticeOf();
  assert.equal(await announce({ url: A, runs: false, run: l.run }), A);
  assert.deepEqual(l.asked, ["config get publicReadURL", `config set publicReadURL=${A}`], "no restart");
  l.asked.length = 0;
  let down = 3;
  assert.equal(await announce({ url: B, runs: true, run: l.run, answers: async () => down-- <= 0, everyMs: 1 }), B);
  assert.deepEqual(l.asked, ["config get publicReadURL", `config set publicReadURL=${B}`, "restart"], "the last tunnel's address is replaced");
  assert.ok(down < 0, "it waited for the node");
  l.asked.length = 0;
  await announce({ url: B, runs: true, run: l.run }); assert.deepEqual(l.asked, ["config get publicReadURL"], "nothing to change");
  await unannounce({ run: l.run }); assert.equal(l.config.publicReadURL, undefined);
  await assert.rejects(announce({ url: A, runs: true, run: l.run, answers: async () => false, everyMs: 1, timeoutMs: 5 }), /did not come back/);
});

test("an address the operator announces is left alone", async () => {
  const MINE = "https://reads.example.org", l = latticeOf({ publicReadURL: MINE });
  assert.equal(await announce({ url: A, runs: true, run: l.run }), MINE);
  await unannounce({ run: l.run });
  assert.equal(l.config.publicReadURL, MINE); assert.deepEqual(l.asked, ["config get publicReadURL", "config get publicReadURL"]);
});

test("a node of the operator's own is never restarted: they are told what to run", async () => {
  const l = latticeOf(), said = [];
  assert.equal(await announce({ lattice: "lattice", root: "/their/node", url: A, runs: true, mayRestart: false, run: l.run, log: (line) => said.push(line) }), undefined);
  assert.deepEqual(l.asked, ["config get publicReadURL"]);
  assert.match(said[0], /lattice config set publicReadURL=https:\/\/a\.trycloudflare\.com --root \/their\/node\nthen restart/);
});

test("a node this process runs restarts for its address while this process waits for it", async () => {
  const { runManagedNode } = await import("../host/runtime.mjs");
  const home = temp(), dir = temp(), lattice = join(dir, "lattice");
  // `up` answers as a node does until told to restart (exit 75); `restart` returns once it is up again.
  writeFileSync(lattice, `#!${process.execPath}
const fs = require("node:fs"), http = require("node:http"), a = process.argv.slice(2), root = a[a.indexOf("--root") + 1], at = (f) => root + "/" + f;
const pid = () => { try { return fs.readFileSync(at("pid"), "utf8"); } catch { return ""; } };
if (a[0] === "init") fs.writeFileSync(at("lattice.json"), "{}");
else if (a[0] === "config") { if (a[1] === "get") process.exit(1); fs.appendFileSync(at("set"), a[2]); }
else if (a[0] === "restart") { const was = pid(); process.kill(was, "SIGUSR2"); const end = Date.now() + 10000; const t = setInterval(() => { if (pid() !== was) process.exit(0); if (Date.now() > end) { console.error("not started again"); process.exit(1); } }, 50); }
else { process.on("SIGUSR2", () => process.exit(75)); fs.mkdirSync(at("chains/Nexus"), { recursive: true }); fs.writeFileSync(at("chains/Nexus/.cookie"), "c");
  http.createServer((q, s) => { s.statusCode = 401; s.end("this requires the node's cookie"); }).listen(JSON.parse(fs.readFileSync(at("lattice.json"))).rpc, "127.0.0.1", () => fs.writeFileSync(at("pid"), String(process.pid))); }
`); chmodSync(lattice, 0o755);
  const node = await runManagedNode({ home, lattice, log: () => {}, pollMs: 50 });
  try { assert.equal(await announce({ lattice, root: node.root, url: A, runs: true, everyMs: 20 }), A); assert.ok(node.running()); } finally { node.stop(); }
});

test("a tunnel of the seller's own: its address once connected, its token never on the command line", async () => {
  const dir = temp(), bin = join(dir, "cloudflared"), token = join(dir, "token"), args = join(dir, "args");
  writeFileSync(token, "secret-token\n");
  writeFileSync(bin, `#!/bin/sh\necho "$@" > ${args}\necho 'INF Starting tunnel' >&2; sleep 0.2; echo 'INF Registered tunnel connection connIndex=0' >&2; sleep 30\n`); chmodSync(bin, 0o755);
  const own = ownTunnel({ "public-url": "https://host1.example.org/", "tunnel-token-file": token });
  assert.deepEqual(own, { url: "https://host1.example.org", tokenFile: token });
  const { url, child } = await startOwnTunnel({ bin, port: 7, ...own });
  child.kill("SIGTERM");
  assert.equal(url, "https://host1.example.org");
  assert.equal(readFileSync(args, "utf8").trim(), `tunnel --no-autoupdate run --token-file ${token} --url http://127.0.0.1:7`);
  writeFileSync(bin, "#!/bin/sh\necho 'ERR Unauthorized: Invalid tunnel secret' >&2; exit 1\n");
  await assert.rejects(startOwnTunnel({ bin, port: 7, ...own }), /exited \(1\) before giving a connection:\nERR Unauthorized/);
});

test("the flags of a tunnel of the seller's own go together", () => {
  const token = join(temp(), "token"); writeFileSync(token, "t");
  const at = (flags) => () => ownTunnel({ "public-url": "https://h.example.org", "tunnel-token-file": token, ...flags });
  assert.equal(ownTunnel({}), undefined);
  assert.throws(at({ "tunnel-token-file": undefined }), /takes both/);
  assert.throws(at({ "public-url": undefined }), /takes both/);
  for (const bad of ["http://h.example.org", "h.example.org", "https://h.example.org/sponsor"]) assert.throws(at({ "public-url": bad }), /https address with no path/);
  assert.throws(at({ "tunnel-token-file": `${token}.none` }), /no tunnel token at/);
  assert.throws(at({ "key-only": true }), /leave out/);
});

test("the seller's own address takes the place of a quick tunnel's, and is then kept without a restart", async () => {
  const MINE = "https://host1.example.org", l = latticeOf({ publicReadURL: A }), said = [];
  assert.equal(await announce({ url: MINE, runs: true, run: l.run }), MINE);
  l.asked.length = 0;
  assert.equal(await announce({ url: MINE, runs: true, run: l.run, log: (s) => said.push(s) }), MINE);
  assert.deepEqual([l.asked, said], [["config get publicReadURL"], []]);
});
