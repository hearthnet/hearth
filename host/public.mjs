// `hearth sell --public`: a seller with no domain of its own is still
// reachable. One local proxy puts the node's public read port and the
// sponsor behind one origin, and a Cloudflare quick tunnel (no account)
// gives that origin an https URL. A seller with a domain at Cloudflare can
// use a tunnel of its own account instead, whose address stays.

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, request } from "node:http";
import { resolve } from "node:path";
import { promisify } from "node:util";

// Hop-by-hop headers (RFC 9110 §7.6.1): about one connection, never forwarded.
const HOP = new Set(["connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade"]);

/** The node's public read port Hearth sets on its own node. */
export const PUBLIC_READ_PORT = 8082;

/**
 * A proxy on 127.0.0.1 (`port`, 0 for any): `/sponsor/…` goes to the
 * sponsor on `sponsorPort` without the prefix, `/hearth/host` is answered
 * here with what `selling()` gives (`{ market, host }`, the seller's address;
 * 503 while undefined), anything else goes to the node's public read port.
 * Resolves to `{ port, close }` once it listens.
 *
 * An offer outlives its host, and nothing on the market says where a host
 * is: by `/hearth/host` a page tells the offers whose host is there now. It
 * is not signed: claiming another's address only makes an absent host look
 * present, never the reverse.
 */
export function startProxy({ port = 0, nodePort, sponsorPort, selling = () => undefined }) {
  const server = createServer((req, res) => {
    const path = req.url ?? "/";
    if (path.split("?")[0] === "/hearth/host") {
      const now = selling();
      req.resume();
      res.writeHead(now ? 200 : 503, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
      return res.end(JSON.stringify(now ?? { error: "not selling yet" }));
    }
    const sponsor = path === "/sponsor" || path.startsWith("/sponsor/") || path.startsWith("/sponsor?");
    const to = sponsor ? sponsorPort : nodePort;
    const rest = sponsor ? path.slice("/sponsor".length) : path;
    // End to end headers only, and none a client could use to pose as another address.
    const named = new Set(String(req.headers.connection ?? "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean));
    // The body's framing always stays, whatever Connection names: the node must see where the body ends.
    const framing = (k) => k === "transfer-encoding" || k === "content-length";
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => framing(k) || (!HOP.has(k) && !named.has(k) && !k.startsWith("proxy-") && !k.startsWith("x-forwarded-") && k !== "forwarded" && k !== "x-real-ip")));
    const forwarded = request({ host: "127.0.0.1", port: to, method: req.method, path: rest.startsWith("/") ? rest : `/${rest}`,
      headers: { ...headers, host: `127.0.0.1:${to}` } }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, Object.fromEntries(Object.entries(answer.headers).filter(([k]) => !HOP.has(k))));
      answer.pipe(res);
      answer.on("error", () => res.destroy());
    });
    forwarded.on("error", () => {
      if (res.headersSent) return res.destroy();   // cut short: never a body with an error tacked on
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end(sponsor ? "the sponsor does not answer" : "the node does not answer");
    });
    res.on("close", () => { if (!res.writableFinished) forwarded.destroy(); });
    req.pipe(forwarded);
  });
  return new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => ok({ port: server.address().port, close: () => server.close() }));
  });
}

/**
 * A quick tunnel from an https URL to 127.0.0.1:`port` (`cloudflared`, the
 * binary at `bin`): resolves to `{ url, child }` once cloudflared prints its
 * URL, which changes each time it starts. Stops when this process exits.
 */
export function startTunnel({ bin, port, timeoutMs = 60_000 }) {
  return whenSaid({ bin, args: ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], timeoutMs, what: "URL",
    ready: (said) => said.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0] });
}

/**
 * The seller's own Cloudflare tunnel to 127.0.0.1:`port`: `url`, which its
 * account routes to the tunnel, by the token in `tokenFile` (never on a
 * command line, which other users can read). Resolves like `startTunnel`,
 * once it is connected; cloudflared then keeps it so.
 */
export function startOwnTunnel({ bin, port, url, tokenFile, timeoutMs = 60_000 }) {
  return whenSaid({ bin, args: ["tunnel", "--no-autoupdate", "run", "--token-file", tokenFile, "--url", `http://127.0.0.1:${port}`], timeoutMs, what: "connection",
    ready: (said) => (/Registered tunnel connection/.test(said) ? url : undefined) });
}

/**
 * The seller's own tunnel as its flags give it, `{ url, tokenFile }`, or
 * undefined for a quick one. An error for half of it, an address that is no
 * https origin, or a file that is not there.
 */
