//! Verifies Freenet pointer-contract records (freenet-core#5194): the author-signed record telling
//! clients which code hash of a contract is current, so a contract can change without stranding
//! them. Reimplements the published wire format (freenet-migrate's contracts/pointer-contract,
//! TEST-VECTORS.md); signing lives in scripts/pointer.mjs.
//!
//! * Params: author_verifying_key (32) ‖ app_id (1..=64 of `a-z 0-9 . - _`)
//! * State: version (u32 BE) ‖ code_hash (32) ‖ signature (64), exactly 100 bytes
//! * Signed message: "freenet-pointer/state-v1" ‖ params ‖ version_be ‖ code_hash, checked with
//!   ed25519-dalek's verify_strict, the same rules the pointer contract applies.

use ed25519_dalek::{Signature, VerifyingKey};
use serde::Serialize;

const DOMAIN: &[u8] = b"freenet-pointer/state-v1";
const KEY_LEN: usize = 32;
const STATE_LEN: usize = 4 + 32 + 64;
const MAX_APP_ID_LEN: usize = 64;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PointerRecord {
    pub version: u32,
    /// The current code hash; all zeros means the author withdrew the app.
    pub code_hash: Vec<u8>,
    pub withdrawn: bool,
}

/// `y >= 2^255 - 19` once the sign bit is cleared: a non-canonical encoding that
/// `VerifyingKey::from_bytes` would accept but the contract rejects.
fn non_canonical(key: &[u8; KEY_LEN]) -> bool {
    key[31] & 0x7f == 0x7f && key[1..31].iter().all(|b| *b == 0xff) && key[0] >= 0xed
}

pub fn verify(params: &[u8], state: &[u8]) -> Result<PointerRecord, String> {
    if params.len() <= KEY_LEN || params.len() > KEY_LEN + MAX_APP_ID_LEN {
        return Err("pointer params have the wrong length".into());
    }
    let (key, app_id) = params.split_at(KEY_LEN);
    if !app_id.iter().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'-' | b'_')) {
        return Err("pointer app_id has characters outside a-z 0-9 . - _".into());
    }
    let key: [u8; KEY_LEN] = key.try_into().expect("split at KEY_LEN");
    if non_canonical(&key) {
        return Err("pointer author key is not canonically encoded".into());
    }
    let key = VerifyingKey::from_bytes(&key).map_err(|e| format!("pointer author key: {e}"))?;
    if key.is_weak() {
        return Err("pointer author key is small-order".into());
    }

    if state.len() != STATE_LEN {
        return Err(format!("pointer record is {} bytes, not {STATE_LEN}", state.len()));
    }
    let version = u32::from_be_bytes(state[..4].try_into().expect("4 bytes"));
    if version == 0 || version == u32::MAX {
        return Err(format!("pointer version {version} is reserved"));
    }
    let (code_hash, signature) = state[4..].split_at(32);
    if signature.iter().all(|b| *b == 0) {
        return Err("pointer record was never signed".into());
    }
    let signature = Signature::from_bytes(signature.try_into().expect("64 bytes"));
    let message = [DOMAIN, params, &state[..4], code_hash].concat();
    key.verify_strict(&message, &signature).map_err(|_| "pointer signature doesn't verify".to_string())?;
    Ok(PointerRecord { version, code_hash: code_hash.to_vec(), withdrawn: code_hash.iter().all(|b| *b == 0) })
}

/// Verifies a pointer record locally: never trust the node that served it.
#[tauri::command]
pub fn verify_contract_pointer(params: Vec<u8>, state: Vec<u8>) -> Result<PointerRecord, String> {
    verify(&params, &state)
}

#[cfg(test)]
mod tests {
    //! The published test vectors (freenet-migrate contracts/pointer-contract/TEST-VECTORS.md).
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn hex(s: &str) -> Vec<u8> {
        let s: String = s.split_whitespace().collect();
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    const KEY: &str = "8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c";
    const SIG: &str = "ee3c33cf7bac4f2c2dc4d3a0eff2300a12174d44084f340d6d68c98d63a63953
                       5fece9eed85c2218af2ba566bda24f4c63ec2fca140f6a35bc6230811f27a10d";

    fn params() -> Vec<u8> {
        [hex(KEY), b"river.room-contract".to_vec()].concat()
    }

    fn state() -> Vec<u8> {
        [hex("00000007"), vec![0xaa; 32], hex(SIG)].concat()
    }

    #[test]
    fn published_vector_verifies_and_signs_identically() {
        let signing = SigningKey::from_bytes(&[1u8; 32]);
        assert_eq!(signing.verifying_key().to_bytes().to_vec(), hex(KEY));
        let message = [DOMAIN, &params(), &hex("00000007"), &[0xaa; 32]].concat();
        assert_eq!(signing.sign(&message).to_bytes().to_vec(), hex(SIG), "RFC 8032 signing is deterministic");
        assert_eq!(
            verify(&params(), &state()),
            Ok(PointerRecord { version: 7, code_hash: vec![0xaa; 32], withdrawn: false })
        );
    }

    #[test]
    fn rejects_what_the_contract_rejects() {
        let mut tampered = state();
        tampered[3] = 8; // version 8 wasn't signed
        assert!(verify(&params(), &tampered).is_err());
        let other_app = [hex(KEY), b"river.other".to_vec()].concat();
        assert!(verify(&other_app, &state()).is_err(), "signature binds the app_id");
        assert!(verify(&[hex(KEY), b"Upper".to_vec()].concat(), &state()).is_err());
        assert!(verify(&params(), &state()[..99]).is_err());
        let mut unsigned = state();
        unsigned[36..].fill(0);
        assert!(verify(&params(), &unsigned).unwrap_err().contains("never signed"));
        let mut reserved = state();
        reserved[..4].copy_from_slice(&0u32.to_be_bytes());
        assert!(verify(&params(), &reserved).is_err());
        let mut non_canonical = [0xffu8; 32];
        non_canonical[0] = 0xee;
        non_canonical[31] = 0x7f;
        assert!(verify(&[non_canonical.to_vec(), b"x".to_vec()].concat(), &state()).is_err());
    }
}
