// What the "Use it" panel offers to copy: one page that writes to a launched
// chain and reads the write back, through the browser SDK at `sdkURL`. Reads
// are walked back to a pinned block (the chain's genesis, or a recent block
// on a longer chain: app/anchor.mjs) and, with several hosts' nodes, read
// only from a block two of them hold. Hosts that moved are looked up again.

/**
 * The key the snippet writes: under the "own keys" rules it must end with the
 * writer's address; under the others any new key will do.
 */
const snippetKey = (ownKeys) => (ownKeys ? "`hello/${db.address}`" : "`hello/${Date.now()}`");

/** JSON that can't end the script it sits in: `<`, `>` and `&` as escapes. */
const inScript = (value) => JSON.stringify(value).replace(/[<>&]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** The snippet's pin: `anchor` is `{ genesis }` or `{ checkpoint, height }` (app/anchor.mjs). */
const pin = (anchor) => anchor.checkpoint !== undefined
  ? `// Every read is walked back to block ${anchor.height}, which your hosts' nodes
    // held when this was copied. Refresh it when you redeploy, about every
    // 2,000 blocks: further past it, reads fail "tooFar".
    checkpoint: ${inScript(anchor.checkpoint)},`
  : `// Every read is walked back to this block, the chain's genesis.
    genesis: ${inScript(anchor.genesis)},`;

/**
 * A complete page for `chain`, its reads pinned to `anchor`. `nodes` are the
 * hosts' addresses now (the first takes the writes). A host's address can
 * change (a quick tunnel's does at each start), so when too few of them
 * answer, the page asks the network, through `entry` (any node hosting
 * Nexus), who serves the chain with this `genesis`. Fees are paid by
 * `sponsors` when given; with none, the writing key pays them in the chain's
 * coin.
 */
export function snippet({ sdkURL, chain, genesis, entry, anchor, nodes, sponsors = [], ownKeys }) {
  const need = Math.min(2, nodes.length);
  return `<!doctype html>
<script type="module">
  import { connect, EndpointResolver, NodeClient } from ${inScript(sdkURL)};

  const chain = ${inScript(chain)}, path = chain.split("/");
  // Your hosts when this was copied. An address can change, so when they don't
  // answer, the network is asked who serves the chain now. Anyone may offer
  // to: a stranger's node can't change your chain's rules or sign for its
  // users, but could show made-up recent data. Without lookup(), only
  // these hosts are used.
  const known = ${inScript(nodes)};
  const serving = async (urls) => (await Promise.all(urls.map(async (url) => {
    try {
      const info = await new NodeClient(url, path).chainInfo(AbortSignal.timeout(8000));
      return info.genesisHash === ${inScript(genesis)} && url;
    } catch { return false; }
  }))).filter(Boolean);
  const lookup = async () => {
    const network = new EndpointResolver(new NodeClient(${inScript(entry)}, ["Nexus"]));
    return (await network.resolve(path, AbortSignal.timeout(20000))).map((host) => host.url);
  };
  let node = await serving(known);
  if (node.length < ${need}) node = [...new Set([...node, ...await serving(await lookup().catch(() => []))])];
  if (node.length < ${need}) throw new Error("Too few of this app's hosts answer: try again later.");

  const db = await connect({
    chain,
    ${pin(anchor)}
    node,
    ${need > 1 ? `// A block is read only once two nodes hold it. With 1 here and in the two
    // checks above, one is enough, but it alone names the chain's tip.
    minAgree: 2,` : `// Reads trust one node. Pay a second host and copy this again to check it.
    minAgree: 1,`}
    ${sponsors.length ? `sponsors: ${inScript(sponsors)},` : `// Writes pay their fee in this chain's coin, from the writing key: give
    // key: (a key holding some, like your premine), or add sponsors: [...].`}
  });
  const key = ${snippetKey(ownKeys)};
  await db.set(key, "Hello from my page");
  document.body.textContent = await db.get(key);
</script>
`;
}
