//! The policy on a model of a chain applying Lattice's transaction rules
//! (spec 6.2, 6.3, 7.2, 7.4): cases by hand, then random hostile traffic.
use super::*;
use std::collections::{BTreeMap, BTreeSet};
type S = String;
fn who(n: usize) -> S { format!("bafyrei{}{}{}", (b'a' + (n % 8) as u8) as char, (b'a' + (n / 8) as u8) as char, "a".repeat(50)) }
#[derive(Clone, Debug, Default)]
struct Tx { signers: Vec<S>, actions: Vec<(S, Option<S>, Option<S>)>, coin: Vec<(S, i64)> }
fn head(o: &mut Vec<u8>, m: u8, n: u64) { let m = m << 5; match n { 0..=23 => o.push(m | n as u8), 24..=255 => o.extend([m | 24, n as u8]), 256..=65535 => { o.push(m | 25); o.extend((n as u16).to_be_bytes()) } 65536..=0xffff_ffff => { o.push(m | 26); o.extend((n as u32).to_be_bytes()) } _ => { o.push(m | 27); o.extend(n.to_be_bytes()) } } }
fn text(o: &mut Vec<u8>, s: &str) { head(o, 3, s.len() as u64); o.extend(s.as_bytes()); }
fn context(tx: &Tx, height: u64) -> Vec<u8> {
    let mut b = vec![]; head(&mut b, 5, 3);
    text(&mut b, "signers"); head(&mut b, 4, tx.signers.len() as u64); for s in &tx.signers { text(&mut b, s); }
    text(&mut b, "actions"); head(&mut b, 4, tx.actions.len() as u64);
    for (k, old, new) in &tx.actions {
        head(&mut b, 5, 1 + old.is_some() as u64 + new.is_some() as u64); text(&mut b, "key"); text(&mut b, k);
        if let Some(v) = old { text(&mut b, "oldValue"); text(&mut b, v); } if let Some(v) = new { text(&mut b, "newValue"); text(&mut b, v); }
    }
    text(&mut b, "accountActions"); head(&mut b, 4, tx.coin.len() as u64);
    for (o, d) in &tx.coin { head(&mut b, 5, 2); text(&mut b, "owner"); text(&mut b, o); text(&mut b, "delta"); if *d < 0 { head(&mut b, 1, (-1 - d) as u64) } else { head(&mut b, 0, *d as u64) } }
    let mut c = b"LWPCTX".to_vec(); c.extend([0, 2, 0, 1, 0]); c.extend(height.to_be_bytes()); c.extend([0; 8]); c.extend(0u32.to_be_bytes());
    let path = ["Nexus", "testnet", "market"]; c.extend((path.len() as u32).to_be_bytes()); for p in path { c.extend((p.len() as u32).to_be_bytes()); c.extend(p.as_bytes()); }
    c.push(1); c.extend((b.len() as u32).to_be_bytes()); c.extend(b); c
}
#[derive(Clone, Default)]
struct Chain { height: u64, state: BTreeMap<S, S>, coin: BTreeMap<S, i64> }
impl Chain {
    /// One block at height+1: takes each transaction in order, or says why not (Lattice 6.2, 6.3, 7.2, 7.4).
    fn mine(&mut self, txs: &[Tx]) -> Vec<Result<(), &'static str>> {
        let (h, prev) = (self.height + 1, self.state.clone());
        let (mut wrote, mut asserted) = (BTreeSet::new(), BTreeSet::new());
        let out = txs.iter().map(|t| {
            if !validate(&context(t, h), &mut [0; 256]) { return Err("policy"); }
            if t.actions.iter().any(|(k, o, _)| prev.get(k) != o.as_ref()) { return Err("stale"); }
            let (mut w, mut a) = (BTreeSet::new(), BTreeSet::new());
            for (k, o, n) in &t.actions { if o.is_some() && o == n { a.insert(k.clone()); } else if !w.insert(k.clone()) { return Err("duplicate"); } }
            if w.iter().any(|k| wrote.contains(k) || asserted.contains(k) || a.contains(k)) || a.iter().any(|k| wrote.contains(k)) { return Err("conflict"); }
            if t.coin.iter().any(|(o, d)| *d < 0 && !t.signers.contains(o)) { return Err("unsigned debit"); }
            if t.coin.iter().map(|c| c.1 as i128).sum::<i128>() > 0 { return Err("creates coin"); }
            let mut coin = self.coin.clone(); for (o, d) in &t.coin { *coin.entry(o.clone()).or_default() += d; }
            if coin.values().any(|v| *v < 0) { return Err("balance"); }
            self.coin = coin; for (k, _, n) in t.actions.iter().filter(|x| x.1 != x.2) { match n { Some(v) => self.state.insert(k.clone(), v.clone()), None => self.state.remove(k) }; }
            wrote.extend(w); asserted.extend(a); Ok(())
        }).collect();
        self.height = h; out
    }
    fn skip_to(&mut self, h: u64) { assert!(h > self.height); self.height = h - 1; self.mine(&[]); }
    fn one(&mut self, t: &Tx) -> Result<(), &'static str> { self.mine(&[t.clone()])[0] }
}
const RATE: u64 = 700; const PRICE: i64 = 50; const PERIOD: u64 = 100;
const APP: &str = "Nexus/testnet/app";
fn terms(sells: &str) -> S { format!("price {PRICE}\nperiod {PERIOD}\nthroughput 9\nstorage 9\nhashrate {RATE}\nsells {sells}\nunder Nexus\nunder Nexus/testnet") }
fn lv(g: usize, until: u64, b: usize) -> S { format!("{} {until} {} {RATE}", who(g), who(b)) }
fn lk(h: usize, path: &str) -> S { format!("lease/{}/{path}", who(h)) }
/// Buyer `b` writes the lease at host 0 and pays `pay`.
fn buy(c: &Chain, b: usize, path: &str, value: S, pay: i64) -> Tx {
    let ok = format!("offer/{}", who(0)); let o = c.state.get(&ok).cloned();
    Tx { signers: vec![who(b)], actions: vec![(ok, o.clone(), o), (lk(0, path), c.state.get(&lk(0, path)).cloned(), Some(value))], coin: vec![(who(b), -pay - 1), (who(0), pay)] }
}
fn set_offer(c: &Chain, new: Option<S>) -> Tx { let k = format!("offer/{}", who(0)); Tx { signers: vec![who(0)], actions: vec![(k.clone(), c.state.get(&k).cloned(), new)], coin: vec![(who(0), -1)] } }
fn drop_lease(c: &Chain, by: usize) -> Tx { Tx { signers: vec![who(by)], actions: vec![(lk(0, APP), c.state.get(&lk(0, APP)).cloned(), None)], coin: vec![(who(by), -1)] } }
fn market() -> Chain { let mut c = Chain { height: 9, ..Default::default() }; for i in 0..8 { c.coin.insert(who(i), 1_000_000); } let t = set_offer(&c, Some(terms("new"))); c.one(&t).unwrap(); c }
const G: usize = 20; const R: usize = 21;

