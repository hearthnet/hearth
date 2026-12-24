// The node Hearth runs for a seller who runs none: pinned releases of the
// node and the sponsor, downloaded once into ~/.hearth/bin and checked
// against the SHA-256 below, and a node in ~/.hearth/node that runs while a
// hearth command does.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

/** Where each tool's release tarball is: a URL template with {version} and {platform}. */
export const RELEASES_URL = "https://lattice.build/releases.json";

/**
 * The releases Hearth runs, and the binaries it takes from each: from
 * RELEASES_URL's template (in `<tool>-<version>-<platform>/bin/`), or from
 * `urls` (a tarball holding the binary at its top, or the binary itself).
 */
export const PINNED = {
  "lattice-node": {
    version: "7.0.1",
    bins: ["lattice", "lattice-node"],
    sha256: {
      "macos-arm64": "c7191e5e77aef44baf0718357afe8f22108da01b4b3e61f2431fc1f00437b46a",
      "linux-amd64": "e880092900b16f7217cf58657df5c349aabbc82a614ab93e7f2b6b454c7844d9",
    },
  },
  "lattice-sponsor": {
    version: "1.0.0",
    bins: ["lattice-sponsor"],
    sha256: {
      "macos-arm64": "e6e044eda166284f91cffcf856dcbe639b1700b6cc452eda8549fb93558b979b",
      "linux-amd64": "d726ab95b3ba55dbc9bf4f49cf11a2a0af31ee8ca6235273b718f75972fa9587",
    },
  },
};

/** Cloudflare's tunnel client, for `hearth sell --public` only (installed then). */
export const TUNNEL = {
  cloudflared: {
    version: "2026.10.7",
    bins: ["cloudflared"],
    urls: {
      "macos-arm64": "https://github.com/cloudflare/cloudflared/releases/download/2026.10.7/cloudflared-darwin-arm64.tgz",
      "linux-amd64": "https://github.com/cloudflare/cloudflared/releases/download/2026.10.7/cloudflared-linux-amd64",
    },
    sha256: {
      "macos-arm64": "3586ccf397e98e5f437e60e7c307ca6ac463e110580503af8bb8e6f9ebf831bd",
      "linux-amd64": "1f99fb518b83dec2ba8d870a7cc991d82a77e6196295a3d2754ba17ab9f91872",
    },
  },
};

export const hearthHome = (home) => join(home, ".hearth");
/** The root of the node Hearth runs. */
export const managedRoot = (home) => join(hearthHome(home), "node");

/** The release platform this machine runs, or undefined when there is none. */
export function platformName(platform = process.platform, arch = process.arch) {
  if (platform === "darwin" && arch === "arm64") return "macos-arm64";
  if (platform === "linux" && arch === "x64") return "linux-amd64";
  return undefined;
}

/**
 * The pinned binaries' paths ({ lattice, "lattice-node", "lattice-sponsor" }),
 * each release downloaded the first time and refused unless its SHA-256 is
 * the pinned one. A release lands whole (one rename) or not at all.
 */
