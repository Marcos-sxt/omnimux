#![no_std]

pub mod error;
pub mod events;
pub mod policy;
pub mod storage;

#[cfg(test)]
mod test;

use soroban_sdk::{
    contract, contractimpl, token, xdr::ToXdr, Address, Bytes, BytesN, Env, Symbol,
};

use crate::{
    error::VaultError,
    events::{
        emit_cold_sweep_executed, emit_payout_executed, emit_policy_updated,
        emit_pq_payout_executed, emit_vault_paused, emit_vault_unpaused, emit_vault_unpaused_pq,
    },
    policy::{
        check_payout_limits, check_tier2_payout_limits, compute_window_bucket, validate_policy,
    },
    storage::{
        get_asset_policy as read_asset_policy, get_config as read_config,
        get_window_spent as read_window_spent, is_request_used as read_request_used,
        mark_request_used, set_asset_policy, set_config, set_window_spent, AssetPolicy,
        VaultConfig, MAX_REQUEST_TTL_CAP,
    },
};

pub const PQ_CONTEXT: &[u8] = b"omnimux:v1:p30";
const TAG_TIER2_PAYOUT: &[u8] = b"OMNIMUX_T2_PAYOUT";
const TAG_PQ_UNPAUSE: &[u8] = b"OMNIMUX_PQ_UNPAUSE";

fn build_tier2_payout_message(
    env: &Env,
    request_id: &BytesN<32>,
    asset: &Address,
    to: &Address,
    amount: i128,
    valid_until_ledger: u32,
) -> Bytes {
    let mut msg = Bytes::from_slice(env, TAG_TIER2_PAYOUT);
    msg.append(&Bytes::from_slice(env, &env.ledger().network_id().to_array()));
    msg.append(&env.current_contract_address().to_xdr(env));
    msg.append(&Bytes::from_slice(env, &request_id.to_array()));
    msg.append(&asset.to_xdr(env));
    msg.append(&to.to_xdr(env));
    msg.append(&Bytes::from_slice(env, &amount.to_be_bytes()));
    msg.append(&Bytes::from_slice(env, &valid_until_ledger.to_be_bytes()));
    msg
}

fn build_pq_unpause_message(env: &Env, nonce: &BytesN<32>, valid_until_ledger: u32) -> Bytes {
    let mut msg = Bytes::from_slice(env, TAG_PQ_UNPAUSE);
    msg.append(&Bytes::from_slice(env, &env.ledger().network_id().to_array()));
    msg.append(&env.current_contract_address().to_xdr(env));
    msg.append(&Bytes::from_slice(env, &nonce.to_array()));
    msg.append(&Bytes::from_slice(env, &valid_until_ledger.to_be_bytes()));
    msg
}

fn validate_request_window(
    env: &Env,
    max_request_ttl_ledgers: u32,
    request_id: &BytesN<32>,
    valid_until_ledger: u32,
) -> Result<u32, VaultError> {
    let current_ledger = env.ledger().sequence();
    if current_ledger > valid_until_ledger {
        return Err(VaultError::RequestExpired);
    }
    let max_allowed_ledger = current_ledger.saturating_add(max_request_ttl_ledgers);
    if valid_until_ledger > max_allowed_ledger {
        return Err(VaultError::RequestTtlTooLong);
    }
    if read_request_used(env, request_id) {
        return Err(VaultError::DuplicateRequest);
    }
    Ok(current_ledger)
}

#[contract]
pub struct OmnibusVault;

#[contractimpl]
impl OmnibusVault {
    /// Atomic Soroban Protocol 30 constructor (eliminates initialization front-running).
    pub fn __constructor(
        env: Env,
        admin: Address,
        operator: Address,
        guardian: Address,
        max_request_ttl_ledgers: u32,
        cold_wallet: Option<Address>,
        pq_treasury_pubkey: Option<BytesN<1312>>,
    ) -> Result<(), VaultError> {
        if max_request_ttl_ledgers == 0 || max_request_ttl_ledgers > MAX_REQUEST_TTL_CAP {
            return Err(VaultError::InvalidPolicy);
        }
        let config = VaultConfig {
            admin,
            operator,
            guardian,
            paused: false,
            max_request_ttl_ledgers,
            cold_wallet,
            pq_treasury_pubkey,
        };
        set_config(&env, &config);
        Ok(())
    }

