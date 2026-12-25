// Which offers have a host behind them now. An offer stays on the market
// when its host is gone, and nothing there says where a host is, so the page
// asks around: the nodes serving the market, as the network lists them, each
// say whose offer they answer for (`GET /hearth/host`, host/public.mjs).

/** How far behind the market as this page reads it a host's node may be, in blocks. */
const BEHIND = 20n;

/**
 * The hosts (addresses) that answer now for `market` (from `genesis`, when
 * given) at `height`. One node lists only some of a market's nodes, so each
 * one found is asked for more, up to `most` nodes. A host missing here may
 * be up all the same (one no node listed, or older than /hearth/host): it
 * was not heard, no more. The URLs are strangers', so only public https ones
 * are asked, each request timed.
 */
export async function answeringHosts(sdk, { entry, market, genesis, height, fetchImpl = (...a) => fetch(...a), most = 64, timeoutMs = 5_000 }) {
  const path = market.split("/"), hosts = new Set(), seen = new Set();
  const json = async (url) => {
    const response = await fetchImpl(url, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  };
  const listedBy = (node) => new sdk.EndpointResolver(new sdk.NodeClient(node, ["Nexus"], { fetch: fetchImpl }), { fetch: fetchImpl, timeoutMilliseconds: timeoutMs })
    .declared(node, path).then((d) => d.endpoints.map(sdk.declaredEndpointURL).filter(Boolean), () => []);
  const hear = async (node) => {
    const [said, info] = await Promise.all([json(`${node}/hearth/host`), json(`${node}/api/chain/info?chainPath=${encodeURIComponent(market)}`)]);
    if (said.market === market && typeof said.host === "string" && (!genesis || info.genesisHash === genesis) && BigInt(info.height) + BEHIND >= height) hosts.add(said.host);
  };
  let next = await listedBy(sdk.normalizeNodeURL(entry));
  while (next.length) {
    const nodes = [...new Set(next)].filter((node) => !seen.has(node)).slice(0, most - seen.size);
    for (const node of nodes) seen.add(node);
    next = (await Promise.all(nodes.map(async (node) => (await Promise.all([listedBy(node), hear(node).catch(() => {})]))[0]))).flat();
  }
  return hosts;
}
