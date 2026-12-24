// What the "Use it" panel offers to copy: one page that writes to a launched
// chain and reads the write back, through the browser SDK at `sdkURL`. It
// must keep working for as long as the chain is hosted, untouched: hosts that
// moved are looked up again, and reads are not pinned to a block, since the
// SDK refuses a tip more than 2,000 blocks past one. With several hosts, a
// block is read only once two of their nodes hold it.

/**
 * The key the snippet writes: under the "own keys" rules it must end with the
 * writer's address; under the others any new key will do.
 */
const snippetKey = (ownKeys) => (ownKeys ? "`hello/${db.address}`" : "`hello/${Date.now()}`");

/** JSON that can't end the script it sits in: `<`, `>` and `&` as escapes. */
const inScript = (value) => JSON.stringify(value).replace(/[<>&]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * A complete page for `chain`. `nodes` are the
 * hosts' addresses now (the first takes the writes). A host's address can
 * change (a quick tunnel's does at each start), so when too few of them
 * answer, the page asks the network, through `entry` (any node hosting
 * Nexus), who serves the chain with this `genesis`. Fees are paid by
 * `sponsors` when given; with none, the writing key pays them in the chain's
 * coin.
 */
export function snippet({ sdkURL, chain, genesis, entry, nodes, sponsors = [], ownKeys }) {
  const need = Math.min(2, nodes.length);
  return `<!doctype html>
<script type="module">
  import { connect, EndpointResolver, NodeClient } from ${inScript(sdkURL)};

  const chain = ${inScript(chain)}, path = chain.split("/");
  // Your hosts when this was copied. If their addresses change, the network is
  // asked who serves the chain now. Anyone may offer to: a stranger's node
  // can't sign for your users, but could show made-up data. To read from these
  // hosts only, delete the line below that calls lookup().
  const known = ${inScript(nodes)};
  const serving = async (urls) => (await Promise.all(urls.map(async (url) => {
    try {
      const info = await new NodeClient(url, path).chainInfo(AbortSignal.timeout(8000));
      return info.genesisHash === ${inScript(genesis)} && { url, writes: info.acceptsSubmit === true };
    } catch { return false; }
  }))).filter(Boolean).sort((a, b) => b.writes - a.writes);
  const lookup = async () => {
    const network = new EndpointResolver(new NodeClient(${inScript(entry)}, ["Nexus"]));
    return (await network.resolve(path, AbortSignal.timeout(20000))).map((host) => host.url).filter((url) => !known.includes(url));
  };
  let hosts = await serving(known);
  if (hosts.length < ${need}) hosts.push(...(await serving(await lookup().catch(() => []))).slice(0, ${need} - hosts.length));
  if (hosts.length < ${need}) throw new Error("Too few of this app's hosts answer: try again later.");
  // Writes go to the first, so one that takes them.
  const node = hosts.sort((a, b) => b.writes - a.writes).map((host) => host.url);

  const db = await connect({
    chain,
    node,
    ${need > 1 ? `// A block is read only once two nodes hold it. If both your hosts moved,
    // both nodes looked up may be one stranger's.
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
