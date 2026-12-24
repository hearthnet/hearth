// How the app compares nodes and names hosts that did not answer (app/anchor.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as sdk from "../vendor/lattice-sdk.js";
import { uniqueNodes, disagreeMessage } from "../app/anchor.mjs";

test("node URLs are compared as the SDK compares them: case, default port, trailing and repeated slashes", () => {
  assert.deepEqual(uniqueNodes(sdk, ["https://A.example/", "https://a.example:443", "https://a.example//rpc//", "https://a.example/rpc", "not a url", "http://b.example"]),
    ["https://a.example", "https://a.example/rpc"]);
});

test("a disagree names the hosts that did not answer and the minAgree: 1 trade-off", () => {
  const msg = disagreeMessage([{ node: "https://a.example", height: 5n }, { node: "https://b.example", error: "down" }]);
  assert.equal(msg, "Only 1 of 2 hosts answered (https://b.example didn't); reads need two to agree. Try again later, or use minAgree: 1 to trust https://a.example alone.");
  assert.match(disagreeMessage([{ node: "https://a.example", height: 5n }, { node: "https://b.example", height: 6n }]), /different tips/);
});