#[test] fn race_loser_pays_nothing() {
    for order in [[0, 1], [1, 0]] {
        let mut c = market(); let u = c.height + 1 + PERIOD;
        let t = [buy(&c, 1, APP, lv(G, u, 1), 50), buy(&c, 2, APP, lv(R, u, 2), 50)];
        let r = c.mine(&[t[order[0]].clone(), t[order[1]].clone()]);
        assert_eq!(r, [Ok(()), Err("conflict")]);
        assert_eq!(c.coin[&who(order[1] + 1)], 1_000_000);
        assert_eq!(c.one(&t[order[1]]), Err("stale"));
        assert_eq!(c.coin[&who(order[1] + 1)], 1_000_000, "nor in a later block");
    }
}
#[test] fn different_paths_share_a_block() { let mut c = market(); let t = [buy(&c, 1, APP, lv(G, 111, 1), 50), buy(&c, 2, "Nexus/b", lv(R, 111, 2), 50)]; assert_eq!(c.mine(&t), [Ok(()), Ok(())]); }
#[test] fn expiry_boundary() {
    let mut c = market(); let t = buy(&c, 1, APP, lv(G, 111, 1), 50); c.one(&t).unwrap();
    c.skip_to(109); let mut early = c.clone();
    let rival = |c: &Chain| buy(c, 2, APP, lv(R, 211, 2), 50);
    let t = rival(&early); assert_eq!(early.one(&t), Err("policy"), "block 110 is still paid");
    let t = drop_lease(&c, 0); assert_eq!(c.one(&t), Err("policy"), "the host cannot drop a live lease");
    let t = rival(&c); assert_eq!(c.one(&t), Ok(()), "block 111 is not");
}
#[test] fn renew_early_late_and_by_a_stranger() {
    let mut c = market(); let t = buy(&c, 1, APP, lv(G, 111, 1), 50); c.one(&t).unwrap();
    let t = buy(&c, 3, APP, lv(G, 211, 1), 50); assert_eq!(c.one(&t), Ok(()), "a stranger may pay");
    let t = buy(&c, 3, APP, lv(G, 311, 3), 50); assert_eq!(c.one(&t), Err("policy"), "but not take it over");
    let t = buy(&c, 1, APP, lv(G, 312, 1), 50); assert_eq!(c.one(&t), Err("policy"), "101 blocks for one period");
    let t = buy(&c, 1, APP, lv(G, 210, 1), 50); assert_eq!(c.one(&t), Err("policy"), "never shortened");
    c.skip_to(499); let t = buy(&c, 1, APP, lv(G, 600, 1), 50); assert_eq!(c.one(&t), Ok(()), "lapsed: counted from now, block 500");
}
#[test] fn renewals_only() {
    let mut c = market(); let t = buy(&c, 1, APP, lv(G, 111, 1), 50); c.one(&t).unwrap();
    let t = set_offer(&c, Some(terms("renewals"))); c.one(&t).unwrap();
    let t = buy(&c, 2, "Nexus/b", lv(R, 112, 2), 50); assert_eq!(c.one(&t), Err("policy"));
    let t = buy(&c, 1, APP, lv(G, 211, 1), 50); assert_eq!(c.one(&t), Ok(()));
    c.skip_to(300); let t = buy(&c, 1, APP, lv(G, 401, 1), 50); assert_eq!(c.clone().one(&t), Ok(()), "a lapsed lease still renews until removed");
    let t = drop_lease(&c, 4); assert_eq!(c.one(&t), Ok(()), "anyone may remove it");
    let t = buy(&c, 1, APP, lv(G, 402, 1), 50); assert_eq!(c.one(&t), Err("policy"));
}
#[test] fn terms_change_under_a_buyer() {
    let mut c = market(); let b = buy(&c, 1, APP, lv(G, 111, 1), 50); let e = set_offer(&c, Some(terms("new").replace("price 50", "price 90")));
    assert_eq!(c.mine(&[e, b.clone()]), [Ok(()), Err("conflict")]); assert_eq!(c.one(&b), Err("stale")); assert_eq!(c.coin[&who(1)], 1_000_000);
}
#[test] fn offer_closed_keeps_leases() {
    let mut c = market(); let t = buy(&c, 1, APP, lv(G, 111, 1), 50); c.one(&t).unwrap(); let t = set_offer(&c, None); c.one(&t).unwrap();
    assert!(c.state.contains_key(&lk(0, APP))); let t = buy(&c, 1, APP, lv(G, 211, 1), 50); assert_eq!(c.one(&t), Err("policy"));
}
#[test] fn free_asserts_cannot_block_the_host() {
    let mut c = market(); let mut t = buy(&c, 1, APP, lv(G, 111, 1), 50); t.actions.pop(); t.coin.pop(); t.coin[0].1 = -1; assert_eq!(c.one(&t), Err("policy"));
}
#[test] fn nor_beside_a_removal() {
    // An expired lease's removal must not carry an offer assert either.
    let mut c = market(); let t = buy(&c, 1, APP, lv(G, 111, 1), 50); c.one(&t).unwrap(); c.skip_to(200);
    let mut t = drop_lease(&c, 1); let o = c.state[&format!("offer/{}", who(0))].clone(); t.actions.push((format!("offer/{}", who(0)), Some(o.clone()), Some(o))); assert_eq!(c.one(&t), Err("policy"));
}
#[test] fn late_landing() {
    let mut c = market(); let t = buy(&c, 1, APP, lv(G, 211, 1), 100);   // two periods, signed for block 11
    for (h, note) in [(11, "on time"), (12, "a block late"), (150, "a period late"), (900, "after it would have ended")] {
        let mut d = c.clone(); if h > 11 { d.skip_to(h - 1); } assert_eq!(d.one(&t), Ok(()), "{note}"); assert_eq!(d.coin[&who(0)] - c.coin[&who(0)], 100);
    }
    c.height = 8; assert_eq!(c.one(&t), Err("policy"), "a reorg to a lower tip refuses it until the height returns");
}
#[test] fn market_and_ancestors_not_for_sale() {
    let mut c = market();
    for p in ["Nexus/testnet", "Nexus/testnet/market", "Nexus", "Nexus/testnet/", "Nexus/testnet/a/b", "Nexus/other/a"] { let t = buy(&c, 1, p, lv(G, c.height + 1 + PERIOD, 1), 50); assert_eq!(c.one(&t), Err("policy"), "{p}"); }
    let t = buy(&c, 1, "Nexus/testnet/marketplace", lv(G, c.height + 1 + PERIOD, 1), 50); assert_eq!(c.one(&t), Ok(()));
}
#[test] fn genesis_contents() {
    let mut c = market(); let g = format!("genesis/{}/{}", who(0), who(G));
    let mut t = buy(&c, 1, APP, lv(G, 111, 1), 50); t.actions.push((g.clone(), None, Some("bytes".into()))); c.one(&t).unwrap();
    let mut spam = Tx { signers: vec![who(1)], actions: vec![(format!("genesis/{}/{}", who(0), who(R)), None, Some("x".into()))], coin: vec![(who(1), -1)] };
    assert_eq!(c.one(&spam), Err("policy"), "not without a lease");
    let mut t = buy(&c, 1, APP, lv(G, 211, 1), 50); t.actions.push(spam.actions[0].clone()); assert_eq!(c.one(&t), Err("policy"), "not with a renewal");
    spam.actions = vec![(g.clone(), Some("bytes".into()), None)]; assert_eq!(c.one(&spam), Err("policy"), "only the host removes it");
    spam.signers = vec![who(0)]; spam.coin = vec![(who(0), -1)]; assert_eq!(c.one(&spam), Ok(()));
}
#[test] fn two_leases_one_payment() {
    let mut c = market(); let two = |c: &Chain, pay| { let mut t = buy(c, 1, APP, lv(G, c.height + 1 + PERIOD, 1), pay); t.actions.push((lk(0, "Nexus/b"), None, Some(lv(R, c.height + 1 + PERIOD, 1)))); t };
    let t = two(&c, 50); assert_eq!(c.one(&t), Err("policy")); let t = two(&c, 100); assert_eq!(c.one(&t), Ok(()));
}
#[test] fn overflow() { let mut c = market(); for u in ["18446744073709551615", "18446744073709551616", "0111"] { let t = buy(&c, 1, APP, format!("{} {u} {} {RATE}", who(G), who(1)), 50); assert_eq!(c.one(&t), Err("policy")); } }
#[test] fn a_host_can_lease_to_itself_for_the_fee() { let mut c = market(); let mut t = buy(&c, 0, APP, lv(G, 111, 0), 50); assert_eq!(c.clone().one(&t), Err("policy"), "debit listed first"); t.coin.reverse(); assert_eq!(c.one(&t), Ok(()), "credit listed first"); assert_eq!(c.coin[&who(0)], 1_000_000 - 2); }
#[test] fn griefing_by_renewal_pays_for_the_victim() {
    let mut c = market(); let t = buy(&c, 1, APP, lv(G, 111, 1), 50); c.one(&t).unwrap(); let mine = buy(&c, 1, APP, lv(G, 211, 1), 50); let grief = buy(&c, 2, APP, lv(G, 112, 1), 50);
    assert_eq!(c.mine(&[grief, mine]), [Ok(()), Err("conflict")]); assert_eq!(c.coin[&who(2)], 1_000_000 - 51, "one block costs a whole period");
}