export function ownTunnel({ "public-url": url, "tunnel-token-file": file, ...flags }) {
  if (url === undefined && file === undefined) return undefined;
  if (!url || !file) throw new Error("your own tunnel takes both --public-url (its https address) and --tunnel-token-file (cloudflared tunnel token <name>)");
  if (flags["key-only"] || flags["sponsor-url"]) throw new Error("--public-url makes the node and its sponsor public: leave out --key-only and --sponsor-url");
  let at; try { at = new URL(url); } catch {}
  if (at?.protocol !== "https:" || at.pathname !== "/" || at.search || at.hash || at.username) throw new Error(`--public-url is an https address with no path, like https://host1.example.org, not ${url}`);
  if (!existsSync(file)) throw new Error(`no tunnel token at ${resolve(file)}`);
  return { url: at.origin, tokenFile: resolve(file) };
}

/** Runs cloudflared until `ready(its log)` gives the URL: `{ url, child }`. */
function whenSaid({ bin, args, ready, timeoutMs, what }) {
  const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
  process.on("exit", () => child.kill("SIGTERM"));
  return new Promise((ok, fail) => {
    let said = "";
    const timer = setTimeout(() => { child.kill("SIGTERM"); fail(new Error(`cloudflared gave no ${what} in ${timeoutMs / 1000} s:\n${said.trim().split("\n").slice(-5).join("\n")}`)); }, timeoutMs);
    const read = (chunk) => {
      said += chunk;
      const url = ready(said);
      if (url) {
        clearTimeout(timer);
        child.stdout.off("data", read); child.stderr.off("data", read);
        child.stdout.resume(); child.stderr.resume();   // keep draining its log, or it blocks writing it
        ok({ url, child });
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("error", (e) => { clearTimeout(timer); fail(new Error(`cloudflared: ${e.message}`)); });
    child.once("exit", (code) => { clearTimeout(timer); fail(new Error(`cloudflared exited (${code}) before giving a ${what}:\n${said.trim().split("\n").slice(-5).join("\n")}`)); });
  });
}

/**
 * `startTunnel`, tried again when Cloudflare refuses a quick tunnel for now
 * (it rate-limits them: HTTP 429) or cloudflared fails: waits of `delaysMs`
 * between tries, then the last failure.
 */
export async function openTunnel({ bin, port, log = () => {}, delaysMs = [15_000, 30_000, 60_000, 120_000, 240_000], start = startTunnel }) {
  for (let i = 0; ; i++) {
    try { return await start({ bin, port }); } catch (e) {
      if (i >= delaysMs.length) throw e;
      const why = e.message.match(/status \d+[^\n]*/)?.[0] ?? e.message.split("\n")[0];
      log(`no tunnel yet (${why}): trying again in ${delaysMs[i] / 1000} s`);
      await new Promise((r) => setTimeout(r, delaysMs[i]));
    }
  }
}

const command = (lattice, root) => async (...args) => (await promisify(execFile)(lattice, [...args, "--root", root], { encoding: "utf8" })).stdout;
/** A quick tunnel's address is Hearth's to replace or take back; any other is the operator's. */
const quick = (url) => /^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/?$/.test(url);
const announcedNow = async (run) => { try { return JSON.parse(await run("config", "get", "publicReadURL")) || undefined; } catch { return undefined; } };

/**
 * Has the node at `root` announce `url` as where its chains are read
 * (`publicReadURL`): a page finds a chain's hosts by it, so without it
 * nobody's browser finds what this host serves. A URL the operator set stays.
 * A node takes it when it starts, so one that `runs` already is restarted (a
 * few seconds; whatever keeps it up must start it again after exit 75), or,
 * with `mayRestart` false, left alone and the operator told how. Resolves to
 * the URL announced, or undefined. `run(...args)` is the `lattice` command:
 * never a blocking one, since this process may be what starts the node again.
 */
export async function announce({ lattice, root, url, runs, mayRestart = true, log = () => {}, answers = async () => true, run = command(lattice, root), everyMs = 500, timeoutMs = 60_000 }) {
  const now = await announcedNow(run);
  if (now === url) return url;
  if (now !== undefined && !quick(now)) { log(`the node announces ${now}, as you set it, not the tunnel`); return now; }
  if (runs && !mayRestart) {
    log(`pages can't find what this node hosts until it announces that address: run\n  ${lattice} config set publicReadURL=${url} --root ${root}\nthen restart the node. Do so each time the address changes, or give the node an address of its own that stays.`);
    return undefined;
  }
  await run("config", "set", `publicReadURL=${url}`);
  if (runs) {
    await run("restart");
    for (const end = Date.now() + timeoutMs; !(await answers());) {
      if (Date.now() > end) throw new Error("the node did not come back after it was given its public URL: see its log");
      await new Promise((r) => setTimeout(r, everyMs));
    }
  }
  log(`the node announces ${url}, so pages find the chains it hosts`);
  return url;
}

/** Takes back a quick tunnel's address: the tunnel it named is gone. The node drops it when it next starts. */
export async function unannounce({ lattice, root, run = command(lattice, root) }) {
  if (quick(await announcedNow(run) ?? "")) await run("config", "unset", "publicReadURL");
}
