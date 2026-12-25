# Hearth

A home for your chain.

Launch a chain without running a node. You buy coin, mint your chain's
genesis in your browser (with its proof of work, trivial at a genesis's
easiest target), and pay a host by the period to run it: the lease carries
the genesis, and the host stores it and every block after it, and promises
the chain a hash rate. Anyone can check what each chain got.

Hosts mine every chain they host, all the time, with all their hash rate,
paid to their sponsor's key. Anyone else may mine a chain too, for its block
reward.

There is no server. The market is a chain with a policy; the page reads it
from any node that hosts it and checks every record against its CID. That
shows a record is in the block the node named, not that the block is the
chain's: before it pays for coin on sale, the page has the market's other
nodes confirm the sale.

The market is `Nexus/hearth` on mainnet (`chain/market.json`), relaunched on
2026-12-24 on the v4 policy, `chain/policy-v4.wasm`: hosts sell leases
(`client/leases.mjs`). The page, `hearth sell`, `stop` and `status` use it
unless `--market` (or `?market=` and `?genesis=`) names another, and refuse
one on any other policy (`leaseMismatch`). The policy is part of a chain's
genesis, so it never changes; a new one takes a new chain.

## Sell hosting in one command

Why host: to earn Hearth coin (the market's coin), which pays for hosting
and storage from any seller. Buyers' leases pay the seller's key; the
blocks it makes pay its sponsor's key, 1,000 coin a market block.

You need Node.js 22 or later, on macOS (Apple silicon) or Linux (x86-64):

```
npx @hearthnet/hearth sell        # [--price 1000] [--period 1d] [--throughput 200000] [--storage 1000000] [--under <path>]... [--hashrate <hashes/s>] [--max-chains <n>]
```

Hearth runs the node it sells from. The first time, it downloads a pinned
node and sponsor into `~/.hearth/bin` (each checked against the SHA-256 in
`host/runtime.mjs`), makes the node in `~/.hearth/node`, and runs it
while `hearth sell` sells (its log is `~/.hearth/node/node.log`); stop the
seller and the node stops with it. Other `hearth` verbs use that node while
it runs, or start it for as long as they take. It listens on port 4001 for peers and serves
its operator API on 127.0.0.1:8080. To use a node you run yourself instead,
give `--root` (its root) or `--node` with `--token-file`.

**The first sync of Nexus and the market takes a few minutes.** Until the
node has synced the market, the seller prints `syncing market: h / H` (its
tip against the best header its peers showed) and reads, funds, writes and
burns nothing.

It finds the node: `--root`, else the current directory, else `~/.lattice`,
whichever holds a running node's `chains/Nexus/.cookie`; with none, Hearth's
own (above). A node of your own there that is not running stops it ("the node
at <dir> is not running"); only `hearth sell` makes Hearth's node, and the
other verbs, on a machine that sold nothing, say so. Beside a node
of your own it checks that the node has what it needs (`GET /config` saying
which layer lists each chain) and stops with "Hearth needs node 5.1.0 or
newer (you have X: ...)" beside an older one, X as `GET /status` reports it. It makes the seller's key at
`<root>/hearth/seller.json` (mode 0600; it prints the address, never the
key, and refuses a key file others can read) unless there is one, has the
node host the market (`--market`, and
the chains above it), then sells in the foreground. A bad flag, or a
`--root` where no node lives ("no node at <root>"), stops it before it
writes anything. Every verb takes `--help`.

**The offer.** `offer/<seller>` is these lines, which the seller writes and
changes in place:

```
price 1000            coin per period for one chain
period 1440           market blocks a period lasts
throughput 200000     the largest block rate it takes: maxBlockSize / targetBlockTime, bytes a second
storage 1000000       the largest maxStateGrowth it takes, bytes a block
hashrate 1700000      hashes per second it promises each chain, whoever mines it
sells new             new chains and renewals, or `renewals` only
under Nexus/testnet   a parent it sells under: one line each, at least one, sorted, each once
```

`--price` is whole market coin, at least 1; `--period` is market blocks,
or hours, days or weeks (`12h`, `1d`, `2w`) at the market's block time;
`--throughput` is bytes a second and `--storage` bytes a block.
`--hashrate` is the hash rate promised to each chain; without it the seller
promises 80% of what its miner measures over its first minute (blocks come
at random, so a day's work falls short of the whole rate about half the
time), and keeps that promise until the flag changes it. With
`--max-chains <n>` the offer sells renewals only while `n` chains are leased,
and new ones again once a lease ends; a few more may land before the change
does. A buyer pays the price for the chain it leases alone, which must be a
direct child of one of the offer's `under` chains: running every chain above
it is the host's cost, recovered through its price. The offer sells under the
market's parent and each `--under <path>` (repeat it). The seller keeps each
of them hosted (in its fragment, below); the offer lists only those its node
serves, and is closed while it serves none. Leaving a parent out of
`--under` stops new leases and renewals under it; what is paid runs to its
end. A lease asserts the offer's text unchanged, so one priced at the old
terms does not land after a change.

**Funding.** The key needs market coin for its offer and its close (two
fees). The miner pays the sponsor's key the blocks it makes, so beside the
node, whenever its own key holds less than two fees, the seller moves a
hundred from the sponsor's key (only what is missing while that key holds
less than that). Two signers would race for that key's nonces, so the
sponsor stops until the move is in a block, and nothing moves while a
transaction it signed has yet to land. Until the sponsor's key holds three
fees it says it waits for block rewards, or that you may send the coin or
earn it with `hearth earn` (below), and checks again each `--interval`. It
moves nothing if a sponsor it did not start answers on `--sponsor-port` (it
could sign with the same key), and says so. With `--node` it only says what
to send, earn or sweep.

**Leases.** Each pass, at the market's tip, the seller reads its leases
(`lease/<seller>/<path>`: the genesis, the market block it is paid until, the
buyer, the hash rate promised). For each one it lists the chain and every chain above it (but Nexus)
in its fragment of the node's configuration (below), and launches the chain
from the genesis its buyer left on the market (`host/leases.mjs`): it keeps
its own copy (`<root>/hearth/genesis-<market>/`), pins the genesis's Volumes
and policy modules on the node (`POST /pins`), and submits the genesis block
with the child-only proofs the buyer mined (`POST /child-blocks`), each pass
until the node weighs it. It then deletes what the buyer left, and the lease
once it has ended.

**A chain is dropped, with its data, 20 market blocks after its lease is
gone**, so a short reorganization of the market costs nobody a chain. When
the market settles on another buyer's lease for a path it already runs, or
another chain has led there for 20 blocks, it drops that chain and launches
the leased one, once: if other nodes serve a heavier chain there, that chain
comes back, and the seller says so.

**Status.** Each pass prints both keys' balances on the market, what the
offer sells now, the chains it is paid to host and until which market block,
what each got in the last day against its promise (every ten minutes), and
the storage its sponsor has pinned against its budget (its `GET /terms`;
not read with `--node`, whose sponsor runs beside the remote node). `hearth
status` prints the same once, with a deadline on every read: it never waits
for a sync, and says `market not synced (height X of Y)` instead.

**Blocks.** The seller mines every chain the node hosts, all the time
(`host/pace.mjs`): each batch asks the node for a template paying every
level to the sponsor's key, searches it, and submits each hit. One hash
makes a block on every carried chain whose target it clears, so each chain
gets all of the seller's hash rate, and its difficulty settles where that
rate makes its blocks on time. It looks for no block easier than a
twentieth of a second of its hashing, so a chain with next to no difficulty costs the
others little. It logs the hash rate it measures each
minute.

**Rewards.** The block rewards accumulate in the sponsor's key, on every
chain the miner makes blocks of (each level of the template pays it), and
fund the fees its clients pay with work. `hearth sweep [--float 100]
[--chain <path>]` moves what it holds on one chain (the market by default)
to the seller's address, leaving the float, the fees it holds for
transactions it signed and any fund deposits (the sponsor's
`lattice-sponsor-holds.json` and `lattice-sponsor-funds.json`). It signs
with the sponsor's key, so it refuses while the seller or a
sponsor on `--sponsor-port` runs, and while a transaction the
sponsor signed there has yet to land; it says how to pause the seller (its
service, or the process) without `hearth stop`, which would close the
offer.

**Sponsor.** Beside the node the seller runs the sponsor, and starts it
again, with backoff, whenever it exits. Its key is
`<root>/hearth/sponsor.json` (mode 0600), never the seller's: a co-signature
lends the key's authority to a draft, so it must own nothing but its float,
which the miner's blocks pay. It pays fees for clients who pay with
proof-of-work shares, and sells pins for work at `--storage-rate`
bytes per market coin (default 10240: pins are kept until the operator takes them down, so a megabyte costs about a
tenth of a market block's reward), up to `--storage-budget` bytes pinned at once
(`256M` by default; `K`, `M`, `G`, `T` are binary), on `--sponsor-port`
(default 8650). Pins are served from the node's IP. `hearth unpin <cid>`
takes a file down: the sponsor's `POST /takedown`, with the node's cookie,
unpins it, frees its bytes and refuses the CID from then on; its buyer loses
the rest of its time, with no refund (it needs a sponsor with the
takedown route).
Without `--sponsor-url` it listens on loopback only. With
`--sponsor-url https://host.example/sponsor` it listens on every interface
(put TLS in front of the port). The offer never names the sponsor:
sponsorship is a service of its own beside the market. With `--node`
(a remote node) it runs no sponsor: a sponsor reaches a node only on
its loopback, so run it there.

**Reachable.** When Hearth runs the node and the seller gives neither
`--key-only` nor `--sponsor-url`, `hearth sell` makes the node reachable: it
sets the node's public read port (`publicRead` 8082, or the next free one, taking writes), runs a
local proxy that serves that port and the sponsor under `/sponsor`, and opens
a Cloudflare quick tunnel to it (cloudflared, pinned and checked like the
node; no account). It prints the tunnel's `https://….trycloudflare.com` URL,
which changes each time it starts, and has the node announce it
(`publicReadURL`): pages find a chain's hosts by what nodes announce. A node
takes the address when it starts, so Hearth's own, when it already runs (as a
service), restarts for each new one: a few seconds. A `publicReadURL` you set
yourself stays, unless it is a `trycloudflare.com` address. With a
node of your own (`--root`, or one found beside), the tunnel is `--public`,
and the node must already have `publicRead` and `publicSubmit` set; Hearth
says how. It never restarts that node: it prints how to announce the
tunnel's address.

**An address of your own.** Cloudflare limits quick tunnels per internet
address, and means them for testing. With a domain at Cloudflare, make a
tunnel of your own account instead (free), once, from any machine:

```
cloudflared tunnel login
cloudflared tunnel create host1
cloudflared tunnel route dns host1 host1.example.org
(umask 077; cloudflared tunnel token host1 > host1.token)
npx @hearthnet/hearth sell --public-url https://host1.example.org --tunnel-token-file host1.token
```

The address then stays across restarts, and `--install` keeps both flags. One
tunnel serves one host. Whoever holds the token can serve that address, and
nothing else of your account. To go back to a quick tunnel, also run
`lattice config unset publicReadURL --root <root>`.

**Keep it running.** `--install` writes units for both the node
(Hearth's own, or the one at `--root`) and the seller, the seller after the node:
systemd user units on Linux (`~/.config/systemd/user/hearth-node.service`,
and `hearth.service` with `After=` and `Wants=` on it), or two launchd
agents on macOS (`~/Library/LaunchAgents/net.hearth.node.plist` and
`net.hearth.seller.plist`; launchd has no ordering, so the seller waits for
the node itself). The node is started again after a failure exit, which
a restart is, but stays down after a clean stop and after exit 78
(an invalid configuration). The seller is started again after a failure,
not after it exits 0 (when `hearth stop` has nothing paid left to serve)
nor after exit 78 (a market it refuses). launchd cannot exempt one exit
status, so both agents run under `/bin/sh`, which exits 0 for 78. The units name no `network-online.target`,
which a user's service manager does not have. It loads nothing itself and prints the exact commands that do. On
Linux they start with `loginctl enable-linger $USER`, which keeps them
running without a login. A launch agent runs while you are logged in; for
boot, it says how to make them LaunchDaemons. If your node already runs
under another service, load only the seller's.

**Stopping.**

```
npx @hearthnet/hearth stop [--now]
```

deletes the key's offer, once the market is synced, so no lease starts or
renews on it again; those already in a block run to their end. It waits (up
to ten market blocks) for the deletion to land, sending it again, a coin
dearer, while another write waits for the same block, and says which chains have paid
time left and when the last ends. The seller keeps running, closing: it
writes no offer, and keeps hosting, mining and sponsoring each chain with
paid time until that ends; then it deletes its fragment and exits. The pid
and the `closing` mark live in `<root>/hearth`, so `hearth stop` finds the
seller whatever key it runs with; the installed service (`--resume`) stays
closing across restarts, and `hearth sell` (or `--install`) sells again.
With no seller running it rewrites the seller's fragment to the paid chains
and says to start the seller with `--resume` to serve them. `--now` stops
the seller (its installed service, else the process), and its miner and
sponsor with it, and stops hosting at once; it says what buyers lose: the
rest of the time they paid for, with no refund, and their chains get no more
blocks or sponsored writes from this host.

## Earning market coin

```
npx @hearthnet/hearth earn [--until <coins>] [--workers 1] --sponsor <url>
```

earns market coin for the seller's address with this machine's processor,
through a fee sponsor's payouts (the sponsor's *Payouts*): `POST /work`
naming the address as `payTo`, each share back through `POST /shares`, and
the sponsor pays the address in coin once its earnings reach its payout
(`GET /earnings`). It stops once the address holds `--until` coins on the
market (by default enough for the seller's offer and its close: two
fees), which it reads from the node once the node has synced the market;
until then it prints the sponsor's book. `--sponsor` names the sponsor (its
`/sponsor` URL); there is no default. Each of the
`--workers` threads waits out an answer of 429 for its `Retry-After`, else
for a backoff.

