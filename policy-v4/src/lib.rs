//! The lease market's policy: the chain's state says who is owed what.
//!
//! - `offer/<host>`: the host writes, changes and deletes its terms (`offer`).
//!   Anyone else may only assert them unchanged, before a lease that pays that
//!   host: an assert and a write of one key cannot share a block, so a free
//!   one could hold off the host's edits.
//! - `lease/<host>/<path>`, `<genesis CID> <until> <buyer> <hashrate>
//!   <throughput> <storage>`: the host is paid to run that genesis at `<path>`
//!   in every block below `<until>`, and to see that the chain gets
//!   `<hashrate>` hashes a second, whoever mines it. That is a promise anyone
//!   can check from the chain's own blocks and nothing here enforces.
//!   `<throughput>` and `<storage>` are what the chain needs, in the offer's
//!   units: the host owes nothing to a genesis that needs more. None of the
//!   three is above the offer's.
//!   - It starts where there is none, or the last one ended, or its buyer
//!     signs it away. Two buyers of one path write one key, so the second
//!     never lands and pays nothing.
//!     A buyer may replace its own at a host that sells renewals only: that
//!     adds no chain.
//!   - It is renewed by anyone: the same genesis, buyer and needs, a later
//!     `until`. A higher hash rate is paid for from now, on all the time
//!     left; only the buyer takes a lower one. A renewal both sign hands it
//!     to another buyer, its time kept.
//!   - It is removed by its buyer, or by anyone once ended.
//! - `genesis/<host>/<path>`: what the host needs to start the chain, written
//!   or replaced right after that lease, signed by its buyer; deleted by the
//!   host. Printable ASCII, and small enough that a block holds the old and
//!   the new, and an operator's request holds either as JSON.
//!
//! In one transaction an offer's assert comes before its leases, and a genesis
//! right after its lease, so one pass checks it all, whatever it holds.
//!
//! Height only ever makes a transaction valid, never invalid (Lattice spec
//! A.3): one landing late buys less time for the same coin. What a genesis
//! holds is not read here: the buyer checks it before paying.
#![cfg_attr(not(test), no_std)]
use lattice_policy_rules::{decimal, is_address, transaction_body, Body, Signers};
lattice_policy_rules::lattice_policy_abi!(crate::validate);

/// The longest offer, name of a leased chain, and genesis, in bytes.
const OFFER_BYTES: usize = 2048;
const NAME_BYTES: usize = 64;
const GENESIS_BYTES: usize = 480_000;

pub fn validate(context: &[u8], scratch: &mut [u32]) -> bool {
    (|| {
        let height = u64::from_be_bytes(context.get(11..19)?.try_into().ok()?);
        let body = Body::parse(transaction_body(context)?)?;
        let signers = body.signers(scratch)?;
        check(&body, &signers, height, context)
    })().is_some()
}

/// A lease and an offer both name these: what the chain gets and needs, and the most the host gives and takes.
struct Size { hashrate: u64, throughput: u64, storage: u64 }
struct Lease<'a> { genesis: &'a [u8], until: u64, buyer: &'a [u8], size: Size }
struct Offer<'a> { price: u64, period: u64, size: Size, new: bool, under: &'a [u8] }

