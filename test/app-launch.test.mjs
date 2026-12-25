// The web app's launch transaction (app/launch.mjs) is one the v4 market's
// policy (chain/policy-v4.wasm, the module a market runs) accepts, at one
// host or several, and never pays twice or on terms the buyer was not shown.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as sdk from "../vendor/lattice-sdk.js";
import { context, validate } from "../policy/test/host.mjs";
import { LANDING, launchAttempt, launchBody, launchCheck, offersFor, pick, renewalStanding, standing } from "../app/launch.mjs";
import { formatLease, formatTerms, leaseKey, parseLease, parseTerms } from "../client/leases.mjs";
import { mint } from "./minted.mjs";

const policy = new WebAssembly.Module(readFileSync(new URL("../chain/policy-v4.wasm", import.meta.url)));
const MARKET = "Nexus/testnet/hearth", APP = "Nexus/testnet/my-app", AT = 100n;
const who = (n) => sdk.accountFromPrivateKey(new Uint8Array(32).fill(n)).address;
const BUYER = who(1), HOST_A = who(2), HOST_B = who(3), OTHER = who(4);
const terms = (price, more = {}) => formatTerms({ price, period: 1440n, throughput: 200000n, storage: 1000000n, hashrate: 1000n, sells: "new", under: ["Nexus", "Nexus/testnet"], ...more });
const G = mint(APP), A = { host: HOST_A, terms: terms(10n) }, B = { host: HOST_B, terms: terms(20n) };
const lease = (o = {}) => { const l = { host: HOST_A, path: APP, genesis: G.cid, until: 500n, buyer: BUYER, hashrate: 1000n, throughput: 16667n, storage: 1000000n, ...o }; return { ...l, key: leaseKey(l.host, l.path), text: formatLease(l), live: l.until > AT + 1n }; };
const market = ({ leases = [], offers = [A, B], height = AT } = {}) => ({ height, leases, offers: new Map(offers.map((o) => [o.host, o.terms])), genesis: async () => undefined });
const launch = (chosen, o = {}) => launchBody(sdk, { m: market(), chosen, payer: BUYER, nonce: 4n, path: APP, value: G.value, periods: 7n, chainPath: MARKET.split("/"), fee: 1n, ...o });
const accepted = ({ body }, height = AT + 1n) => validate(context(sdk.encodeTransactionBody(body).bytes, { path: MARKET.split("/"), height }), policy);

test("the market accepts a launch at one host, or two in one transaction whichever was picked first, landing now or late", async () => {
  for (const chosen of [[A], [A, B], [B, A]]) {
    const sent = await launch(chosen);
    assert.ok(accepted(sent)); assert.ok(accepted(sent, AT + 500n));
    assert.deepEqual(sent.body.accountActions.slice(1).map((x) => [x.owner, x.delta]).sort(), chosen.map((c) => [c.host, c === A ? 70n : 140n]).sort());
    assert.deepEqual(sent.keys, chosen.map((c) => leaseKey(c.host, APP)).sort());
    const written = parseLease(sent.body.actions.find((a) => a.key === sent.keys[0]).newValue);
    assert.deepEqual(written, { genesis: G.cid, until: AT + 1n + 7n * 1440n, buyer: BUYER, hashrate: 1000n, throughput: 16667n, storage: 1000000n }, "the promise is the one shown");
    assert.equal(sent.until, written.until);
  }
  await assert.rejects(launch([A, A]), /each host once/);
});

test("the market refuses a launch whose payment is short", async () => {
  const { body } = await launch([A]);
  body.accountActions[1].delta -= 1n; body.accountActions[0].delta += 1n;
  assert.ok(!accepted({ body }));
});

test("the buyer is shown only hosts that would take its chain, cheapest a market block first", () => {
  const all = new Map([[HOST_A, terms(10n)], [HOST_B, terms(10n, { period: 10n })], [OTHER, terms(1n, { under: ["Nexus"] })],
    ["full", terms(1n, { sells: "renewals" })], ["slow", terms(1n, { throughput: 666n })], ["small", terms(1n, { storage: 9999n })], ["fits", terms(1n, { throughput: 667n, storage: 10000n })]].map(([h, t]) => [h, parseTerms(t)]));
  const spec = { maxBlockSize: 20000, targetBlockTime: 30000, maxStateGrowth: 10000 };  // 666.67 bytes a second
  assert.deepEqual(offersFor({ terms: all, parent: "Nexus/testnet", spec }).map((x) => x.host), ["fits", HOST_A, HOST_B]);
  assert.equal(offersFor({ terms: all, parent: "Nexus", spec })[0].price, 1n);
});

