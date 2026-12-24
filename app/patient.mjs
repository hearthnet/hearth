// A fetch for a page that reads many blocks from public nodes, which limit
// how fast one browser may ask. At most `atOnce` reads of a node run at
// once. A node that says it is busy (429 or 503) is left alone for as long
// as it asks, or longer each time, then asked again. A failed fetch is
// treated the same, fewer times: Lattice's nodes send their 429 without CORS
// headers, which a page sees as one. A read that takes longer than `timeout`
// fails and is not tried again. Only reads wait; anything else goes straight through.
export function patientFetch({ fetchImpl = (...a) => fetch(...a), atOnce = 4, busyTries = 6, failTries = 4, timeout = 30_000, now = () => Date.now(), sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)) } = {}) {
  const nodes = new Map();
  return async (input, init = {}) => {
    if ((init.method ?? "GET") !== "GET") return fetchImpl(input, init);
    const { origin } = new URL(input);
    if (!nodes.has(origin)) nodes.set(origin, { running: 0, waiting: [], openAt: 0 });
    const node = nodes.get(origin);
    if (node.running >= atOnce) await new Promise((ok) => node.waiting.push(ok)); else node.running++;
    try {
      for (let i = 1, delay = 1000; ; i++, delay *= 2) {
        while (node.openAt > now()) await sleep(node.openAt - now());
        init.signal?.throwIfAborted();
        let response, error;
        // Each try is timed, its body too: a node that never answers must not hold the page.
        const timed = AbortSignal.timeout(timeout);
        try { response = await fetchImpl(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timed]) : timed }); } catch (e) { error = e; }
        if (error && timed.aborted) throw error;
        const busy = response?.status === 429 || response?.status === 503;
        if (response && !busy) return response;
        if (init.signal?.aborted || i >= (busy ? busyTries : failTries)) { if (error) throw error; return response; }
        node.openAt = Math.max(node.openAt, now() + (Math.min(60, Number(response?.headers.get("Retry-After")) || 0) * 1000 || delay));
      }
    } finally { const next = node.waiting.shift(); if (next) next(); else node.running--; }
  };
}