fn check(body: &Body, signers: &Signers, height: u64, context: &[u8]) -> Option<()> {
    let mut payments = body.payments()?;
    // The offer asserted last, with its host, and whether a lease has paid on it since.
    let (mut asserted, mut paid): (Option<(&[u8], Offer)>, bool) = (None, true);
    // The lease the last action wrote, `<host>/<path>`, and its buyer.
    let mut wrote: Option<(&[u8], &[u8])> = None;
    for action in body.actions()? {
        let action = action?;
        let last = wrote.take();
        let slash = action.key.iter().position(|&b| b == b'/')?;
        let (kind, id) = (&action.key[..slash], &action.key[slash + 1..]);
        let mut parts = id.splitn(2, |&b| b == b'/');
        let (host, path) = (address(parts.next()?)?, parts.next());
        match (kind, path) {
            (b"offer", None) if action.old_value.is_some() && action.old_value == action.new_value => {
                paid.then_some(())?;
                (asserted, paid) = (Some((host, offer(action.new_value?)?)), false);
            }
            (b"offer", None) => {
                signers.is_signer(host)?;
                if let Some(new) = action.new_value { offer(new)?; }
            }
            (b"lease", Some(path)) => {
                let old = match action.old_value { Some(v) => Some(lease(v)?), None => None };
                let over = old.as_ref().map_or(true, |o| o.until <= height || signers.is_signer(o.buyer).is_some());
                let Some(new) = action.new_value else {
                    (old.is_some() && over).then_some(())?;
                    continue;
                };
                let new = lease(new)?;
                let (_, terms) = asserted.as_ref().filter(|(h, _)| *h == host)?;
                sells(terms.under, path)?;
                outside_market(context, path)?;
                let (a, b) = (&new.size, &terms.size);
                (a.hashrate <= b.hashrate && a.throughput <= b.throughput && a.storage <= b.storage).then_some(())?;
                let own = old.as_ref().is_some_and(|o| o.buyer == new.buyer);
                let handed = old.as_ref().is_some_and(|o| signers.is_signer(o.buyer).is_some()) && signers.is_signer(new.buyer).is_some();
                let same = |o: &Lease| o.genesis == new.genesis && o.size.throughput == a.throughput && o.size.storage == a.storage;
                let from = match old {
                    Some(old) if same(&old) && (own || handed) => {   // renew
                        let (a, b) = (&old.size, &new.size);
                        (new.until > old.until).then_some(())?;
                        if b.hashrate < a.hashrate { signers.is_signer(old.buyer)?; }
                        if b.hashrate > a.hashrate { height } else { old.until.max(height) }
                    }
                    _ => {   // start
                        ((terms.new || own) && over).then_some(())?;
                        signers.is_signer(new.buyer)?;
                        height
                    }
                };
                // Whole periods, at least one: a late transaction stays valid, and nothing is free.
                let periods = new.until.saturating_sub(from).div_ceil(terms.period).max(1);
                payments.owe(host, periods.checked_mul(terms.price)?)?;
                (paid, wrote) = (true, Some((id, new.buyer)));
            }
            (b"genesis", Some(_)) => match action.new_value {
                Some(v) => {
                    let (lease, buyer) = last?;
                    (lease == id && v.len() <= GENESIS_BYTES && v.iter().all(|b| (b' '..=b'~').contains(b))).then_some(())?;
                    signers.is_signer(buyer)?;
                }
                None => signers.is_signer(host)?,
            },
            _ => return None,
        }
    }
    paid.then_some(())?;
    payments.finish()
}

fn lease(value: &[u8]) -> Option<Lease<'_>> {
    let mut p = value.split(|&b| b == b' ');
    let (genesis, until, buyer) = (address(p.next()?)?, decimal(p.next()?)?, address(p.next()?)?);
    let size = Size { hashrate: decimal(p.next()?)?, throughput: decimal(p.next()?)?, storage: decimal(p.next()?)? };
    p.next().is_none().then_some(Lease { genesis, until, buyer, size })
}

/// price, period, throughput, storage, hashrate, sells (new|renewals), then sorted `under` lines.
fn offer(text: &[u8]) -> Option<Offer<'_>> {
    (text.len() <= OFFER_BYTES).then_some(())?;
    let mut lines = text.splitn(7, |&b| b == b'\n');
    let mut next = |name: &[u8]| lines.next()?.strip_prefix(name);
    let price = decimal(next(b"price ")?).filter(|&n| n > 0)?;
    let period = decimal(next(b"period ")?).filter(|&n| n > 0)?;
    let (throughput, storage) = (decimal(next(b"throughput ")?)?, decimal(next(b"storage ")?)?);
    let hashrate = decimal(next(b"hashrate ")?)?;
    let new = match next(b"sells ")? { b"new" => true, b"renewals" => false, _ => return None };
    let under = lines.next()?;
    let mut last: Option<&[u8]> = None;
    for line in under.split(|&b| b == b'\n') {
        let path = line.strip_prefix(b"under ")?;
        path.split(|&b| b == b'/').all(|s| !s.is_empty()).then_some(())?;
        last.map_or(true, |l| l < path).then_some(())?;
        last = Some(path);
    }
    Some(Offer { price, period, size: Size { hashrate, throughput, storage }, new, under })
}

/// `path` is a chain named directly under one of the offer's: letters, digits, `-`, `_` and `.`, not first.
fn sells(under: &[u8], path: &[u8]) -> Option<()> {
    let at = path.iter().rposition(|&b| b == b'/')?;
    let name = &path[at + 1..];
    ((1..=NAME_BYTES).contains(&name.len()) && name[0] != b'.').then_some(())?;
    name.iter().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(b)).then_some(())?;
    under.split(|&b| b == b'\n').any(|l| l.strip_prefix(b"under ") == Some(&path[..at])).then_some(())
}

/// `path` is neither the market nor a chain above it.
fn outside_market(context: &[u8], path: &[u8]) -> Option<()> {
    let u32_at = |at: usize| Some(u32::from_be_bytes(context.get(at..at + 4)?.try_into().ok()?) as usize);
    let mut at = 27 + 4 + u32_at(27)?;
    let count = u32_at(at)?;
    at += 4;
    let mut parts = path.split(|&b| b == b'/');
    for _ in 0..count {
        let len = u32_at(at)?;
        match parts.next() {
            None => return None,   // the path ran out inside the market's own path
            Some(p) if p != context.get(at + 4..at + 4 + len)? => return Some(()),
            _ => at += 4 + len,
        }
    }
    parts.next().map(|_| ())
}

fn address(text: &[u8]) -> Option<&[u8]> { is_address(text).then_some(text) }

#[cfg(test)]
mod sim;