test("the two picked for a buyer keep pace with each other: one is no use when a far faster one stops", () => {
  const at = (host, perBlock, hashrate) => ({ host, perBlock, offer: { hashrate } }), names = (...offers) => pick(offers).map((x) => x.host);
  const cpu = at("cpu", 1, 1_700_000n), slow = at("slow", 3, 500_000n), gpu = at("gpu", 2, 1_500_000_000n), gpu2 = at("gpu2", 2, 1_300_000_000n);
  assert.deepEqual(names(cpu, gpu, gpu2), ["gpu", "gpu2"], "though another is cheaper");
  assert.deepEqual(names(cpu, gpu, gpu2, slow), ["cpu", "slow"], "the cheapest pair, 4 and 4: the first found");
  assert.deepEqual(names(cpu, gpu), ["cpu", "gpu"], "none alike: two are still better than one");
  assert.deepEqual(names(gpu), ["gpu"]); assert.deepEqual(names(), []);
});

test("a launch pays only the terms the buyer saw, for a path nobody leases", () => {
  const check = (o) => launchCheck({ m: market(o), chosen: [A], payer: BUYER, path: APP });
  assert.doesNotThrow(() => check());
  assert.throws(() => check({ offers: [{ ...A, terms: terms(10n, { hashrate: 999n }) }] }), /changed its terms/, "the same price, a lower promise");
  assert.throws(() => check({ offers: [] }), /has closed its offer/);
  assert.throws(() => check({ leases: [lease()] }), /already paid for Nexus\/testnet\/my-app/);
  assert.throws(() => check({ leases: [lease({ host: HOST_B, buyer: OTHER })] }), /Someone else leases/, "at any host");
  assert.doesNotThrow(() => check({ leases: [lease({ until: 50n, buyer: OTHER }), lease({ path: "Nexus/testnet/other" })] }), "an ended lease, another path");
});

test("a payment landing between an attempt's reads is never paid again with a fresh nonce", async () => {
  // A node whose first transaction lands right after the attempt's first
  // read: before it, nonce 4 and no lease; after, nonce 5 and the lease.
  let reads = 0;
  const state = () => (reads++ === 0 ? { nonce: 4n, leases: [] } : { nonce: 5n, leases: [lease()] });
  const attempt = launchAttempt(sdk, { reader: { account: async () => ({ nonce: state().nonce }) }, read: async () => market({ leases: state().leases }), market: MARKET, chosen: [A], payer: BUYER, path: APP, value: G.value, periods: 7n, fee: async () => 1n });
  await assert.rejects(attempt, /already paid/);
});

test("a launch is told apart from the one that beat it, the one that ended, and the one that never landed", () => {
  const sent = { key: leaseKey(HOST_A, APP), genesis: G.cid, until: 500n, height: AT };
  const now = (leases, height = AT + 2n) => standing(market({ leases, height }), sent);
  assert.equal(now([]), "paying");
  assert.equal(now([lease()]), "paid");
  assert.equal(now([lease({ genesis: mint(APP, { timestamp: 1_800_000_001_000 }).cid, buyer: OTHER })]), "taken");
  assert.equal(now([], AT + LANDING + 1n), "lost");
  assert.equal(now([lease({ until: 90n })]), "ended"); assert.equal(now([], 500n), "ended");
  assert.equal(now([lease({ genesis: mint(APP, { timestamp: 1_800_000_001_000 }).cid, until: 900n, buyer: OTHER })], 600n), "ended", "leased anew after");
});

test("a renewal is told apart from one refused, one waiting and one that never landed", () => {
  const sent = { key: "lease/h/p", was: "old", text: "new", until: 200n, nonce: 7n, height: 100n };
  const says = (text, nonce, { until = 200n, height = 105n } = {}) => renewalStanding({ height, leases: text ? [{ key: sent.key, text, until }] : [] }, sent, nonce);
  assert.equal(says("old", 7n), "paying");
  assert.equal(says("new", 8n), "paid");
  assert.equal(says("new", 7n), "paid", "the market read is newer than the account's");
  assert.equal(says("newer", 8n, { until: 300n }), "paid", "and renewed again on top");
  assert.equal(says("newer", 7n, { until: 300n }), "refused", "someone else renewed first");
  assert.equal(says("old", 8n), "refused", "another payment took its turn");
  assert.equal(says(undefined, 7n), "refused");
  assert.equal(says("old", 7n, { height: 100n + LANDING + 1n }), "lost");
});
