// A host's record in words: what the chains it is paid to run now got
// against what it promised them (client/leases.mjs, `promiseState`).

/** Each state a chain can be in, as shown: its label and pill. */
export const STATES = {
  kept: { label: "Promise kept", pill: "ok" },
  short: { label: "Below its promise", pill: "bad" },
  unserved: { label: "No node serves it", pill: "bad" },
  warming: { label: "Warming up", pill: "info" },
  starting: { label: "Starting", pill: "info" },
  few: { label: "Too few blocks to tell", pill: "" },
  unread: { label: "Could not be read", pill: "" },
};

/** The label and pill of a checked chain: a promise kept by blocks whose work was not proven is its node's word. */
export const labelOf = ({ state, proven }) => (state !== "kept" ? STATES[state] : proven ? { label: "Promise kept, proven", pill: "ok" } : { label: "Promise kept, by its node's word", pill: "" });

/** Whether a chain in `state` counts against its host. */
export const failed = (state) => state === "short" || state === "unserved";

/**
 * One line for a host running `total` chains, of which `checks` (`[{ state,
 * started, proven }]`, `started` ms) were read: `{ text, bad }`. Only chains old
 * enough to tell count for it or against it.
 */
export function recordOf(checks, total, now = Date.now()) {
  if (!total) return { text: "No chains now: no record to check", bad: false };
  const told = checks.filter((c) => c.state === "kept" || failed(c.state)), kept = told.filter((c) => c.state === "kept");
  const chains = (n) => `${n} chain${n === 1 ? "" : "s"}`;
  if (checks.length && checks.every((c) => c.state === "unread")) return { text: `${chains(total)}, but ${total === 1 ? "it" : "they"} could not be read now`, bad: false };
  if (!told.length) return { text: `${chains(total)}, too new or too few blocks to tell`, bad: false };
  const days = Math.floor((now - Math.min(...kept.map((c) => c.started ?? now))) / 86_400_000);
  return {
    text: `${kept.length} of ${chains(told.length)} ${told.length === 1 ? "has" : "have"} the hash rate promised`
      + (checks.length > told.length ? `, ${checks.length - told.length} more can't be told yet` : "")
      + (checks.length < total ? ` (${checks.length} of ${total} checked)` : "")
      + (!kept.length ? "" : kept.every((c) => c.proven) ? ", proven by their blocks' work" : ", by their nodes' word")
      + (kept.length ? `, the oldest ${days < 1 ? "under a day" : days === 1 ? "1 day" : `${days} days`} old` : ""),
    bad: kept.length < told.length,
  };
}