## Checking a host

A buyer pays for a result: its chain gets the hash rate its lease names,
whoever mines it. `deliveredHashrate` in `client/leases.mjs` reads that from
the chain's own blocks over the last day (at most 200 on the page, 500 in
`hearth status`), up to now, so a chain nobody mines falls behind: a block
at `target` stands for 2^256 / (target + 1) hashes.

`promiseState` says what that means, the same way on the page and in
`hearth status`. Blocks come at random, so a chain is short of its promise
only when it is further below than bad luck explains (`rate × (1 + 2/√n +
2/n)` still under it, from `n` blocks), and the promise is kept only from 30
blocks or more. A new chain starts at almost no difficulty, which climbs
under 1% a block, so it is warming up while its blocks come over four times
as fast as its spec says, for its first day at most.

Nothing enforces the promise: the market sees no other chain's work, and no
policy can hold a payment back. A buyer that is let down does not renew, and
anyone can check a host before leasing from it. Its record is the chains it
runs **now**: it deletes a chain when its lease ends, so past failures leave
nothing to read, and a short record means unknown, not good. The page checks
up to three of a host's chains, picked at random, and any other when asked,
as the nodes serving them give their blocks: it cannot check that work was
done for them, so a good record is a sign, not proof;
it does not pick a host for a buyer when it found one of its chains short.

