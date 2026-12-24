// The nodes a buyer's page reads, and what each says now.

/**
 * Node URLs as the SDK compares them (case, default port, trailing slash),
 * with repeated slashes in the path folded; repeats and invalid URLs dropped,
 * order kept (the first takes the writes).
 */
export function uniqueNodes(sdk, urls) {
  const out = [];
  for (const raw of urls) {
    try {
      const url = new URL(raw);
      url.pathname = url.pathname.replace(/\/{2,}/g, "/");
      const node = sdk.normalizeNodeURL(url.toString());
      if (!out.includes(node)) out.push(node);
    } catch {}
  }
  return out;
}

async function getJSON(fetchImpl, node, path, chain, timeoutMs) {
  const url = new URL(`${node}${path}`);
  url.searchParams.set("chainPath", chain);
  const response = await fetchImpl(url, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** Each node's tip of `chain` now: `{ node, height, hash }`, or `{ node, error }` when it did not answer. */
export function nodesNow(nodes, chain, { fetchImpl = (...a) => fetch(...a), timeoutMs = 5000 } = {}) {
  return Promise.all(nodes.map((node) => getJSON(fetchImpl, node, "/api/block/latest", chain, timeoutMs).then(
    (b) => ({ node, height: BigInt(b.height), hash: b.hash }),
    (e) => ({ node, error: e.message }))));
}

/** Why a read with two or more nodes failed `disagree`, from what each node said just before. */
export function disagreeMessage(now) {
  const answered = now.filter((n) => n.error === undefined).map((n) => n.node);
  const silent = now.filter((n) => n.error !== undefined).map((n) => n.node);
  if (!answered.length) return `None of your ${now.length} hosts' nodes answered (${silent.join(", ")}). Try again later.`;
  if (silent.length) return `Only ${answered.length} of ${now.length} hosts answered (${silent.join(", ")} didn't); reads need two to agree. Try again later, or use minAgree: 1 to trust ${answered[0]} alone.`;
  return `All ${now.length} hosts' nodes answered, but no block is held by two of them yet (they are on different tips). Try again in a minute.`;
}
