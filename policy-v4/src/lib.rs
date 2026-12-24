//! The lease market's policy: the chain's state says who is owed what.
//!
//! - `offer/<host>`: the host writes, changes and deletes its terms (`offer`).
//!   Anyone else may only assert them unchanged, beside a lease that pays that
//!   host: an assert and a write of one key cannot share a block, so a free
//!   one could hold off the host's edits.
//! - `lease/<host>/<path>`, `<genesis CID> <until> <buyer> <hashrate>`: the
//!   host is paid to run that genesis at `<path>` in every block below
//!   `<until>`, and to see that the chain gets `<hashrate>` hashes a second,
//!   whoever mines it. That is the offer's rate, a promise anyone can check
//!   from the chain's own blocks and nothing here enforces; only the buyer
//!   renews at a lower one. It starts
//!   where there is none or the last one ended, is renewed by anyone (same
//!   genesis and buyer, a later `until`), and is removed by anyone once ended.
//!   Two buyers of one path write one key, so the second never lands and pays
//!   nothing.
//! - `genesis/<host>/<genesis CID>`: what the host needs to start the chain,
//!   written only beside a start naming it, deleted by the host.
//!
//! Height only ever makes a transaction valid, never invalid (Lattice spec
//! A.3): one landing late buys less time for the same coin. What a genesis
//! holds is not read here: the buyer checks it before paying.
#![cfg_attr(not(test), no_std)]
use lattice_policy_rules::{decimal, is_address, transaction_body, Action, Body, Signers};
lattice_policy_rules::lattice_policy_abi!(crate::validate);

pub fn validate(context: &[u8], scratch: &mut [u32]) -> bool {
    (|| {
        let height = u64::from_be_bytes(context.get(11..19)?.try_into().ok()?);
        let body = Body::parse(transaction_body(context)?)?;
        let signers = body.signers(scratch)?;
        check(&body, &signers, height, context)
    })().is_some()
}

struct Lease<'a> { genesis: &'a [u8], until: u64, buyer: &'a [u8], hashrate: u64 }
struct Offer<'a> { price: u64, period: u64, hashrate: u64, new: bool, under: &'a [u8] }

fn check(body: &Body, signers: &Signers, height: u64, context: &[u8]) -> Option<()> {
    let mut payments = body.payments()?;
    for action in body.actions()? {
        let action = action?;
        let mut key = action.key.splitn(3, |&b| b == b'/');
        let (kind, host, rest) = (key.next()?, address(key.next()?)?, key.next());
        match (kind, rest) {
            (b"offer", None) => {
                // Unchanged only beside a lease that pays this host: free asserts could block its edits.
                if is_assert(&action) { leases(body, host).next()?; }
                else {
                    signers.is_signer(host)?;
                    if let Some(new) = action.new_value { offer(new)?; }
                }
            }
            (b"lease", Some(path)) => {
                let old = match action.old_value { Some(v) => Some(lease(v)?), None => None };
                let Some(new) = action.new_value else {
                    (old?.until <= height).then_some(())?;   // remove: only once it has expired
                    continue;
                };
                let (new, terms) = (lease(new)?, asserted_offer(body, host)?);
                sells(terms.under, path)?;
                outside_market(context, path)?;
                (new.hashrate == terms.hashrate).then_some(())?;
                let from = match old {
                    Some(old) if old.genesis == new.genesis => {   // renew
                        (old.buyer == new.buyer && new.until > old.until).then_some(())?;
                        if new.hashrate < old.hashrate { signers.is_signer(old.buyer)?; }
                        old.until.max(height)
                    }
                    old => {   // start
                        (terms.new && old.map_or(true, |o| o.until <= height)).then_some(())?;
                        signers.is_signer(new.buyer)?;
                        height
                    }
                };
                // Whole periods, at least one: a late transaction stays valid, and nothing is free.
                let periods = new.until.saturating_sub(from).div_ceil(terms.period).max(1);
                payments.owe(host, periods.checked_mul(terms.price)?)?;
            }
            (b"genesis", Some(cid)) => {
                address(cid)?;
                match (action.old_value, action.new_value) {
                    (None, Some(_)) => {   // only beside a start naming it
                        leases(body, host).find(|a| {
                            let names = |v: Option<&[u8]>| v.and_then(lease).is_some_and(|l| l.genesis == cid);
                            names(a.new_value) && !names(a.old_value)
                        })?;
                    }
                    (Some(_), None) => signers.is_signer(host)?,
                    _ => return None,
                }
            }
            _ => return None,
        }
    }
    payments.finish()
}

/// The lease writes at `host` in this transaction that set a value.
fn leases<'a>(body: &Body<'a>, host: &'a [u8]) -> impl Iterator<Item = Action<'a>> {
    body.actions().into_iter().flatten().flatten().filter(move |a| {
        let mut key = a.key.splitn(3, |&b| b == b'/');
        key.next() == Some(b"lease") && key.next() == Some(host) && a.new_value.is_some()
    })
}

fn lease(value: &[u8]) -> Option<Lease<'_>> {
    let mut p = value.split(|&b| b == b' ');
    let l = Lease { genesis: address(p.next()?)?, until: decimal(p.next()?)?, buyer: address(p.next()?)?, hashrate: decimal(p.next()?)? };
    p.next().is_none().then_some(l)
}

/// price, period, throughput, storage, hashrate, sells (new|renewals), then sorted `under` lines.
fn offer(text: &[u8]) -> Option<Offer<'_>> {
    let mut lines = text.splitn(7, |&b| b == b'\n');
    let mut next = |name: &[u8]| lines.next()?.strip_prefix(name);
    let price = decimal(next(b"price ")?).filter(|&n| n > 0)?;
    let period = decimal(next(b"period ")?).filter(|&n| n > 0)?;
    decimal(next(b"throughput ")?)?;
    decimal(next(b"storage ")?)?;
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
    Some(Offer { price, period, hashrate, new, under })
}

fn sells(under: &[u8], path: &[u8]) -> Option<()> {
    let at = path.iter().rposition(|&b| b == b'/')?;
    (at + 1 < path.len()).then_some(())?;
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

fn is_assert(a: &Action) -> bool { a.old_value.is_some() && a.old_value == a.new_value }
fn asserted_offer<'a>(body: &Body<'a>, host: &[u8]) -> Option<Offer<'a>> {
    body.actions()?.flatten().find(|a| a.key.strip_prefix(b"offer/") == Some(host) && is_assert(a)).and_then(|a| offer(a.new_value?))
}
fn address(text: &[u8]) -> Option<&[u8]> { is_address(text).then_some(text) }

#[cfg(test)]
mod sim;
