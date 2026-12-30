use soroban_sdk::{contracttype, Address, BytesN, Env};

use crate::error::VaultError;

pub const MAX_REQUEST_TTL_CAP: u32 = 17_280; // ~1 day upper bound, safely under network max TTL
const INSTANCE_TTL_THRESHOLD: u32 = 17_280;
const INSTANCE_TTL_BUMP: u32 = 518_400; // ~30 days
const PERSISTENT_TTL_THRESHOLD: u32 = 17_280;
const PERSISTENT_TTL_BUMP: u32 = 518_400;
const REQUEST_TTL_SAFETY_MARGIN: u32 = 120;
const WINDOW_TTL_SAFETY_MARGIN: u32 = 240;

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Config,
    AssetPolicy(Address),
    WindowSpent(Address, u64),
    SweepWindowSpent(Address, u64),
    UsedRequest(BytesN<32>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultConfig {
    pub admin: Address,
    pub operator: Address,
    pub guardian: Address,
    pub paused: bool,
    pub max_request_ttl_ledgers: u32,
    pub cold_wallet: Option<Address>,
    pub pq_treasury_pubkey: Option<BytesN<1312>>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetPolicy {
    pub enabled: bool,
    pub max_payout_per_tx: i128,
    pub max_tier2_payout_per_tx: i128,
    pub max_payout_per_window: i128,
    pub max_sweep_per_window: i128,
    pub window_seconds: u64,
}

pub fn get_config(env: &Env) -> Result<VaultConfig, VaultError> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(VaultError::NotInitialized)
}

pub fn set_config(env: &Env, config: &VaultConfig) {
    env.storage().instance().set(&DataKey::Config, config);
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_BUMP);
}

pub fn get_asset_policy(env: &Env, asset: &Address) -> Result<AssetPolicy, VaultError> {
    let key = DataKey::AssetPolicy(asset.clone());
    env.storage()
        .persistent()
        .get(&key)
        .ok_or(VaultError::AssetNotEnabled)
}

pub fn set_asset_policy(env: &Env, asset: &Address, policy: &AssetPolicy) {
    let key = DataKey::AssetPolicy(asset.clone());
    env.storage().persistent().set(&key, policy);
    env.storage()
        .persistent()
        .extend_ttl(&key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_BUMP);
}

pub fn is_request_used(env: &Env, request_id: &BytesN<32>) -> bool {
    let key = DataKey::UsedRequest(request_id.clone());
    env.storage().temporary().has(&key)
}

pub fn mark_request_used(
    env: &Env,
    request_id: &BytesN<32>,
    current_ledger: u32,
    valid_until_ledger: u32,
) {
    let key = DataKey::UsedRequest(request_id.clone());
    env.storage().temporary().set(&key, &true);
    let ttl = valid_until_ledger
        .saturating_sub(current_ledger)
        .saturating_add(REQUEST_TTL_SAFETY_MARGIN)
        .min(518_400);
    env.storage().temporary().extend_ttl(&key, ttl, ttl);
}

pub fn get_window_spent(env: &Env, asset: &Address, bucket: u64) -> i128 {
    let key = DataKey::WindowSpent(asset.clone(), bucket);
    env.storage().temporary().get(&key).unwrap_or(0)
}

pub fn set_window_spent(
    env: &Env,
    asset: &Address,
    bucket: u64,
    new_spent: i128,
    window_seconds: u64,
) {
    let key = DataKey::WindowSpent(asset.clone(), bucket);
    env.storage().temporary().set(&key, &new_spent);
    // Conservative ~2s/ledger divisor (Protocol 28/30 faster ledgers) + safety margin
    let window_ledgers = (window_seconds / 2).min(518_400) as u32;
    let capped_ttl = window_ledgers
        .saturating_add(WINDOW_TTL_SAFETY_MARGIN)
        .min(518_400);
    env.storage()
        .temporary()
        .extend_ttl(&key, capped_ttl, capped_ttl);
}

pub fn get_sweep_window_spent(env: &Env, asset: &Address, bucket: u64) -> i128 {
    let key = DataKey::SweepWindowSpent(asset.clone(), bucket);
    env.storage().temporary().get(&key).unwrap_or(0)
}

pub fn set_sweep_window_spent(
    env: &Env,
    asset: &Address,
    bucket: u64,
    new_spent: i128,
    window_seconds: u64,
) {
    let key = DataKey::SweepWindowSpent(asset.clone(), bucket);
    env.storage().temporary().set(&key, &new_spent);
    let window_ledgers = (window_seconds / 2).min(518_400) as u32;
    let capped_ttl = window_ledgers
        .saturating_add(WINDOW_TTL_SAFETY_MARGIN)
        .min(518_400);
    env.storage()
        .temporary()
        .extend_ttl(&key, capped_ttl, capped_ttl);
}
