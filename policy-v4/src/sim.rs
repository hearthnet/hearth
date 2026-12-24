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
fn lv(g: usize, until: u64, b: usize) -> S { format!("{} {until} {} {RATE} 9 9", who(g), who(b)) }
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
fn gk(path: &str) -> S { format!("genesis/{}/{path}", who(0)) }
/// `t`, then the genesis `value` at `path`.
fn carry(c: &Chain, mut t: Tx, path: &str, value: &str) -> Tx { let k = gk(path); t.actions.push((k.clone(), c.state.get(&k).cloned(), Some(value.into()))); t }
#[test] fn genesis_contents() {
    let mut c = market(); let t = carry(&c, buy(&c, 1, APP, lv(G, 111, 1), 50), APP, "garbage"); c.one(&t).unwrap();
    let alone = |c: &Chain, by, v: Option<&str>| Tx { signers: vec![who(by)], actions: vec![(gk(APP), c.state.get(&gk(APP)).cloned(), v.map(Into::into))], coin: vec![(who(by), -1)] };
    let t = alone(&c, 1, Some("x")); assert_eq!(c.one(&t), Err("policy"), "not without a lease");
    let t = carry(&c, buy(&c, 2, "Nexus/b", lv(G, c.height + 101, 2), 50), APP, "x"); assert_eq!(c.one(&t), Err("policy"), "nor beside another path's, whatever genesis it names");
    let t = carry(&c, buy(&c, 2, APP, lv(G, 211, 1), 50), APP, "x"); assert_eq!(c.one(&t), Err("policy"), "nor by a stranger who renews");
    let t = carry(&c, buy(&c, 1, APP, lv(G, 211, 1), 50), APP, "the genesis"); assert_eq!(c.one(&t), Ok(()), "its buyer sends it again");
    let mut t = carry(&c, buy(&c, 1, APP, lv(G, 311, 1), 50), APP, "x"); t.actions.swap(1, 2); assert_eq!(c.one(&t), Err("policy"), "only right after its lease");
    let t = alone(&c, 1, None); assert_eq!(c.one(&t), Err("policy"), "only the host removes it");
    let t = alone(&c, 0, None); assert_eq!(c.one(&t), Ok(()));
    let t = carry(&c, buy(&c, 1, APP, lv(G, 311, 1), 50), APP, "again"); assert_eq!(c.one(&t), Ok(())); c.skip_to(400);
    let t = carry(&c, buy(&c, 2, APP, lv(R, 500, 2), 50), APP, "bob's"); assert_eq!(c.one(&t), Ok(()), "one left behind does not stop the next buyer");
}
#[test] fn a_buyer_may_change_or_leave_its_own_live_lease() {
    let mut c = market(); let t = buy(&c, 1, APP, lv(G, 1011, 1), 500); c.one(&t).unwrap();
    let signed = |c: &Chain, by: Vec<usize>, v: Option<S>, pay: i64| { let mut t = buy(c, by[0], APP, v.clone().unwrap_or_default(), pay); t.signers = by.iter().map(|&b| who(b)).collect(); if v.is_none() { t.actions = vec![(lk(0, APP), c.state.get(&lk(0, APP)).cloned(), None)]; t.coin.truncate(1); } t };
    let h = c.height + 1;
    for (by, v, pay, want, note) in [
        (vec![2], Some(lv(R, h + 100, 2)), 50, Err("policy"), "a stranger does not take it"), (vec![0], Some(lv(R, h + 100, 0)), 50, Err("policy"), "nor the host"),
        (vec![2], Some(lv(G, h + 100, 2)), 50, Err("policy"), "nor the same genesis for another buyer"), (vec![0], None, 0, Err("policy"), "nor does the host remove it"),
        (vec![1], Some(lv(R, h + 100, 1)), 50, Ok(()), "another genesis, paid from now"), (vec![1], Some(lv(R, h + 1000, 1)), 450, Err("policy"), "the time left does not carry over"),
        (vec![1], Some(lv(G, h + 100, 2)), 50, Err("policy"), "the new buyer signs too"), (vec![1, 2], Some(lv(G, 1012, 2)), 50, Ok(()), "both sign: handed on, its time kept"), (vec![1, 2], Some(lv(G, 1112, 2)), 50, Err("policy"), "a period buys a period"), (vec![1], Some(lv(G, 1012, 2)), 50, Err("policy"), "not to one who did not sign"), (vec![2], Some(lv(G, 1012, 2)), 50, Err("policy"), "nor by one"), (vec![1, 2], Some(lv(G, h + 100, 2)), 50, Err("policy"), "never shortened"),
        (vec![1], Some(lv(G, h + 100, 1).replace("9 9", "8 9")), 50, Ok(()), "its needs corrected, paid from now"), (vec![2], Some(lv(G, 1111, 1).replace("9 9", "8 9")), 50, Err("policy"), "by nobody else"),
        (vec![1], None, 0, Ok(()), "left")] { let mut d = c.clone(); let t = signed(&d, by, v, pay); assert_eq!(d.one(&t), want, "{note}"); }
}
#[test] fn a_full_host_still_lets_a_buyer_correct_its_own() {
    let mut c = market(); let t = buy(&c, 1, APP, lv(G, 1011, 1), 500); c.one(&t).unwrap(); let t = set_offer(&c, Some(terms("renewals"))); c.one(&t).unwrap();
    for at in [c.height + 1, 1500] { let mut d = c.clone(); if at > d.height + 1 { d.skip_to(at - 1); }
        let t = buy(&d, 2, APP, lv(R, at + 100, 2), 50); assert_eq!(d.clone().one(&t), Err("policy"), "nobody else"); let t = buy(&d, 1, APP, lv(R, at + 100, 1), 50); assert_eq!(d.one(&t), Ok(())); }
}
#[test] fn a_genesis_can_always_be_replaced_and_deleted() {
    let c = market(); let at = |v: String| { let mut t = buy(&c, 1, APP, lv(G, 111, 1), 50); t.actions.push((gk(APP), None, Some(v))); c.clone().one(&t).is_ok() };
    assert!(at("x".repeat(480_000)) && !at("x".repeat(480_001)) && at(" {\"~\"}".into()));
    for bad in ["\u{1}", "\n", "\u{7f}", "\u{e9}"] { assert!(!at(bad.into()), "{bad:?}"); }
}
#[test] fn a_lease_says_what_its_chain_needs() {
    let mut c = market(); let v = |until: u64, size: &str| format!("{} {until} {} {size}", who(G), who(1));
    for (size, want) in [("700 9 9", Ok(())), ("0 0 0", Ok(())), ("701 9 9", Err("policy")), ("700 10 9", Err("policy")), ("700 9 10", Err("policy")), ("700 9", Err("policy")), ("700 9 9 9", Err("policy")), ("700 09 9", Err("policy"))] { let mut d = c.clone(); let t = buy(&d, 1, APP, v(111, size), 50); assert_eq!(d.one(&t), want, "{size}"); }
    let t = buy(&c, 1, APP, v(111, "700 5 5"), 50); c.one(&t).unwrap();
    for size in ["700 6 5", "700 5 4"] { let mut t = buy(&c, 1, APP, v(211, size), 50); t.signers = vec![who(3)]; t.coin[0].0 = who(3); assert_eq!(c.clone().one(&t), Err("policy"), "nobody but its buyer changes them"); }
    let t = set_offer(&c, Some(terms("new").replace("storage 9", "storage 5").replace("throughput 9", "throughput 5"))); c.one(&t).unwrap();
    let t = buy(&c, 1, APP, v(211, "700 5 5"), 50); assert_eq!(c.clone().one(&t), Ok(()), "smaller limits that still take it");
    let t = set_offer(&c, Some(terms("new").replace("storage 9", "storage 4"))); c.one(&t).unwrap();
    let t = buy(&c, 1, APP, v(211, "700 5 5"), 50); assert_eq!(c.one(&t), Err("policy"), "and ones that do not");
}
#[test] fn names_a_node_can_host() {
    let c = market(); let long = "a".repeat(64);
    for (name, ok) in [("app-1_B.x", true), (&long[..], true), (&format!("{long}a")[..], false), (".", false), ("..", false), (".app", false), ("a b", false), ("a%2Fb", false), ("a\nb", false), ("\u{e9}", false), ("a\"", false)] {
        let t = buy(&c, 1, &format!("Nexus/{name}"), lv(G, 111, 1), 50); assert_eq!(c.clone().one(&t).is_ok(), ok, "{name:?}");
    }
}
#[test] fn one_order_and_no_offer_left_unpaid() {
    let mut c = market(); let mut t = buy(&c, 1, APP, lv(G, 111, 1), 50); t.actions.swap(0, 1); assert_eq!(c.one(&t), Err("policy"), "the offer first");
    let mut t = buy(&c, 1, APP, lv(G, 112, 1), 50); let again = t.actions[0].clone(); t.actions.push(again); assert_eq!(c.one(&t), Err("policy"), "asserted again, unpaid");
    let t = set_offer(&c, Some(format!("{}{}", terms("new"), "/x".repeat(1000)))); assert_eq!(c.one(&t), Err("policy"), "an offer too long to read for every lease");
}
#[test] fn only_the_host_writes_its_offer_and_only_a_readable_one() {
    let c = market(); let set = |by: usize, new: Option<S>| { let mut t = set_offer(&c, new); t.signers = vec![who(by)]; t.coin = vec![(who(by), -1)]; t };
    for new in [Some(terms("new").replace("price 50", "price 1")), None] { assert_eq!(c.clone().one(&set(1, new.clone())), Err("policy"), "a stranger"); assert_eq!(c.clone().one(&set(0, new)), Ok(())); }
    for (a, b) in [("price 50", "price 0"), ("price 50", "price 050"), ("period 100", "period 0"), ("sells new", "sells all"), ("under Nexus\nunder Nexus/testnet", "under Nexus/testnet\nunder Nexus"), ("under Nexus\nunder Nexus/testnet", "under Nexus\nunder Nexus"),
        ("under Nexus\n", "under \n"), ("under Nexus\n", "under Nexus//a\n"), ("storage 9\n", ""), ("under Nexus/testnet", "under Nexus/testnet\n")] { assert!(terms("new").contains(a)); assert_eq!(c.clone().one(&set(0, Some(terms("new").replace(a, b)))), Err("policy"), "{b:?}"); }
}
#[test] fn each_host_is_leased_on_its_own_offer_and_none_is_asserted_for_nothing() {
    let mut c = market(); let (k, cheap) = (format!("offer/{}", who(5)), terms("new").replace("price 50", "price 1"));
    c.one(&Tx { signers: vec![who(5)], actions: vec![(k.clone(), None, Some(cheap.clone()))], coin: vec![(who(5), -1)] }).unwrap();
    let h = c.height + 1; let other = (k.clone(), Some(cheap.clone()), Some(cheap.clone())); let both = (lk(5, APP), None, Some(lv(G, h + 100, 1)));
    let mut t = buy(&c, 1, APP, lv(G, h + 100, 1), 50); t.actions[0] = other.clone(); t.coin = vec![(who(1), -2), (who(0), 1)]; assert_eq!(c.clone().one(&t), Err("policy"), "host 0 at host 5's price");
    let mut t = buy(&c, 1, APP, lv(G, h + 100, 1), 50); t.actions.insert(0, other.clone()); assert_eq!(c.clone().one(&t), Err("policy"), "host 5's offer held off its edits, unpaid");
    let mut t = buy(&c, 1, APP, lv(G, h + 100, 1), 50); t.actions.push(other.clone()); assert_eq!(c.clone().one(&t), Err("policy"), "nor after a paid one");
    t.actions.push(both); t.coin = vec![(who(1), -52), (who(0), 50), (who(5), 1)]; assert_eq!(c.clone().one(&t), Ok(()), "both paid");
    let mut late = t.clone(); late.actions.insert(3, (gk(APP), None, Some("x".into()))); assert_eq!(c.clone().one(&late), Err("policy"), "nor after another offer");
    t.actions.push((gk(APP), None, Some("x".into()))); assert_eq!(c.clone().one(&t), Err("policy"), "a genesis right after its own lease only");
}
#[test] fn two_leases_one_payment() {
    let mut c = market(); let two = |c: &Chain, pay| { let mut t = buy(c, 1, APP, lv(G, c.height + 1 + PERIOD, 1), pay); t.actions.push((lk(0, "Nexus/b"), None, Some(lv(R, c.height + 1 + PERIOD, 1)))); t };
    let t = two(&c, 50); assert_eq!(c.one(&t), Err("policy")); let t = two(&c, 100); assert_eq!(c.one(&t), Ok(()));
}
#[test] fn overflow() { let mut c = market(); for u in ["18446744073709551615", "18446744073709551616", "0111"] { let t = buy(&c, 1, APP, format!("{} {u} {} {RATE} 9 9", who(G), who(1)), 50); assert_eq!(c.one(&t), Err("policy")); } }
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
                _ => { let mut v = lv(G + r(3) as usize, until, b); if r(2) == 0 { if let Some(o) = &old { let p: Vec<_> = o.split(' ').collect(); v = format!("{} {until} {} {RATE} 9 9", p[0], p[2]); } } buy(&c, b, path, v, n as i64 * PRICE - (r(5) == 0) as i64) } };
            if r(15) == 0 { t.signers = vec![who(1 + r(5) as usize)]; } if r(8) == 0 { let s = who(1 + r(5) as usize); if !t.signers.contains(&s) { t.signers.push(s); } } if r(30) == 0 && t.actions.len() > 1 { t.actions.remove(0); }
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
                if let Some((g, u, b)) = &old { if h < *u && !t.signers.contains(b) { let n = new.as_ref().expect("a live lease was removed"); assert!(n.0 == *g && n.2 == *b && n.1 > *u, "a live lease was taken or cut short"); } }
                let Some(n) = new else { drops += 1; continue; };
                let from = match &old { Some(o) if o.0 == n.0 && (o.2 == n.2 || t.signers.contains(&o.2)) => { renews += 1; o.1.max(h) } Some(_) => { takes += 1; h } None => { starts += 1; h } };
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
#[test] fn a_higher_rate_is_paid_for_and_only_the_buyer_takes_less() {
    let at = |c: &Chain, b, until, rate: u64, pay| { let v = format!("{} {until} {} {rate} 9 9", who(G), who(1)); buy(c, b, APP, v, pay) };
    let mut c = market(); let t = at(&c, 1, 1011, 700, 500); c.one(&t).unwrap();
    let rate = |c: &mut Chain, r| { let t = set_offer(c, Some(terms("new").replace("hashrate 700", &format!("hashrate {r}")))); c.one(&t).unwrap(); };
    rate(&mut c, 900);
    let t = at(&c, 3, 1012, 900, 50); assert_eq!(c.clone().one(&t), Err("policy"), "not on ten periods for one period's price");
    let h = c.height + 1; let t = at(&c, 3, 1012, 900, ((1012 - h).div_ceil(PERIOD) * 50) as i64); assert_eq!(c.clone().one(&t), Ok(()), "a stranger may, paying for all of them");
    let t = at(&c, 3, 1111, 700, 50); assert_eq!(c.one(&t), Ok(()), "or renews at the rate it had");
    rate(&mut c, 100); assert!(c.state[&lk(0, APP)].contains(" 700 "), "a lower offer leaves what was promised");
    let t = at(&c, 3, 1211, 100, 50); assert_eq!(c.clone().one(&t), Err("policy"), "a stranger does not lower it");
    let t = at(&c, 3, 1211, 700, 50); assert_eq!(c.clone().one(&t), Err("policy"), "nor buys what the host no longer offers");
    let t = at(&c, 1, 1211, 100, 50); assert_eq!(c.one(&t), Ok(()), "its buyer may");
}
