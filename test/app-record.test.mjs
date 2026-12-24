// What the page says of a host (app/record.mjs), and how it reads public
// nodes that limit it (app/patient.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { recordOf } from "../app/record.mjs";
import { patientFetch } from "../app/patient.mjs";

test("a host's record counts only chains old enough to tell, and says how few that is", () => {
  const now = 100 * 86_400_000, kept = { state: "kept", proven: true, started: now - 3 * 86_400_000 }, of = (checks, total = checks.length) => recordOf(checks, total, now);
  assert.deepEqual(of([]), { text: "No chains now: no record to check", bad: false });
  assert.deepEqual(of([{ state: "warming" }, { state: "few" }]), { text: "2 chains, too new or too few blocks to tell", bad: false });
  assert.deepEqual(of([kept, { state: "warming" }]), { text: "1 of 1 chain has the hash rate promised, 1 more can't be told yet, proven by their blocks' work, the oldest 3 days old", bad: false });
  assert.deepEqual(of([kept, { state: "short" }, { state: "unserved" }], 9), { text: "1 of 3 chains have the hash rate promised (3 of 9 checked), proven by their blocks' work, the oldest 3 days old", bad: true });
  assert.match(of([kept, { ...kept, proven: false }]).text, /^2 of 2 chains have the hash rate promised, by their nodes' word/, "one unproven, and the record is");
  assert.deepEqual(of([{ state: "short" }]), { text: "0 of 1 chain has the hash rate promised", bad: true });
});

/** A clock that `sleep` moves, and a node answering `answers` in turn. */
function node(answers) {
  const n = { at: 0, asked: [], running: 0, most: 0 };
  n.fetch = patientFetch({ atOnce: 2, now: () => n.at, sleep: async (ms) => { n.at += ms; }, fetchImpl: async () => {
    n.asked.push(n.at); n.most = Math.max(n.most, ++n.running); await null; n.running--;
    const a = answers.length > 1 ? answers.shift() : answers[0]; if (a instanceof Error) throw a; return a;
  } });
  return n;
}
const answer = (status, headers) => new Response("", { status, headers });

test("a busy node is left alone as long as it asks, or longer each time, then asked again", async () => {
  const n = node([answer(429, { "Retry-After": "7" }), answer(429), answer(503), answer(200)]);
  assert.equal((await n.fetch("http://a/x")).status, 200); assert.deepEqual(n.asked, [0, 7000, 9000, 13000]);
  const always = node([answer(429)]); assert.equal((await always.fetch("http://a/x")).status, 429); assert.equal(always.asked.length, 6, "not for ever");
});

test("a failed read is tried again a few times, a missing thing or a payment never, and few reads run at once", async () => {
  const down = node([new TypeError("Failed to fetch")]); await assert.rejects(down.fetch("http://a/x"), /Failed to fetch/); assert.equal(down.asked.length, 4);
  const none = node([answer(404)]); assert.equal((await none.fetch("http://a/x")).status, 404); assert.equal(none.asked.length, 1);
  const pay = node([answer(429)]); assert.equal((await pay.fetch("http://a/transactions", { method: "POST" })).status, 429); assert.equal(pay.asked.length, 1);
  const many = node([answer(200)]); await Promise.all(Array.from({ length: 20 }, (_, i) => many.fetch(`http://a/${i}`))); assert.equal(many.asked.length, 20); assert.equal(many.most, 2);
});
