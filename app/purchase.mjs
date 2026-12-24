// Buying the market's coin with the parent's, step by step, so that no step
// is lost or done twice: pay the seller's deposit on the parent (`pay`), see
// the receipt in a block (`receipt`), withdraw the coin on the market
// (`take`), see it withdrawn (`landing`), `done`. The purchase `p` is saved at
// each step and taken up again after a reload; each step first reads what the
// chains already say, since an answer can be lost though the payment landed.
import { receiptBody, withdrawalBody } from "../client/tx.mjs";

/** Raised when the buyer dismissed the purchase while it ran. */
export const DISMISSED = new Error("dismissed");

/** How long a transaction may go unseen before it is sent again. */
const RESEND = 120_000;

/**
 * Throws unless the sale `d` is open, for the coin it shows, on more than half
 * of the `others` that answer (reads of it, `() => Promise<bigint | undefined>`),
 * and on one at least: a page reads from one node, which can make up a sale.
 */
export async function confirmSale(d, others) {
  const answers = (await Promise.allSettled(others.map((read) => read()))).filter((a) => a.status === "fulfilled").map((a) => a.value);
  if (!answers.length) throw new Error("No second node could confirm this sale, so nothing was paid. Try again.");
  const open = answers.filter((a) => a === d.amountDeposited).length;
  if (2 * open <= answers.length) throw new Error("Other nodes do not show this sale as open, so nothing was paid. Try again in a minute.");
}

/**
 * Runs `p` (`{ deposit, step, buyer }`) to its end. `env`:
 * `r` (client/market.mjs's reader), `market`, `parent` (paths), `fee(chain)`,
 * `send(build, options)` (signs and sends, retrying), `resend(body)`,
 * `confirm(deposit)` (throws unless others see the sale), `save(message)`,
 * `alive()` (false once dismissed), `sleep`, `now`.
 */
export async function runPurchase(p, { r, market, parent, fee, send, resend, confirm, save, alive, sleep, now = Date.now }) {
  const d = p.deposit, directory = market.split("/").at(-1);
  const paid = () => r.receipt(parent, directory, d);
  const pause = async (ms) => { await sleep(ms); if (!alive()) throw DISMISSED; };
  const read = async (what) => { for (;;) { try { return await what(); } catch { await pause(5000); } } };
  // A refusal has a status; anything else may have been sent, its answer lost.
  const refused = (e) => e.status !== undefined;
  const receipt = () => receiptBody({ buyer: p.buyer, nonce: BigInt(p.pay.nonce), parentPath: parent.split("/"), directory, deposit: d, fee: BigInt(p.pay.fee) });

  if (p.step === "pay") {
    save("Checking the sale…");
    const who = await paid();
    if (who === p.buyer) p.step = "take";
    else if (who) throw new Error("Someone else already paid for this sale, so nothing was paid. Pick another.");
    else if (p.pay) { p.step = "receipt"; p.sentAt = 0; }
    else {
      if (await r.deposit(market, d) !== d.amountDeposited) throw new Error("This sale is no longer open, so nothing was paid. Pick another.");
      await confirm(d);
      if (!alive()) throw DISMISSED;
      try {
        await send(async () => {
          const { nonce } = await r.account(parent, p.buyer);
          // Saved before it is sent: whatever becomes of the answer, this same payment is the one looked for.
          p.pay = { nonce: String(nonce), fee: String(await fee(parent)) };
          save("Paying the seller…");
          return receipt();
        });
      } catch (e) {
        if (refused(e) || !p.pay) { delete p.pay; throw e; }
      }
      p.sentAt = now(); p.step = "receipt";
    }
  }

  if (p.step === "receipt") {
    save("Waiting for your payment to be in a block…");
    for (;;) {
      const who = await read(paid);
      if (who === p.buyer) break;
      if (who) throw new Error("Someone else paid for this sale first, and the chain takes one payment for it, so yours was not spent.");
      if (p.pay && now() - (p.sentAt ?? 0) > RESEND) {
        const { nonce } = await read(() => r.account(parent, p.buyer));
        if (nonce > BigInt(p.pay.nonce)) {
          // Its turn has passed: it is in a block now, or never will be.
          if (await read(paid) === p.buyer) break;
          delete p.pay; p.step = "pay";
          throw new Error("Another payment from this account took this one's place, so nothing was paid for this sale. Try again to pay for it.");
        }
        // Dropped by the node, maybe. The same nonce, so it can only land once.
        await resend(receipt()).catch(() => {});
        p.sentAt = now(); save("Still waiting for a block; sent your payment again.");
      }
      await pause(5000);
    }
    p.step = "take";
  }

  while (p.step === "take" || p.step === "landing") {
    if (p.step === "take") {
      save("Taking your coin on the market chain…");
      const gone = async () => (await r.deposit(market, d)) === 0n;
      const TAKEN = new Error("taken");
      try {
        // Paid by this account, so only it can have taken the coin.
        await send(async () => {
          if (!alive()) throw DISMISSED;
          if (await gone()) throw TAKEN;
          const { nonce } = await r.account(market, p.buyer);
          return withdrawalBody({ buyer: p.buyer, nonce, chainPath: market.split("/"), deposit: d, fee: await fee(market) });
        }, { tries: 200, onRetry: () => save("Waiting for the market chain to see your payment…") });
      } catch (e) { if (e !== TAKEN && (e === DISMISSED || refused(e))) throw e; }
      p.sentAt = now(); p.step = "landing";
    }
    save("Waiting for your coin to land…");
    while (p.step === "landing") {
      if (await read(() => r.deposit(market, d)) === 0n) p.step = "done";
      else { if (now() - (p.sentAt ?? 0) > RESEND) p.step = "take"; await pause(5000); }
    }
  }
}
