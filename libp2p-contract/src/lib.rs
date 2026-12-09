//! Spore libp2p directory contract: where each Spore peer can be reached over libp2p
//! (its libp2p PeerId and multiaddrs, including relay circuits and onion addresses).
//!
//! Kept separate from the P2P directory contract so that contract (and its key) stays unchanged:
//! clients without libp2p keep seeing everyone, and libp2p-mode clients read both.

use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const MAX_PEERS: usize = 256;
pub const MAX_ADDRS: usize = 16;
pub const MAX_ID_LEN: usize = 128;
pub const MAX_ADDR_LEN: usize = 512;

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct Libp2pEntry {
    /// The Spore peer id (the key in the P2P directory).
    pub peer_id: String,
    /// libp2p PeerId (base58), the identity the connection authenticates.
    pub libp2p_id: String,
    /// Multiaddrs to dial, best first; may include `/p2p-circuit` and `/onion3` addresses.
    #[serde(default)]
    pub addrs: Vec<String>,
    pub ts: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct Libp2pDirectory {
    #[serde(default)]
    pub peers: BTreeMap<String, Libp2pEntry>,
}

/// Per peer: the timestamp of the entry we have.
pub type Summary = BTreeMap<String, u64>;

fn check(key: &str, e: &Libp2pEntry) -> Result<(), ContractError> {
    let ok = !key.is_empty()
        && key == e.peer_id
        && key.len() <= MAX_ID_LEN
        && !e.libp2p_id.is_empty()
        && e.libp2p_id.len() <= MAX_ID_LEN
        && e.addrs.len() <= MAX_ADDRS
        && e.addrs.iter().all(|a| !a.is_empty() && a.len() <= MAX_ADDR_LEN);
    if ok {
        Ok(())
    } else {
        Err(ContractError::Other(format!("invalid libp2p entry for {key:?}")))
    }
}

/// Newest entry per peer wins (ties broken by content, so merging is order-independent);
/// beyond MAX_PEERS the oldest entries are dropped.
pub fn merge(state: &mut Libp2pDirectory, incoming: Libp2pDirectory) -> Result<(), ContractError> {
    for (key, entry) in incoming.peers {
        check(&key, &entry)?;
        let newer = state.peers.get(&key).is_none_or(|cur| (entry.ts, &entry.libp2p_id, &entry.addrs) > (cur.ts, &cur.libp2p_id, &cur.addrs));
        if newer {
            state.peers.insert(key, entry);
        }
    }
    if state.peers.len() > MAX_PEERS {
        let mut by_age: Vec<(u64, String)> = state.peers.iter().map(|(k, v)| (v.ts, k.clone())).collect();
        by_age.sort_unstable_by(|a, b| b.cmp(a));
        let keep: std::collections::BTreeSet<String> = by_age.into_iter().take(MAX_PEERS).map(|(_, k)| k).collect();
        state.peers.retain(|k, _| keep.contains(k));
    }
    Ok(())
}

pub fn summarize(state: &Libp2pDirectory) -> Summary {
    state.peers.iter().map(|(k, v)| (k.clone(), v.ts)).collect()
}

pub fn delta(state: &Libp2pDirectory, theirs: &Summary) -> Libp2pDirectory {
    Libp2pDirectory {
        peers: state
            .peers
            .iter()
            .filter(|(k, v)| theirs.get(*k).is_none_or(|&ts| v.ts > ts))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    }
}

fn de<T: for<'a> Deserialize<'a> + Default>(b: &[u8]) -> Result<T, ContractError> {
    if b.is_empty() {
        return Ok(T::default());
    }
    serde_json::from_slice(b).map_err(|e| ContractError::Deser(e.to_string()))
}

fn ser<T: Serialize>(v: &T) -> Result<Vec<u8>, ContractError> {
    serde_json::to_vec(v).map_err(|e| ContractError::Deser(e.to_string()))
}

pub struct SporeLibp2pContract;

#[contract]
impl ContractInterface for SporeLibp2pContract {
    fn validate_state(
        _p: Parameters<'static>,
        state: State<'static>,
        _r: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        let ok = de::<Libp2pDirectory>(state.as_ref())
            .is_ok_and(|s| s.peers.len() <= MAX_PEERS && s.peers.iter().all(|(k, v)| check(k, v).is_ok()));
        Ok(if ok { ValidateResult::Valid } else { ValidateResult::Invalid })
    }

    fn update_state(
        _p: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        let mut cur: Libp2pDirectory = de(state.as_ref())?;
        for item in data {
            let parts: Vec<Vec<u8>> = match item {
                UpdateData::State(s) => vec![s.as_ref().to_vec()],
                UpdateData::Delta(d) => vec![d.as_ref().to_vec()],
                UpdateData::StateAndDelta { state, delta } => vec![state.as_ref().to_vec(), delta.as_ref().to_vec()],
                _ => return Err(ContractError::InvalidUpdate),
            };
            for part in parts {
                merge(&mut cur, de(&part)?)?;
            }
        }
        Ok(UpdateModification::valid(State::from(ser(&cur)?)))
    }

    fn summarize_state(_p: Parameters<'static>, state: State<'static>) -> Result<StateSummary<'static>, ContractError> {
        Ok(StateSummary::from(ser(&summarize(&de(state.as_ref())?))?))
    }

    fn get_state_delta(
        _p: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        let d = delta(&de(state.as_ref())?, &de(summary.as_ref())?);
        Ok(StateDelta::from(if d.peers.is_empty() { vec![] } else { ser(&d)? }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(peer: &str, ts: u64, addr: &str) -> Libp2pDirectory {
        let e = Libp2pEntry { peer_id: peer.into(), libp2p_id: "12D3KooW".into(), addrs: vec![addr.into()], ts };
        Libp2pDirectory { peers: [(peer.to_owned(), e)].into() }
    }

    #[test]
    fn newest_entry_wins_in_any_order() {
        let (old, new) = (entry("a", 1, "/ip4/1.1.1.1/tcp/1"), entry("a", 2, "/ip4/2.2.2.2/tcp/2"));
        let mut x = Libp2pDirectory::default();
        merge(&mut x, old.clone()).unwrap();
        merge(&mut x, new.clone()).unwrap();
        let mut y = Libp2pDirectory::default();
        merge(&mut y, new.clone()).unwrap();
        merge(&mut y, old).unwrap();
        assert_eq!(x, y);
        assert_eq!(x, new);
        assert!(delta(&x, &summarize(&x)).peers.is_empty());
        assert_eq!(delta(&x, &Summary::new()), new);
    }

    #[test]
    fn rejects_bad_entries_and_caps_size() {
        let mut d = Libp2pDirectory::default();
        let mut bad = entry("a", 1, "/ip4/1.1.1.1/tcp/1");
        bad.peers.get_mut("a").unwrap().peer_id = "b".into();
        assert!(merge(&mut d, bad).is_err(), "key must match peer_id");
        let mut many = entry("a", 1, "x");
        many.peers.get_mut("a").unwrap().addrs = vec!["x".into(); MAX_ADDRS + 1];
        assert!(merge(&mut d, many).is_err());
        for i in 0..MAX_PEERS + 5 {
            merge(&mut d, entry(&format!("p{i}"), i as u64, "/ip4/1.1.1.1/tcp/1")).unwrap();
        }
        assert_eq!(d.peers.len(), MAX_PEERS);
        assert!(!d.peers.contains_key("p0"), "oldest dropped");
    }
}