    pub fn configure_asset(
        env: Env,
        asset: Address,
        enabled: bool,
        max_payout_per_tx: i128,
        max_tier2_payout_per_tx: i128,
        max_payout_per_window: i128,
        window_seconds: u64,
    ) -> Result<(), VaultError> {
        let config = read_config(&env)?;
        config.admin.require_auth();

        let asset_policy = AssetPolicy {
            enabled,
            max_payout_per_tx,
            max_tier2_payout_per_tx,
            max_payout_per_window,
            window_seconds,
        };
        validate_policy(&asset_policy)?;
        set_asset_policy(&env, &asset, &asset_policy);
        emit_policy_updated(&env, asset, &asset_policy);
        Ok(())
    }

    pub fn set_roles(
        env: Env,
        operator: Address,
        guardian: Address,
    ) -> Result<(), VaultError> {
        let mut config = read_config(&env)?;
        config.admin.require_auth();
        config.operator = operator;
        config.guardian = guardian;
        set_config(&env, &config);
        Ok(())
    }

    pub fn set_cold_wallet(env: Env, cold_wallet: Option<Address>) -> Result<(), VaultError> {
        let mut config = read_config(&env)?;
        config.admin.require_auth();
        config.cold_wallet = cold_wallet;
        set_config(&env, &config);
        Ok(())
    }

    pub fn set_pq_treasury_key(
        env: Env,
        pq_treasury_pubkey: Option<BytesN<1312>>,
    ) -> Result<(), VaultError> {
        let mut config = read_config(&env)?;
        config.admin.require_auth();
        config.pq_treasury_pubkey = pq_treasury_pubkey;
        set_config(&env, &config);
        Ok(())
    }

    pub fn pause(env: Env, caller: Address, reason_code: Symbol) -> Result<(), VaultError> {
        let mut config = read_config(&env)?;
        if caller != config.admin && caller != config.guardian {
            return Err(VaultError::Unauthorized);
        }
        caller.require_auth();
        config.paused = true;
        set_config(&env, &config);
        emit_vault_paused(&env, caller, reason_code, env.ledger().sequence());
        Ok(())
    }

    pub fn unpause(env: Env) -> Result<(), VaultError> {
        let mut config = read_config(&env)?;
        config.admin.require_auth();
        config.paused = false;
        set_config(&env, &config);
        emit_vault_unpaused(&env, config.admin, env.ledger().sequence());
        Ok(())
    }

    /// Post-quantum ML-DSA-44 emergency recovery unpause (Protocol 30 native host function).
    /// Allows unpausing via an offline FIPS 204 ML-DSA-44 treasury key without keeping an admin
    /// Ed25519 secret on any online server.
    pub fn unpause_pq(
        env: Env,
        nonce: BytesN<32>,
        valid_until_ledger: u32,
        pq_signature: BytesN<2420>,
    ) -> Result<(), VaultError> {
        let mut config = read_config(&env)?;
        let pq_pubkey = config
            .pq_treasury_pubkey
            .clone()
            .ok_or(VaultError::PqKeyNotConfigured)?;

        let current_ledger =
            validate_request_window(&env, config.max_request_ttl_ledgers, &nonce, valid_until_ledger)?;

        let message = build_pq_unpause_message(&env, &nonce, valid_until_ledger);
        let context = Bytes::from_slice(&env, PQ_CONTEXT);
        // Panics/aborts transaction if ML-DSA-44 signature is invalid
        env.crypto()
            .ml_dsa_44_verify(&pq_pubkey, &message, &pq_signature, &context);

        mark_request_used(&env, &nonce, current_ledger, valid_until_ledger);
        config.paused = false;
        set_config(&env, &config);
        emit_vault_unpaused_pq(&env, nonce, current_ledger);
        Ok(())
    }

    /// Tier-1 hot-wallet payout governed by per-tx limit and fixed-window velocity cap.
    pub fn payout(
        env: Env,
        request_id: BytesN<32>,
        asset: Address,
        to: Address,
        amount: i128,
        valid_until_ledger: u32,
    ) -> Result<(), VaultError> {
        let config = read_config(&env)?;
        if config.paused {
            return Err(VaultError::VaultPaused);
        }
        config.operator.require_auth();
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }

        let current_ledger = validate_request_window(
            &env,
            config.max_request_ttl_ledgers,
            &request_id,
            valid_until_ledger,
        )?;

