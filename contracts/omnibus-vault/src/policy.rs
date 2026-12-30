use crate::{error::VaultError, storage::AssetPolicy};

pub fn validate_policy(policy: &AssetPolicy) -> Result<(), VaultError> {
    if policy.max_payout_per_tx <= 0 {
        return Err(VaultError::InvalidPolicy);
    }
    if policy.max_tier2_payout_per_tx < policy.max_payout_per_tx {
        return Err(VaultError::InvalidPolicy);
    }
    if policy.window_seconds == 0 {
        return Err(VaultError::InvalidPolicy);
    }
    if policy.max_payout_per_window < policy.max_payout_per_tx {
        return Err(VaultError::InvalidPolicy);
    }
    if policy.max_sweep_per_window < 0 {
        return Err(VaultError::InvalidPolicy);
    }
    Ok(())
}

/// Returns true if `next` strictly tightens or keeps equal every risk bound compared to `prev`.
/// When post-quantum governance is active, classical `admin` may ONLY tighten policies defensively;
/// relaxing any cap or enabling an asset requires an ML-DSA-44 signature.
pub fn is_policy_strictly_tightening(prev: &AssetPolicy, next: &AssetPolicy) -> bool {
    if !prev.enabled && next.enabled {
        return false;
    }
    next.max_payout_per_tx <= prev.max_payout_per_tx
        && next.max_tier2_payout_per_tx <= prev.max_tier2_payout_per_tx
        && next.max_payout_per_window <= prev.max_payout_per_window
        && next.max_sweep_per_window <= prev.max_sweep_per_window
        && next.window_seconds >= prev.window_seconds
}

/// Fixed (tumbling) time-window bucket index for velocity-cap accounting.
pub fn compute_window_bucket(timestamp: u64, window_seconds: u64) -> u64 {
    if window_seconds == 0 {
        return 0;
    }
    timestamp / window_seconds
}

pub fn check_payout_limits(
    policy: &AssetPolicy,
    current_window_spent: i128,
    amount: i128,
) -> Result<i128, VaultError> {
    if !policy.enabled {
        return Err(VaultError::AssetNotEnabled);
    }
    if amount <= 0 {
        return Err(VaultError::InvalidAmount);
    }
    if amount > policy.max_payout_per_tx {
        return Err(VaultError::ExceedsPerTxLimit);
    }
    let new_spent = current_window_spent
        .checked_add(amount)
        .ok_or(VaultError::ArithmeticOverflow)?;
    if new_spent > policy.max_payout_per_window {
        return Err(VaultError::ExceedsWindowLimit);
    }
    Ok(new_spent)
}

pub fn check_tier2_payout_limits(
    policy: &AssetPolicy,
    amount: i128,
) -> Result<(), VaultError> {
    if !policy.enabled {
        return Err(VaultError::AssetNotEnabled);
    }
    if amount <= 0 {
        return Err(VaultError::InvalidAmount);
    }
    if amount > policy.max_tier2_payout_per_tx {
        return Err(VaultError::ExceedsTier2Limit);
    }
    Ok(())
}

pub fn check_sweep_limits(
    policy: &AssetPolicy,
    current_sweep_spent: i128,
    amount: i128,
) -> Result<i128, VaultError> {
    if !policy.enabled {
        return Err(VaultError::AssetNotEnabled);
    }
    if amount <= 0 {
        return Err(VaultError::InvalidAmount);
    }
    if policy.max_sweep_per_window <= 0 {
        return Err(VaultError::ExceedsSweepLimit);
    }
    let new_spent = current_sweep_spent
        .checked_add(amount)
        .ok_or(VaultError::ArithmeticOverflow)?;
    if new_spent > policy.max_sweep_per_window {
        return Err(VaultError::ExceedsSweepLimit);
    }
    Ok(new_spent)
}