export async function installTools({ home, platform = platformName(), fetchImpl = (...a) => fetch(...a), log = console.log, pinned = PINNED }) {
  if (!platform) throw new Error(`there is no prebuilt node for ${process.platform} ${process.arch}: run one yourself and give --root (or --node with --token-file)`);
  const bin = join(hearthHome(home), "bin");
  const paths = {};
  let urls;
  for (const [tool, { version, bins, sha256, urls: own }] of Object.entries(pinned)) {
    const dir = join(bin, `${tool}-${version}`);
    const whole = () => bins.every((b) => existsSync(join(dir, b)));
    if (!whole()) {
      if (!own && !urls) {
        const res = await fetchImpl(RELEASES_URL);
        if (!res.ok) throw new Error(`${RELEASES_URL}: HTTP ${res.status}`);
        urls = await res.json();
      }
      const url = own ? String(own[platform] ?? "") : String(urls[tool] ?? "").replaceAll("{version}", version).replaceAll("{platform}", platform);
      if (!url.startsWith("https://")) throw new Error(`${RELEASES_URL} gives no download for ${tool}`);
      log(`downloading ${tool} ${version} (${platform}), once, into ${bin}`);
      const res = await fetchImpl(url);
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      const body = Buffer.from(await res.arrayBuffer());
      const got = createHash("sha256").update(body).digest("hex");
      if (got !== sha256[platform]) throw new Error(`${url} has SHA-256 ${got}, not the pinned ${sha256[platform]}: not installed`);
      mkdirSync(bin, { recursive: true });
      // Downloads an interrupted run left behind.
      for (const old of readdirSync(bin).filter((n) => n.startsWith(".download-"))) {
        if (Date.now() - statSync(join(bin, old)).mtimeMs > 3_600_000) rmSync(join(bin, old), { recursive: true, force: true });
      }
      const tmp = mkdtempSync(join(bin, ".download-"));
      try {
        const staged = join(tmp, "staged");
        mkdirSync(staged);
        const tarball = !own || url.endsWith(".tgz") || url.endsWith(".tar.gz");
        if (tarball) {
          writeFileSync(join(tmp, "release.tar.gz"), body);
          try { execFileSync("tar", ["-xzf", join(tmp, "release.tar.gz"), "-C", tmp], { stdio: "ignore" }); }
          catch (e) { throw new Error(`could not unpack ${tool} with tar (${e.code ?? `exit ${e.status}`}): install tar and gzip`); }
        }
        for (const b of bins) {
          if (!tarball) writeFileSync(join(staged, b), body);
          else renameSync(own ? join(tmp, b) : join(tmp, `${tool}-${version}-${platform}`, "bin", b), join(staged, b));
          chmodSync(join(staged, b), 0o755);
        }
        // Another hearth command may have installed it meanwhile: theirs stands.
        try { renameSync(staged, dir); } catch (e) { if (!whole()) throw e; }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
    for (const b of bins) paths[b] = join(dir, b);
  }
  return paths;
}

/** The root of the node Hearth runs, made the first time (`lattice init`). */
export async function initManagedNode({ home, lattice, free = freePort }) {
  const root = managedRoot(home), config = join(root, "lattice.json");
  mkdirSync(root, { recursive: true });
  if (!existsSync(config)) {
    execFileSync(lattice, ["init", "--root", root], { stdio: "ignore" });
    // Beside another node on this machine, the usual ports are taken.
    const made = JSON.parse(readFileSync(config, "utf8")), listen = await free(made.listen ?? 4001), rpc = await free(made.rpc ?? 8080);
    if (listen !== made.listen || rpc !== made.rpc) writeFileSync(config, `${JSON.stringify({ ...made, listen, rpc }, null, 2)}\n`);
  }
  return root;
}

/** Whether something listens on `port`, on every interface or on loopback alone (a bind to one can succeed beside the other). */
async function taken(port) {
  for (const host of ["127.0.0.1", "0.0.0.0", "::1", "::"]) {
    const code = await new Promise((ok) => { const s = createServer(); s.once("error", (e) => ok(e.code)); s.listen({ port, host, ipv6Only: host.includes(":") }, () => s.close(() => ok())); });
    if (code === "EADDRINUSE") return true;   // others: this machine has no such address, say
  }
  return false;
}

/** The first port nothing listens on, of `port` and every tenth after it. */
export async function freePort(port) {
  for (let p = port; p < port + 200; p += 10) if (!(await taken(p))) return p;
  throw new Error(`no free port from ${port} to ${port + 190}`);
}

/**
 * Whether a node runs at `root`: its cookie is there (a cookie outlives a
 * crash) and its operator port answers as a node does without the cookie.
 */
export async function nodeAnswers(root, fetchImpl = (...a) => fetch(...a)) {
  if (!existsSync(join(root, "chains/Nexus/.cookie"))) return false;
  let port = 8080;
  try { port = JSON.parse(readFileSync(join(root, "lattice.json"), "utf8")).rpc ?? port; } catch {}
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(2_000) });
    return res.status === 401 && /requires the node's cookie/.test(await res.text());
  } catch { return false; }
}