        let asset_policy = read_asset_policy(&env, &asset)?;
        let bucket = compute_window_bucket(env.ledger().timestamp(), asset_policy.window_seconds);
        let current_spent = read_window_spent(&env, &asset, bucket);
        let new_spent = check_payout_limits(&asset_policy, current_spent, amount)?;

        // Checks-Effects-Interactions
        mark_request_used(&env, &request_id, current_ledger, valid_until_ledger);
        set_window_spent(&env, &asset, bucket, new_spent, asset_policy.window_seconds);

        let token_client = token::Client::new(&env, &asset);
        token_client.transfer(&env.current_contract_address(), &to, &amount);

        emit_payout_executed(&env, asset, to, request_id, amount, current_ledger);
        Ok(())
    }

    /// Tier-2 high-value dual-control payout: requires BOTH hot operator auth AND an offline
    /// FIPS 204 ML-DSA-44 post-quantum treasury signature verified natively on Protocol 30.
    pub fn payout_pq_approved(
        env: Env,
        request_id: BytesN<32>,
        asset: Address,
        to: Address,
        amount: i128,
        valid_until_ledger: u32,
        pq_signature: BytesN<2420>,
    ) -> Result<(), VaultError> {
        let config = read_config(&env)?;
        if config.paused {
            return Err(VaultError::VaultPaused);
        }
        config.operator.require_auth();

        let pq_pubkey = config
            .pq_treasury_pubkey
            .clone()
            .ok_or(VaultError::PqKeyNotConfigured)?;

        let current_ledger = validate_request_window(
            &env,
            config.max_request_ttl_ledgers,
            &request_id,
            valid_until_ledger,
        )?;

        let asset_policy = read_asset_policy(&env, &asset)?;
        check_tier2_payout_limits(&asset_policy, amount)?;

        let message =
            build_tier2_payout_message(&env, &request_id, &asset, &to, amount, valid_until_ledger);
        let context = Bytes::from_slice(&env, PQ_CONTEXT);
        env.crypto()
            .ml_dsa_44_verify(&pq_pubkey, &message, &pq_signature, &context);

        mark_request_used(&env, &request_id, current_ledger, valid_until_ledger);

        let token_client = token::Client::new(&env, &asset);
        token_client.transfer(&env.current_contract_address(), &to, &amount);

        emit_pq_payout_executed(&env, asset, to, request_id, amount, current_ledger);
        Ok(())
    }

    /// Allowlisted cold-storage liquidity sweep: operator can sweep excess funds ONLY to the
    /// admin-configured `cold_wallet` without triggering external payout velocity caps.
    pub fn sweep_to_cold(
        env: Env,
        request_id: BytesN<32>,
        asset: Address,
        amount: i128,
        valid_until_ledger: u32,
    ) -> Result<(), VaultError> {
        let config = read_config(&env)?;
        if config.paused {
            return Err(VaultError::VaultPaused);
        }
        config.operator.require_auth();
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }
        let cold_wallet = config
            .cold_wallet
            .clone()
            .ok_or(VaultError::ColdWalletNotConfigured)?;

        let asset_policy = read_asset_policy(&env, &asset)?;
        if !asset_policy.enabled {
            return Err(VaultError::AssetNotEnabled);
        }

        let current_ledger = validate_request_window(
            &env,
            config.max_request_ttl_ledgers,
            &request_id,
            valid_until_ledger,
        )?;

        mark_request_used(&env, &request_id, current_ledger, valid_until_ledger);

        let token_client = token::Client::new(&env, &asset);
        token_client.transfer(&env.current_contract_address(), &cold_wallet, &amount);

        emit_cold_sweep_executed(&env, asset, cold_wallet, request_id, amount, current_ledger);
        Ok(())
    }

    pub fn get_config(env: Env) -> Result<VaultConfig, VaultError> {
        read_config(&env)
    }

    pub fn get_asset_policy(env: Env, asset: Address) -> Result<AssetPolicy, VaultError> {
        read_asset_policy(&env, &asset)
    }

    pub fn get_window_spent(env: Env, asset: Address, timestamp: u64) -> Result<i128, VaultError> {
        let asset_policy = read_asset_policy(&env, &asset)?;
        let bucket = compute_window_bucket(timestamp, asset_policy.window_seconds);
        Ok(read_window_spent(&env, &asset, bucket))
    }

    pub fn is_request_used(env: Env, request_id: BytesN<32>) -> bool {
        read_request_used(&env, &request_id)
    }
}
