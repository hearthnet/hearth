// What the seller reports each pass and `hearth status` prints once: both
// keys' balances, the chains it is paid to run, and the storage its sponsor
// has pinned against its budget (its `/terms`).
import { formatBytes } from "./hearth.mjs";

/** The host `self`'s live leases in `m` (`leaseMarket`): each path → the market block it is paid until. */
export const paidChains = (m, self) => new Map(m.leases.filter((l) => l.host === self && l.live).map((l) => [l.path, l.until]));

/** The report's storage line with a remote node (`--node`). */
export const REMOTE_STORAGE = "storage: not read with --node (the sponsor runs beside the remote node; run hearth status there)";

/**
 * The report's lines: `seller` and `sponsor` are `{ address, balance }` on
 * the market; `paid` as `paidChains` gives it; `sells` what its offer takes
 * now (undefined: none is on sale); `storage` the sponsor's `{ budget,
 * stored, held }` (`sponsorStorage`), undefined when it reports none, or a
 * line saying why it was not read.
 */
export function report({ market, height, seller, sponsor, paid, sells, storage }) {
  const chains = [...paid].map(([path, end]) => `${path} (to market block ${end})`);
  return [
    `market ${market} at block ${height}: the seller's key ${seller.address} holds ${seller.balance}; the sponsor's key ${sponsor.address} holds ${sponsor.balance} (its block rewards)`,
    sells === "new" ? "its offer takes new chains and renewals" : sells === "renewals" ? "its offer takes renewals only" : "it has no offer on sale",
    `paid to host ${chains.length ? `${chains.length}: ${chains.join(", ")}` : "no chain now"}`,
    typeof storage === "string" ? storage : storage
      ? `storage pinned by the sponsor: ${formatBytes(storage.stored, true)} of its ${formatBytes(storage.budget, true)} budget, ${formatBytes(storage.held, true)} held for uploads being paid, `
        + `${formatBytes(Math.max(0, storage.budget - storage.stored - storage.held), true)} left`
      : "storage: no sponsor reporting it on the sponsor port (not running yet, or older than its storage report)",
  ];
}
