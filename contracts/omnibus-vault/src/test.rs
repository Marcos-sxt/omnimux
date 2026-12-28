#![cfg(test)]

use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, BytesN, Env,
};

use crate::{error::VaultError, OmnibusVault, OmnibusVaultClient};

struct TestFixture<'a> {
    env: Env,
    client: OmnibusVaultClient<'a>,
    vault_id: Address,
    token_id: Address,
    token: TokenClient<'a>,
    admin: Address,
    operator: Address,
    guardian: Address,
    recipient: Address,
}

fn setup() -> TestFixture<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.sequence_number = 1_000;
        li.timestamp = 1_700_000_000;
    });

    let vault_id = env.register(OmnibusVault, ());
    let client = OmnibusVaultClient::new(&env, &vault_id);

    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let guardian = Address::generate(&env);
    let recipient = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = sac.address();
    let token = TokenClient::new(&env, &token_id);
    let sac_admin = StellarAssetClient::new(&env, &token_id);

    // Fund omnibus vault with 1000 units
    sac_admin.mint(&vault_id, &1_000);

    client.initialize(&admin, &operator, &guardian, &200);
    client.configure_asset(&token_id, &true, &50, &80, &3_600);

    // SAFETY: Env lives inside TestFixture; test-only helper
    let client: OmnibusVaultClient<'static> = unsafe { core::mem::transmute(client) };
    let token: TokenClient<'static> = unsafe { core::mem::transmute(token) };

    TestFixture {
        env,
        client,
        vault_id,
        token_id,
        token,
        admin,
        operator,
        guardian,
        recipient,
    }
}

fn req_id(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

#[test]
fn cannot_initialize_twice() {
    let f = setup();
    let res = f
        .client
        .try_initialize(&f.admin, &f.operator, &f.guardian, &200);
    assert_eq!(res, Err(Ok(VaultError::AlreadyInitialized)));
}

#[test]
fn authorized_payout_succeeds_and_updates_window_and_replay() {
    let f = setup();
    let id = req_id(&f.env, 1);

    f.client
        .payout(&id, &f.token_id, &f.recipient, &30, &1_100);

    assert_eq!(f.token.balance(&f.vault_id), 970);
    assert_eq!(f.token.balance(&f.recipient), 30);
    assert!(f.client.is_request_used(&id));
    assert_eq!(
        f.client
            .get_window_spent(&f.token_id, &f.env.ledger().timestamp()),
        30
    );
}

#[test]
fn rejects_duplicate_request_id() {
    let f = setup();
    let id = req_id(&f.env, 2);

    f.client
        .payout(&id, &f.token_id, &f.recipient, &20, &1_100);
    let dup = f
        .client
        .try_payout(&id, &f.token_id, &f.recipient, &20, &1_100);
    assert_eq!(dup, Err(Ok(VaultError::DuplicateRequest)));
    assert_eq!(f.token.balance(&f.vault_id), 980);
}

#[test]
fn rejects_exceeds_per_tx_limit() {
    let f = setup();
    let res = f
        .client
        .try_payout(&req_id(&f.env, 3), &f.token_id, &f.recipient, &51, &1_100);
    assert_eq!(res, Err(Ok(VaultError::ExceedsPerTxLimit)));
    assert_eq!(f.token.balance(&f.vault_id), 1_000);
}

#[test]
fn enforces_velocity_cap_and_resets_in_next_window() {
    let f = setup();

    // 50 + 30 = 80 (exact window cap)
    f.client
        .payout(&req_id(&f.env, 10), &f.token_id, &f.recipient, &50, &1_100);
    f.client
        .payout(&req_id(&f.env, 11), &f.token_id, &f.recipient, &30, &1_100);

    // +1 exceeds 80 in current 3600s window
    let blocked = f
        .client
        .try_payout(&req_id(&f.env, 12), &f.token_id, &f.recipient, &1, &1_100);
    assert_eq!(blocked, Err(Ok(VaultError::ExceedsWindowLimit)));

    // Advance timestamp into the next 3600s window
    f.env.ledger().with_mut(|li| {
        li.timestamp += 3_600;
    });

    f.client
        .payout(&req_id(&f.env, 13), &f.token_id, &f.recipient, &40, &1_100);
    assert_eq!(f.token.balance(&f.recipient), 120);
}

#[test]
fn rejects_expired_and_overlong_request_ttl() {
    let f = setup();

    // Expired (current ledger is 1000)
    let expired = f
        .client
        .try_payout(&req_id(&f.env, 20), &f.token_id, &f.recipient, &10, &999);
    assert_eq!(expired, Err(Ok(VaultError::RequestExpired)));

    // Too long (max_request_ttl_ledgers is 200 -> max 1200)
    let too_long = f
        .client
        .try_payout(&req_id(&f.env, 21), &f.token_id, &f.recipient, &10, &1_201);
    assert_eq!(too_long, Err(Ok(VaultError::RequestTtlTooLong)));
}

#[test]
fn circuit_breaker_guardian_pauses_blocks_payout_and_admin_unpauses() {
    let f = setup();
    let outsider = Address::generate(&f.env);

    // Outsider cannot pause
    let err = f.client.try_pause(&outsider, &symbol_short!("HACK"));
    assert_eq!(err, Err(Ok(VaultError::Unauthorized)));

    // Guardian pauses vault
    f.client.pause(&f.guardian, &symbol_short!("RECON_DIV"));
    assert!(f.client.get_config().paused);

    // Payout blocked while paused
    let blocked = f
        .client
        .try_payout(&req_id(&f.env, 30), &f.token_id, &f.recipient, &10, &1_100);
    assert_eq!(blocked, Err(Ok(VaultError::VaultPaused)));

    // Admin unpauses and payout resumes
    f.client.unpause();
    assert!(!f.client.get_config().paused);
    f.client
        .payout(&req_id(&f.env, 31), &f.token_id, &f.recipient, &10, &1_100);
    assert_eq!(f.token.balance(&f.recipient), 10);
}

#[test]
#[should_panic]
fn payout_fails_without_operator_auth() {
    let env = Env::default();
    env.ledger().with_mut(|li| {
        li.sequence_number = 1_000;
        li.timestamp = 1_700_000_000;
    });

    let vault_id = env.register(OmnibusVault, ());
    let client = OmnibusVaultClient::new(&env, &vault_id);

    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let guardian = Address::generate(&env);
    let recipient = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = sac.address();

    client.initialize(&admin, &operator, &guardian, &200);
    env.mock_all_auths();
    client.configure_asset(&token_id, &true, &50, &80, &3_600);
    StellarAssetClient::new(&env, &token_id).mint(&vault_id, &500);

    // Reset auth mocks so operator is NOT authorized
    env.set_auths(&[]);
    client.payout(&req_id(&env, 40), &token_id, &recipient, &10, &1_100);
}