const tail = (file) => { try { return readFileSync(file, "utf8").trimEnd().split("\n").slice(-5).join("\n"); } catch { return ""; } };

// The nodes this process runs: stopped when it exits, or dies of a signal
// nothing else here handles (Ctrl-C reaches them anyway, in its process group).
// `watchExit` alone makes such a signal a normal exit, which ends a tunnel too.
const owned = new Set();
let watching = false;
export function watchExit() {
  if (watching) return;
  watching = true;
  process.on("exit", () => { for (const stop of owned) stop(); });
  for (const [signal, n] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]]) {
    process.on(signal, () => {
      for (const stop of owned) stop();
      if (process.listenerCount(signal) === 1) process.exit(128 + n);
    });
  }
}

/**
 * The node Hearth runs, at `managedRoot(home)`: the one already running there
 * (another hearth command's: `owned` false), else one this process starts and
 * runs as its child until `stop()` or this process ends (`lattice up` exits
 * 75 to be started again). Resolves once it answers.
 */
export async function runManagedNode({ home, lattice, log = console.log, timeoutMs = 180_000, pollMs = 500 }) {
  const root = await initManagedNode({ home, lattice });
  if (await nodeAnswers(root)) return { root, stop: () => {}, owned: false, running: () => false };
  const logFile = join(root, "node.log");
  let child, exited, stopping = false;
  const start = () => {
    const out = openSync(logFile, "a");
    exited = undefined;
    child = spawn(lattice, ["up", "--root", root], { stdio: ["ignore", out, out] });
    closeSync(out);
    child.on("exit", (code) => {
      exited = code ?? 1;
      if (code === 75 && !stopping) start();
    });
  };
  const stop = () => { stopping = true; owned.delete(stop); child?.kill("SIGTERM"); };
  watchExit();
  owned.add(stop);
  start();
  log(`started the node in ${root} (its log: ${logFile}); it stops when this command does`);
  // Its process is up, or being started again after exit 75.
  const running = () => !stopping && exited === undefined;
  for (const end = Date.now() + timeoutMs; Date.now() < end;) {
    if (await nodeAnswers(root)) return { root, stop, owned: true, running };
    if (exited !== undefined && exited !== 75) break;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  stop();
  // The node says to wipe it, but it may hold a buyer's only copy of a chain still paid for.
  if (/node store is incompatible/.test(tail(logFile))) {
    throw new Error(`the chains in ${join(root, "chains")} were kept by an older Lattice node, and this version of Hearth can't read them. If buyers still have paid time with you, go on with the Hearth you had (npx github:hearthnet/hearth#v3.2.0 sell) until it ends. `
      + `Then move that folder somewhere safe and run this again: the node starts afresh, with the same keys.`);
  }
  throw new Error(`the node in ${root} did not start; the end of ${logFile}:\n${tail(logFile)}`);
}

/**
 * The node `hearth sell` sells from, kept up for as long as it sells: checked
 * every `everyMs`, and started again (by this process) whenever it stops
 * answering: it crashed, or the command that started it ended. A node this
 * process runs is left alone while its process is up (busy, or restarting).
 * `stop()` ends both, and so does this process ending.
 */
export async function keepManagedNode({ home, lattice, log = console.log, everyMs = 5_000 }) {
  let current = await runManagedNode({ home, lattice, log });
  const { root } = current;
  let busy = false, stopped = false;
  const timer = setInterval(async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      if (!current.running() && !(await nodeAnswers(root)) && !stopped) {
        log(`the node in ${root} stopped answering: starting it again`);
        current = await runManagedNode({ home, lattice, log });
        if (stopped) current.stop();
      }
    } catch (e) { log(e.message); } finally { busy = false; }
  }, everyMs);
  timer.unref();
  const stop = () => { stopped = true; owned.delete(stop); clearInterval(timer); current.stop(); };
  owned.add(stop);
  return { root, stop };
}