#[test] fn random_hostile_traffic() {
    let mut x = 0x9e3779b97f4a7c15u64; let mut r = move |n: u64| { x ^= x << 13; x ^= x >> 7; x ^= x << 17; x % n };
    let (mut ok, mut bad, mut starts, mut renews, mut takes, mut drops, mut later) = (0, 0, 0, 0, 0, 0, 0);
    let mut c = market();
    for _ in 0..200_000 {
        if r(400) == 0 { c = market(); }
        if r(6) == 0 { let to = c.height + 2 + r(400); c.skip_to(to); } if !c.state.contains_key(&format!("offer/{}", who(0))) { let t = set_offer(&c, Some(terms("new"))); let _ = c.one(&t); }
        let mut batch = vec![];
        for _ in 0..1 + r(3) {
            let (b, h) = (1 + r(5) as usize, c.height + 1); let path = [APP, "Nexus/b", "Nexus/testnet/c", "Nexus/testnet"][r(4) as usize];
            let old = c.state.get(&lk(0, path)).cloned(); let ou = old.as_ref().and_then(|v| v.split(' ').nth(1)?.parse::<u64>().ok()).unwrap_or(h);
            let n = 1 + r(3); let base = if r(2) == 0 { h } else { ou.max(h) }; let until = (base + n * PERIOD + r(3)).saturating_sub(r(4));
            let mut t = match r(12) { 0 => set_offer(&c, match r(4) { 0 => None, 1 => Some(terms("renewals")), _ => Some(terms("new")) }),
                1 => { let mut t = drop_lease(&c, b); t.actions[0] = (lk(0, path), old.clone(), None); t }
                _ => { let mut v = lv(G + r(3) as usize, until, b); if r(2) == 0 { if let Some(o) = &old { let p: Vec<_> = o.split(' ').collect(); v = format!("{} {until} {} {RATE}", p[0], p[2]); } } buy(&c, b, path, v, n as i64 * PRICE - (r(5) == 0) as i64) } };
            if r(15) == 0 { t.signers = vec![who(1 + r(5) as usize)]; } if r(30) == 0 && t.actions.len() > 1 { t.actions.remove(0); }
            batch.push(t);
        }
        for t in &batch { if validate(&context(t, c.height + 1), &mut [0; 256]) { let d = r(1000); assert!(validate(&context(t, c.height + 1 + d), &mut [0; 256]), "valid now, refused {d} blocks later: {t:?}"); later += 1; } }
        let prev = c.clone(); let res = c.mine(&batch); let h = c.height; let mut owed = 0i64; let mut paid = 0i64;
        for (t, res) in batch.iter().zip(&res) {
            if res.is_err() { bad += 1; continue; } ok += 1;
            for (o, d) in &t.coin { if *o == who(0) && !t.signers.contains(o) { paid += d; } }
            for (k, old, new) in t.actions.iter().filter(|a| a.0.starts_with("lease/")) {
                let p = |v: &S| { let p: Vec<_> = v.split(' ').collect(); (p[0].to_string(), p[1].parse::<u64>().unwrap(), p[2].to_string()) };
                let (old, new) = (old.as_ref().map(p), new.as_ref().map(p));
                assert!(!k.ends_with("/testnet"), "an ancestor was sold");
                if let Some((g, u, b)) = &old { if h < *u { let n = new.as_ref().expect("a live lease was removed"); assert!(n.0 == *g && n.2 == *b && n.1 > *u, "a live lease was taken or cut short"); } }
                let Some(n) = new else { drops += 1; continue; };
                let from = match &old { Some(o) if o.0 == n.0 => { renews += 1; o.1.max(h) } Some(_) => { takes += 1; h } None => { starts += 1; h } };
                let blocks = n.1.saturating_sub(from); let mut k = 0; while k * PERIOD < blocks { k += 1; } owed += k as i64 * PRICE;
            }
        }
        assert!(paid >= owed, "time given that nobody paid for: {paid} < {owed}");
        assert!(c.coin.values().sum::<i64>() <= prev.coin.values().sum::<i64>());
    }
    println!("blocks 200000, landed {ok}, refused {bad}; starts {starts}, renewals {renews}, takeovers {takes}, removals {drops}; still-valid-later checks {later}");
}
#[test] fn a_lease_already_over_is_not_free() {
    let mut c = market(); let t = buy(&c, 1, APP, lv(G, 5, 1), 0); assert_eq!(c.one(&t), Err("policy"));
    let t = buy(&c, 1, APP, lv(G, 5, 1), 50); assert_eq!(c.one(&t), Ok(()), "a period's price buys nothing: the buyer's loss");
}
#[test] fn the_promised_hashrate_is_the_offers_and_only_the_buyer_takes_less() {
    let at = |c: &Chain, b, until, rate: u64, buyer| { let v = format!("{} {until} {} {rate}", who(G), who(buyer)); buy(c, b, APP, v, 50) };
    let mut c = market();
    for wrong in [699, 701] { let t = at(&c, 1, 111, wrong, 1); assert_eq!(c.one(&t), Err("policy"), "the offer promises 700"); c.height -= 1; }
    let t = at(&c, 1, 111, 700, 1); c.one(&t).unwrap();
    let rate = |c: &mut Chain, r| { let t = set_offer(c, Some(terms("new").replace("hashrate 700", &format!("hashrate {r}")))); c.one(&t).unwrap(); };
    rate(&mut c, 900); let t = at(&c, 3, 211, 900, 1); assert_eq!(c.one(&t), Ok(()), "a stranger renews at a higher one");
    rate(&mut c, 100);
    assert!(c.state[&lk(0, APP)].ends_with(" 900"), "a lower offer leaves what was promised");
    let t = at(&c, 3, 311, 100, 1); assert_eq!(c.one(&t), Err("policy"), "but not at a lower one");
    let t = at(&c, 3, 311, 900, 1); assert_eq!(c.one(&t), Err("policy"), "nor at one the host no longer offers");
    let t = at(&c, 1, 311, 100, 1); assert_eq!(c.one(&t), Ok(()), "its buyer may");
}