## Burns

A new host has no record. It can show it has something at stake by burning
coin: sending it to an address nobody can spend from, named for the host,

```
burnAddress(host) = CID(DAG-CBOR { domain: "lattice burn v1", host })
```

(`burnAddress` in `client/records.mjs`). No key has that address (an
account's address is the CID of `{ key }`), so the coin there is gone. The
burned total is that address's balance (`GET /api/state/account/<burn
address>?chainPath=<path>`), 0 if it has never been used. Burns count on each
chain from Nexus down to the market (`Nexus`, then the market),
each in its own coin: the Hosts page shows them per chain and never adds them
up. Anyone can burn for a host: it is a plain transfer to its burn address. A
burn costs whoever made it; it says nothing about how a host serves.

```
npx @hearthnet/hearth burn 300 --chain Nexus              # burns 300 now, from the seller's key
npx @hearthnet/hearth sell --burn 5000                     # burns once, up to 5000 burned on the market
```

`hearth burn <coin> --chain <path>` sends a transfer from the seller's key to
its burn address on that chain (refused off the path from Nexus to the
market) and prints the transaction and the burned total. `hearth sell --burn
<coin> [--burn-chain <path>]` (default the market) burns once, up to a burned
total of `<coin>`: it sends only what the total is missing, and nothing once
the total is reached, whoever burned it, so running it again never burns
again. It reads the key's nonce and the burned total at the same block. Until the burn is in a block,
each pass sends the same transaction (same nonce, same amount), which can
land only once.

### Selling the coin you earn

Hosting earns the market's coin (Hearth coin): leases pay the seller's key,
and blocks pay its sponsor's key (`hearth sweep` moves that to the seller's).
Spend it on hosting or storage, or sell it on the chains' own exchange, where
buyers find it on the app's Buy coin page.

```
npx @hearthnet/hearth sell-coin 300000 --price 3000 [--float 100]
```

`hearth sell-coin <coin> --price <parent coin>` locks `<coin>` of the seller
key's market coin as a deposit demanding `<parent coin>` on the
market's parent (Nexus for the default market), for all of it. It
checks every amount, and refuses to leave the key less than `--float` for its
fees, before it signs. Like `hearth sweep`, it refuses while the seller or
a sponsor on `--sponsor-port` runs. A retry that finds an open
deposit of the same amount and price prints it and sends nothing (`--again`
locks another). The deposit's nonce is the key's account nonce, so its
identity is new and sending it again is the same transaction. A buyer's
payment on the parent credits the seller's own address there directly:
nothing to claim. `hearth status` lists, in bounded reads, the key's deposits (and who paid for
each, until they take the coin), the market's cheapest coin on sale, and the
key's parent-chain balance. There is no cancel or refund: an unsold
deposit comes back only the way any buyer takes it, the seller paying its
price to its own address on the parent (a fee on each chain).

## How it works

**Buying coin.** Hosts are paid in the market chain's own coin. Sellers lock
coin on the market chain for a price in the parent chain's coin (a
*deposit*). A buyer pays that price on the parent (a *receipt*) and takes the
coin on the market chain (a *withdrawal*). The chains check both sides, so
nobody holds the payment in between, and there is no exchange to trust.
Where a fee sponsor pays out the parent's coin, it can
also be earned with the device's processor.

**Leases (v4).** The state says who is owed what; there is nothing to
judge. The policy (`policy-v4/src/lib.rs`):

| Key | Written by | Value |
|---|---|---|
| `offer/<host>` | the host. Others may only assert it, beside a lease that pays the host | the lines above |
| `lease/<host>/<path>` | started by its buyer where there is none, the last has ended, or the last one's buyer signs it away; renewed by anyone (the same genesis, buyer and needs, a later end); removed by its buyer, or by anyone once ended | `<genesis CID> <until> <buyer> <hashrate> <throughput> <storage>`: the hash rate promised, and what the chain needs, none above the offer's |
| `genesis/<host>/<path>` | the lease's buyer, right after a write of that lease, replacing what is there; deleted by the host | the genesis as the buyer minted it, up to 480,000 bytes of printable ASCII |

A start pays the offer's price for each period, whole ones and at least
one, from its block to `until`; a renewal, from the lease's end. Two buyers
of one path write one key, so the second never lands and pays nothing.
Landing late buys less time for the same coin: past the lease's end, none.
A renewal at a higher hash rate pays for it from now on, over all the time
left; only the buyer takes a lower one. A renewal both buyers sign hands the
lease on, its time kept. A buyer who puts another genesis in its own live
lease pays from now, and the time left is not carried over; it may do so at
a host that sells renewals only.

The policy does not read the genesis: `startLease` checks it, and the host's
limits, before the buyer signs, and the host runs only a genesis that is one
for that path and needs no more than its lease says. A leased chain's name is
up to 64 letters, digits, `-`, `_` and `.` (not first), an offer up to 2,048
bytes, and in a transaction an offer comes before its leases and a genesis
right after its lease: so one pass checks any transaction (a third of a
second for the worst 1 MB found, under the engine Lattice runs).

The market records only what each seller is paid to run. Which genesis
holds a path is the chains' to decide (its work), not the market's: a lease
buys hosting, not the name. Committing the genesis on the parent chain does
not hold it either: a commitment weighs nothing (Lattice spec 6.3).

`chain/spec-v4.json` is the market's spec, naming `chain/policy-v4.wasm`
(this repo's build of `policy-v4/src`; `policy-v4/check.sh` rebuilds it to
the same bytes in any folder) by its own CID; `chain/market.json` holds its
path, genesis and module CID, which `HEARTH_MARKET` names. The `v3` and
`v31` files are the markets before it.

**Hosts** run `host/sell-hosting.mjs` (what `hearth sell` runs) as a client
of a node's operator API. Its own fragment of the node's configuration,
`hostmarket` (`config.d/hostmarket.json`), lists the market, every chain
it sells under and every chain leased from it, with the chains above each, written with one
`PUT /config/fragments/hostmarket` sent with the version it read. A chain
whose lease ended is left out: the node stops it and deletes its data unless
another layer (the operator's, the deploy's) lists it, and the seller unpins
the genesis pins no lease needs (`DELETE /pins/<cid>`): only those its
launches made, recorded in `launch-pins-<market>.json` beside its key. One node runs one seller: a seller's
unpinning knows only its own launches. Which chain wins at a path is
Lattice's fork choice. The node never restarts for it.

Beside the node (loopback and its cookie):

```
node host/sell-hosting.mjs --root /var/lib/lattice --market <path> \
  --key host.json [--price 1000] [--period 1d] [--throughput 200000] [--storage 1000000] [--under <path>]... [--max-chains <n>] --lattice /usr/local/bin/lattice \
  [--sponsor-bin lattice-sponsor] [--sponsor-port 8650] [--sponsor-url https://host.example/sponsor] [--storage-rate 10240]
```

From anywhere else, through the node's operator listener (`operatorListen`
in its configuration) with a token made for it:

```
node host/sell-hosting.mjs --node http://10.0.0.5:8090 --token-file seller.token \
  --market <path> --key host.json
```

Of the node's operator API, the seller uses `GET /config`,
`GET`/`PUT /config/fragments/hostmarket` (`hearth stop` also `DELETE`),
`POST /pins` and `POST /child-blocks` (with `proofs`: node 5.1.0 or
newer). It also reads the node's version and sync
(`GET /status`), the market and the chains it hosts (`GET /api/...`),
submits its writes (`POST /transactions`) and mines (`POST /mining/templates`,
`POST /mining/work`); a token for all of it is simplest made `admin`
(`lattice tokens create seller --role admin --out seller.token --root /var/lib/lattice`).
A token that may write a fragment may set any key in it, so it controls the
node nearly as fully as `admin` does anyway.

## What a buyer does not get

The chain's mining rewards (they go to whoever makes its blocks: the host's
sponsor, or other miners);
blocks after `hearth stop --now` (`hearth stop` keeps paid chains hosted
and mined until their time ends);
protection from a heavier rival chain at the same path; a refund; proof the
host stores rather than relays; a record of past uptime.

## Tests

```
cd policy && cargo test --lib && RUSTFLAGS="--remap-path-prefix=$HOME=/home --remap-path-prefix=$PWD=/hearth/policy" \
  cargo build --release --target wasm32-unknown-unknown && cp target/wasm32-unknown-unknown/release/hostmarket_policy.wasm ../chain/policy-v31.wasm
policy/check.sh                                                        # chain/policy-v31.wasm is this build of policy/src
(cd policy-v4 && cargo test --lib) && policy-v4/check.sh               # the v4 policy on a model chain, and chain/policy-v4.wasm its build
npm test                                                               # leases, the page's launch and records, hearth sell, the miner, launch, earn, burns, sell-coin, the committed policy module
LATTICE=<dir>/lattice SPONSOR=<lattice-sponsor> node test/e2e-seller.mjs  # hearth sell, a lease, a kill and restart, hearth stop
LATTICE=<dir>/lattice [SPLIT=bob] node test/e2e-leases.mjs                # two mining nodes: a race, a split, an ended lease
LATTICE=<dir>/lattice PLAYWRIGHT=<playwright/index.mjs> node test/e2e-app.mjs  # the page in a browser: two hosts' records, a launch, a renewal (KEEP=1 leaves it up)
```

`vendor/` holds two builds of lattice-sdk at commit `258dc92`.
From a clean clone, run `npm ci && npx tsc -b`. Then build each file with esbuild:

```
# vendor/lattice-sdk.js: Node and the app, from the clone's root
echo "export * from './packages/core/dist/index.js'; export * from './packages/client/dist/index.js'; export * from './packages/relay/dist/index.js'; export * from './packages/volumes/dist/index.js';" \
  | npx esbuild --bundle --format=esm --target=es2022 --platform=node --outfile=lattice-sdk.js
# vendor/lattice-browser.js: connect, from packages/sdk
cd packages/sdk && npx esbuild dist/index.js --bundle --format=esm --target=es2022 --outfile=lattice-browser.js \
  "--banner:js=/*! Lattice SDK, browser build | MIT License | Copyright (c) 2026 The Lattice Authors | Includes @noble/hashes and @noble/ed25519, MIT License, Copyright (c) Paul Miller */"
```

Two builds of a commit are byte-identical.

