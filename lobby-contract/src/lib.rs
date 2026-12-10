//! Spore Lobby Freenet contract: one global chat room plus the radio stations their
//! DJs chose to list publicly. Messages are immutable; the room keeps the newest
//! `MAX_MESSAGES`. Stations keep the newest entry per peer.

use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const MAX_MESSAGES: usize = 200;
pub const MAX_STATIONS: usize = 64;
pub const MAX_TEXT_LEN: usize = 500;
pub const MAX_NICK_LEN: usize = 64;
pub const MAX_ID_LEN: usize = 128;
pub const MAX_STR_LEN: usize = 256;

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct ChatMessage {
    pub id: String,
    pub peer_id: String,
    pub nick: String,
    pub text: String,
    pub ts: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct PublicStation {
    pub peer_id: String,
    pub station_name: String,
    pub dj_name: String,
    pub genre: String,
    /// `spore:radio:<room>` link; empty once the DJ goes off air.
    pub link: String,
    pub ts: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct LobbyState {
    #[serde(default)]
    pub messages: BTreeMap<String, ChatMessage>,
    #[serde(default)]
    pub stations: BTreeMap<String, PublicStation>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct LobbySummary {
    pub messages: BTreeSet<String>,
    pub stations: BTreeMap<String, u64>,
}

fn err(m: &str) -> ContractError {
    ContractError::Other(m.into())
}

fn check_message(k: &str, m: &ChatMessage) -> Result<(), ContractError> {
    if k != m.id || m.id.is_empty() || m.id.len() > MAX_ID_LEN || m.peer_id.len() > MAX_ID_LEN {
        return Err(err("invalid message id"));
    }
    if m.nick.len() > MAX_NICK_LEN || m.text.is_empty() || m.text.len() > MAX_TEXT_LEN {
        return Err(err("invalid message"));
    }
    Ok(())
}

fn check_station(k: &str, s: &PublicStation) -> Result<(), ContractError> {
    if k != s.peer_id || k.is_empty() || k.len() > MAX_ID_LEN {
        return Err(err("invalid station peer_id"));
    }
    if [&s.station_name, &s.dj_name, &s.genre, &s.link]
        .iter()
        .any(|f| f.len() > MAX_STR_LEN)
    {
        return Err(err("station metadata too long"));
    }
    Ok(())
}

fn station_key(s: &PublicStation) -> (u64, &str, &str, &str, &str) {
    (s.ts, &s.link, &s.station_name, &s.dj_name, &s.genre)
}

/// Keep the `n` greatest entries by `rank`; union-then-top-n is commutative and associative.
fn keep_newest<V, R: Ord>(map: &mut BTreeMap<String, V>, n: usize, rank: impl Fn(&String, &V) -> R) {
    if map.len() <= n {
        return;
    }
    let mut ranked: Vec<(R, String)> = map.iter().map(|(k, v)| (rank(k, v), k.clone())).collect();
    ranked.sort_by(|a, b| b.cmp(a));
    let keep: BTreeSet<String> = ranked.into_iter().take(n).map(|(_, k)| k).collect();
    map.retain(|k, _| keep.contains(k));
}

pub fn merge(state: &mut LobbyState, inc: LobbyState) -> Result<(), ContractError> {
    for (k, m) in inc.messages {
        check_message(&k, &m)?;
        state.messages.entry(k).or_insert(m);
    }
    for (k, s) in inc.stations {
        check_station(&k, &s)?;
        let replace = state
            .stations
            .get(&k)
            .map_or(true, |cur| station_key(&s) > station_key(cur));
        if replace {
            state.stations.insert(k, s);
        }
    }
    keep_newest(&mut state.messages, MAX_MESSAGES, |k, m| (m.ts, k.clone()));
    keep_newest(&mut state.stations, MAX_STATIONS, |k, s| (s.ts, k.clone()));
    Ok(())
}

pub fn summarize(s: &LobbyState) -> LobbySummary {
    LobbySummary {
        messages: s.messages.keys().cloned().collect(),
        stations: s.stations.iter().map(|(k, v)| (k.clone(), v.ts)).collect(),
    }
}

pub fn delta(s: &LobbyState, peer: &LobbySummary) -> LobbyState {
    LobbyState {
        messages: s
            .messages
            .iter()
            .filter(|(k, _)| !peer.messages.contains(*k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        stations: s
            .stations
            .iter()
            .filter(|(k, v)| peer.stations.get(*k).map_or(true, |&ts| v.ts > ts))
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

pub struct SporeLobbyContract;

#[contract]
impl ContractInterface for SporeLobbyContract {
    fn validate_state(
        _p: Parameters<'static>,
        state: State<'static>,
        _r: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        let ok = de::<LobbyState>(state.as_ref()).is_ok_and(|s| {
            s.messages.len() <= MAX_MESSAGES
                && s.stations.len() <= MAX_STATIONS
                && s.messages.iter().all(|(k, m)| check_message(k, m).is_ok())
                && s.stations.iter().all(|(k, st)| check_station(k, st).is_ok())
        });
        Ok(if ok {
            ValidateResult::Valid
        } else {
            ValidateResult::Invalid
        })
    }

    fn update_state(
        _p: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        let mut cur: LobbyState = de(state.as_ref())?;
        for item in data {
            let parts: Vec<Vec<u8>> = match item {
                UpdateData::State(s) => vec![s.as_ref().to_vec()],
                UpdateData::Delta(d) => vec![d.as_ref().to_vec()],
                UpdateData::StateAndDelta { state, delta } => {
                    vec![state.as_ref().to_vec(), delta.as_ref().to_vec()]
                }
                _ => return Err(ContractError::InvalidUpdate),
            };
            for part in parts {
                merge(&mut cur, de(&part)?)?;
            }
        }
        Ok(UpdateModification::valid(State::from(ser(&cur)?)))
    }

    fn summarize_state(
        _p: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        Ok(StateSummary::from(ser(&summarize(&de(state.as_ref())?))?))
    }

    fn get_state_delta(
        _p: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        let d = delta(&de(state.as_ref())?, &de(summary.as_ref())?);
        if d.messages.is_empty() && d.stations.is_empty() {
            Ok(StateDelta::from(vec![]))
        } else {
            Ok(StateDelta::from(ser(&d)?))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(id: &str, ts: u64) -> LobbyState {
        let m = ChatMessage { id: id.into(), peer_id: "p".into(), nick: "n".into(), text: "hi".into(), ts };
        LobbyState { messages: [(id.to_string(), m)].into(), stations: BTreeMap::new() }
    }

    fn station(link: &str, ts: u64) -> LobbyState {
        let s = PublicStation { peer_id: "p".into(), link: link.into(), ts, ..Default::default() };
        LobbyState { messages: BTreeMap::new(), stations: [("p".to_string(), s)].into() }
    }

    #[test]
    fn merge_is_order_independent_and_bounded() {
        let parts: Vec<LobbyState> = (0..(MAX_MESSAGES as u64 + 20))
            .map(|i| msg(&format!("m{i}"), i))
            .chain([station("spore:radio:a", 5), station("", 9)])
            .collect();
        let mut a = LobbyState::default();
        for p in parts.iter().cloned() {
            merge(&mut a, p).unwrap();
        }
        let mut b = LobbyState::default();
        for p in parts.iter().rev().cloned() {
            merge(&mut b, p).unwrap();
        }
        assert_eq!(a, b);
        assert_eq!(a.messages.len(), MAX_MESSAGES);
        assert!(!a.messages.contains_key("m0"));
        assert_eq!(a.stations["p"].link, "");

        let d = delta(&a, &summarize(&b));
        assert!(d.messages.is_empty() && d.stations.is_empty());
    }

    #[test]
    fn rejects_oversized_text() {
        let mut s = msg("x", 1);
        s.messages.get_mut("x").unwrap().text = "a".repeat(MAX_TEXT_LEN + 1);
        assert!(merge(&mut LobbyState::default(), s).is_err());
    }
}
