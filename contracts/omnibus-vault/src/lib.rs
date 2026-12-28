#![no_std]

pub mod error;
pub mod events;
pub mod policy;
pub mod storage;

#[cfg(test)]
mod test;

use soroban_sdk::{contract, contractimpl, token, Address, BytesN, Env, Symbol};

use crate::{
    error::VaultError,
    events::{
        emit_payout_executed, emit_policy_updated, emit_vault_paused, emit_vault_unpaused,
    },
    policy::{check_payout_limits, compute_window_bucket, validate_policy},
    storage::{
        get_asset_policy as read_asset_policy, get_config as read_config,
        get_window_spent as read_window_spent, has_config, is_request_used as read_request_used,
        mark_request_used, set_asset_policy, set_config, set_window_spent, AssetPolicy,
        VaultConfig,
    },
};

#[contract]
pub struct OmnibusVault;

#[contractimpl]
impl OmnibusVault {
    pub fn initialize(
        env: Env,
        admin: Address,
        operator: Address,
        guardian: Address,
        max_request_ttl_ledgers: u32,
    ) -> Result<(), VaultError> {
        if has_config(&env) {
            return Err(VaultError::AlreadyInitialized);
        }
        if max_request_ttl_ledgers == 0 {
            return Err(VaultError::InvalidPolicy);
        }
        let config = VaultConfig {
            admin,
            operator,
            guardian,
            paused: false,
            max_request_ttl_ledgers,
        };
        set_config(&env, &config);
        Ok(())
    }

    pub fn configure_asset(
        env: Env,
        asset: Address,
        enabled: bool,
        max_payout_per_tx: i128,
        max_payout_per_window: i128,
        window_seconds: u64,
    ) -> Result<(), VaultError> {
        let config = read_config(&env)?;
        config.admin.require_auth();

        let asset_policy = AssetPolicy {
            enabled,
            max_payout_per_tx,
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

    pub fn payout(
        env: Env,
        request_id: BytesN<32>,
        asset: Address,
        to: Address,
        amount: i128,
        valid_until_ledger: u32,
    ) -> Result<(), VaultError> {
        // 1. Load config & check circuit breaker
        let config = read_config(&env)?;
        if config.paused {
            return Err(VaultError::VaultPaused);
        }

        // 2. Explicit operator authorization
        config.operator.require_auth();

        // 3. Validate amount
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }

        // 4. Validate request expiration & bounded TTL
        let current_ledger = env.ledger().sequence();
        if current_ledger > valid_until_ledger {
            return Err(VaultError::RequestExpired);
        }
        let max_allowed_ledger = current_ledger.saturating_add(config.max_request_ttl_ledgers);
        if valid_until_ledger > max_allowed_ledger {
            return Err(VaultError::RequestTtlTooLong);
        }

        // 5. Anti-replay check
        if read_request_used(&env, &request_id) {
            return Err(VaultError::DuplicateRequest);
        }

        // 6. Asset policy & velocity cap validation
        let asset_policy = read_asset_policy(&env, &asset)?;
        let bucket = compute_window_bucket(env.ledger().timestamp(), asset_policy.window_seconds);
        let current_spent = read_window_spent(&env, &asset, bucket);
        let new_spent = check_payout_limits(&asset_policy, current_spent, amount)?;

        // 7. Persist effects BEFORE external token transfer (Checks-Effects-Interactions)
        mark_request_used(&env, &request_id, current_ledger, valid_until_ledger);
        set_window_spent(
            &env,
            &asset,
            bucket,
            new_spent,
            asset_policy.window_seconds,
        );

        // 8. Execute SAC transfer from vault base contract C...
        let token_client = token::Client::new(&env, &asset);
        token_client.transfer(&env.current_contract_address(), &to, &amount);

        // 9. Emit structured payout event
        emit_payout_executed(&env, asset, to, request_id, amount, current_ledger);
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

