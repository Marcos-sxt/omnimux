use soroban_sdk::{contractevent, Address, BytesN, Env, Symbol};

use crate::storage::AssetPolicy;

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutExecuted {
    #[topic]
    pub asset: Address,
    #[topic]
    pub to: Address,
    pub request_id: BytesN<32>,
    pub amount: i128,
    pub ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PqPayoutExecuted {
    #[topic]
    pub asset: Address,
    #[topic]
    pub to: Address,
    pub request_id: BytesN<32>,
    pub amount: i128,
    pub ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ColdSweepExecuted {
    #[topic]
    pub asset: Address,
    #[topic]
    pub cold_wallet: Address,
    pub request_id: BytesN<32>,
    pub amount: i128,
    pub ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultPaused {
    #[topic]
    pub caller: Address,
    pub reason_code: Symbol,
    pub ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultUnpaused {
    #[topic]
    pub admin: Address,
    pub ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultUnpausedPq {
    pub nonce: BytesN<32>,
    pub ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyUpdated {
    #[topic]
    pub asset: Address,
    pub enabled: bool,
    pub max_payout_per_tx: i128,
    pub max_tier2_payout_per_tx: i128,
    pub max_payout_per_window: i128,
    pub max_sweep_per_window: i128,
    pub window_seconds: u64,
}

pub fn emit_payout_executed(
    env: &Env,
    asset: Address,
    to: Address,
    request_id: BytesN<32>,
    amount: i128,
    ledger: u32,
) {
    PayoutExecuted {
        asset,
        to,
        request_id,
        amount,
        ledger,
    }
    .publish(env);
}

pub fn emit_pq_payout_executed(
    env: &Env,
    asset: Address,
    to: Address,
    request_id: BytesN<32>,
    amount: i128,
    ledger: u32,
) {
    PqPayoutExecuted {
        asset,
        to,
        request_id,
        amount,
        ledger,
    }
    .publish(env);
}

pub fn emit_cold_sweep_executed(
    env: &Env,
    asset: Address,
    cold_wallet: Address,
    request_id: BytesN<32>,
    amount: i128,
    ledger: u32,
) {
    ColdSweepExecuted {
        asset,
        cold_wallet,
        request_id,
        amount,
        ledger,
    }
    .publish(env);
}

pub fn emit_vault_paused(env: &Env, caller: Address, reason_code: Symbol, ledger: u32) {
    VaultPaused {
        caller,
        reason_code,
        ledger,
    }
    .publish(env);
}

pub fn emit_vault_unpaused(env: &Env, admin: Address, ledger: u32) {
    VaultUnpaused { admin, ledger }.publish(env);
}

pub fn emit_vault_unpaused_pq(env: &Env, nonce: BytesN<32>, ledger: u32) {
    VaultUnpausedPq { nonce, ledger }.publish(env);
}

pub fn emit_policy_updated(env: &Env, asset: Address, policy: &AssetPolicy) {
    PolicyUpdated {
        asset,
        enabled: policy.enabled,
        max_payout_per_tx: policy.max_payout_per_tx,
        max_tier2_payout_per_tx: policy.max_tier2_payout_per_tx,
        max_payout_per_window: policy.max_payout_per_window,
        max_sweep_per_window: policy.max_sweep_per_window,
        window_seconds: policy.window_seconds,
    }
    .publish(env);
}
