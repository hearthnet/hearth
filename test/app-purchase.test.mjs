// Buying coin (app/purchase.mjs) against chains that lose answers, drop
// transactions and are paid by someone else: the coin is paid for once, and
// taken whatever happens on the way.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DISMISSED, confirmSale, runPurchase } from "../app/purchase.mjs";

const ME = "me", MARKET = "Nexus/hearth", PARENT = "Nexus";
const SALE = { demander: "seller", amountDemanded: 10n, nonce: 1n, amountDeposited: 100n };

/** Two chains and one sale. `lose` names bodies ("pay", "take") whose next send is dropped, "answer:pay" those whose answer is lost. */
function world({ lose = [], step = "pay", refuse } = {}) {
  const w = { receipt: undefined, open: 100n, nonce: { Nexus: 0n, [MARKET]: 0n }, sent: [], time: 0, said: [], confirms: 0, alive: true };
  const land = (kind, body) => {
    const chain = kind === "pay" ? PARENT : MARKET;
    if (body.nonce !== w.nonce[chain]) throw Object.assign(new Error("400: invalidNonce"), { status: 400 });
    if (kind === "pay" ? w.receipt : !w.receipt || w.open === 0n) throw Object.assign(new Error("400: invalidState"), { status: 400 });
    w.nonce[chain]++;
    if (kind === "pay") w.receipt = body.signers[0]; else w.open = 0n;
  };
  const submit = (body) => {
    const kind = body.receiptActions.length ? "pay" : "take";
    w.sent.push(kind);
    if (refuse?.[kind]) throw Object.assign(new Error(refuse[kind]), { status: 400 });
    const at = lose.findIndex((x) => x.endsWith(kind)), how = at < 0 ? "" : lose.splice(at, 1)[0];
    if (how === kind) return;   // accepted, then dropped from the pool
    land(kind, body);
    if (how.startsWith("answer:")) throw new TypeError("fetch failed");
  };
  w.p = { deposit: SALE, buyer: ME, step };
  w.env = {
    market: MARKET, parent: PARENT, fee: async () => 1n,
    r: { receipt: async () => w.receipt, deposit: async () => w.open, account: async (chain) => ({ balance: 1000n, nonce: w.nonce[chain] }) },
    send: async (build) => submit(await build()), resend: async (body) => submit(body),
    confirm: async () => { w.confirms++; }, save: (m) => { w.said.push(m); w.saved = structuredClone(w.p); },
    alive: () => w.alive, now: () => w.time,
    sleep: async (ms) => { w.time += ms; if (w.time > 3_600_000) throw new Error("still waiting after an hour"); await w.onSleep?.(); },
  };
  w.run = () => runPurchase(w.p, w.env);
  return w;
}

test("a sale is checked with other nodes, paid for once, and its coin taken", async () => {
  const w = world();
  await w.run();
  assert.deepEqual([w.p.step, w.sent, w.confirms, w.open], ["done", ["pay", "take"], 1, 0n]);
});

test("an answer lost, to the payment or the withdrawal, does not pay twice or stop", async () => {
  for (const lost of ["answer:pay", "answer:take"]) {
    const w = world({ lose: [lost] });
    await w.run();
    assert.deepEqual([w.p.step, w.sent], ["done", ["pay", "take"]], lost);
  }
});

test("a page closed while paying finds the payment it had sent", async () => {
  const w = world();
  await w.run();
  // What was saved just before the payment was sent, with the coin not taken yet.
  const again = world();
  Object.assign(again.p, { step: "pay", pay: { nonce: "0", fee: "1" } });
  again.receipt = ME; again.nonce.Nexus = 1n;
  await again.run();
  assert.deepEqual([again.p.step, again.sent], ["done", ["take"]]);
  // Saved, but never sent: the same payment goes out, and only once.
  const never = world();
  Object.assign(never.p, { step: "pay", pay: { nonce: "0", fee: "1" } });
  never.time = 1_000_000;
  await never.run();
  assert.deepEqual([never.p.step, never.sent, never.confirms], ["done", ["pay", "take"], 0], "the payment it saved, not a new one");
  // Closed just after the coin was taken.
  const taken = world({ step: "take" });
  taken.receipt = ME; taken.open = 0n;
  await taken.run();
  assert.deepEqual([taken.p.step, taken.sent], ["done", []]);
});

test("a payment or withdrawal dropped by its node is sent again", async () => {
  for (const dropped of ["pay", "take"]) {
    const w = world({ lose: [dropped] });
    await w.run();
    assert.equal(w.p.step, "done", dropped);
    assert.equal(w.sent.filter((x) => x === dropped).length, 2);
  }
});

test("a payment whose turn another took ends with an error, and can be tried again", async () => {
  const w = world({ lose: ["pay"] });
  w.onSleep = () => { w.nonce.Nexus = 5n; };
  await assert.rejects(w.run(), /nothing was paid for this sale/);
  assert.deepEqual([w.p.step, w.p.pay], ["pay", undefined]);
  w.onSleep = undefined;
  await w.run();
  assert.equal(w.p.step, "done");
});

test("a sale already paid for by someone else, or closed, is not paid", async () => {
  const taken = world();
  taken.receipt = "someone";
  await assert.rejects(taken.run(), /Someone else/);
  const closed = world();
  closed.open = 0n;
  await assert.rejects(closed.run(), /no longer open/);
  const refused = world({ refuse: { pay: "400: insufficientFunds" } });
  await assert.rejects(refused.run(), /insufficientFunds/);
  assert.equal(refused.p.pay, undefined);
  assert.deepEqual([taken.sent, closed.sent], [[], []]);
});

test("a purchase dismissed stops without sending more", async () => {
  const w = world({ lose: ["pay"] });
  w.onSleep = () => { w.alive = false; };
  await assert.rejects(w.run(), (e) => e === DISMISSED);
  assert.deepEqual(w.sent, ["pay"]);
});

test("a sale only one node shows is not paid", async () => {
  const sees = async () => 100n, not = async () => undefined, other = async () => 5n, down = async () => { throw new Error("down"); };
  await confirmSale(SALE, [sees]);
  await confirmSale(SALE, [sees, sees, not, down]);
  for (const others of [[not], [other], [sees, not]]) await assert.rejects(confirmSale(SALE, others), /do not show/);
  for (const others of [[], [down]]) await assert.rejects(confirmSale(SALE, others), /No second node/);
});
