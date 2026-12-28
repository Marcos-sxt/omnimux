#![cfg(test)]

use ml_dsa::{Keypair, MlDsa44, SigningKey};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Bytes, BytesN, Env,
};

use crate::{
    build_pq_unpause_message, build_tier2_payout_message, error::VaultError, OmnibusVault,
    OmnibusVaultClient, PQ_CONTEXT,
};

struct TestFixture {
    env: Env,
    vault_id: Address,
    token_id: Address,
    admin: Address,
    operator: Address,
    guardian: Address,
    cold_wallet: Address,
    recipient: Address,
    pq_signing_key: SigningKey<MlDsa44>,
}

impl TestFixture {
    fn client(&self) -> OmnibusVaultClient<'_> {
        OmnibusVaultClient::new(&self.env, &self.vault_id)
    }

    fn token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.token_id)
    }

    fn sign_pq(&self, message: &Bytes) -> BytesN<2420> {
        let mut msg_vec = [0u8; 512];
        let len = message.len() as usize;
        message.copy_into_slice(&mut msg_vec[..len]);
        let sig = self
            .pq_signing_key
            .expanded_key()
            .sign_deterministic(&msg_vec[..len], PQ_CONTEXT)
            .expect("ml-dsa-44 sign");
        let encoded = sig.encode();
        let mut arr = [0u8; 2420];
        arr.copy_from_slice(encoded.as_slice());
        BytesN::from_array(&self.env, &arr)
    }
}

fn setup() -> TestFixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.sequence_number = 1_000;
        li.timestamp = 1_700_000_000;
    });

    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let guardian = Address::generate(&env);
    let cold_wallet = Address::generate(&env);
    let recipient = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let seed = [7u8; 32].into();
    let pq_signing_key = SigningKey::<MlDsa44>::from_seed(&seed);
    let vk_encoded = pq_signing_key.verifying_key().encode();
    let mut pk_arr = [0u8; 1312];
    pk_arr.copy_from_slice(vk_encoded.as_slice());
    let pq_pubkey = BytesN::from_array(&env, &pk_arr);

    // Atomic Protocol 30 __constructor deployment
    let vault_id = env.register(
        OmnibusVault,
        (
            &admin,
            &operator,
            &guardian,
            200u32,
            Some(cold_wallet.clone()),
            Some(pq_pubkey),
        ),
    );

    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = sac.address();
    let sac_admin = StellarAssetClient::new(&env, &token_id);
    sac_admin.mint(&vault_id, &1_000);

    let client = OmnibusVaultClient::new(&env, &vault_id);
    // Hot cap = 50, Tier-2 ML-DSA cap = 250, Fixed window cap = 80 / 3600s
    client.configure_asset(&token_id, &true, &50, &250, &80, &3_600);

    TestFixture {
        env,
        vault_id,
        token_id,
        admin,
        operator,
        guardian,
        cold_wallet,
        recipient,
        pq_signing_key,
    }
}

fn req_id(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

#[test]
fn constructor_sets_config_and_rejects_excessive_ttl() {
    let f = setup();
    let cfg = f.client().get_config();
    assert_eq!(cfg.admin, f.admin);
    assert_eq!(cfg.operator, f.operator);
    assert_eq!(cfg.guardian, f.guardian);
    assert_eq!(cfg.cold_wallet, Some(f.cold_wallet.clone()));
    assert!(cfg.pq_treasury_pubkey.is_some());
    assert!(!cfg.paused);
}

#[test]
#[should_panic]
fn constructor_rejects_ttl_above_network_safe_cap() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let guardian = Address::generate(&env);
    let _ = env.register(
        OmnibusVault,
        (
            &admin,
            &operator,
            &guardian,
            100_000u32,
            Option::<Address>::None,
            Option::<BytesN<1312>>::None,
        ),
    );
}

#[test]
fn authorized_payout_succeeds_and_updates_window_and_replay() {
    let f = setup();
    let id = req_id(&f.env, 1);

    f.client()
        .payout(&id, &f.token_id, &f.recipient, &30, &1_100);

    assert_eq!(f.token().balance(&f.vault_id), 970);
    assert_eq!(f.token().balance(&f.recipient), 30);
    assert!(f.client().is_request_used(&id));
    assert_eq!(
        f.client()
            .get_window_spent(&f.token_id, &f.env.ledger().timestamp()),
        30
    );
}

#[test]
fn rejects_duplicate_request_id() {
    let f = setup();
    let id = req_id(&f.env, 2);

    f.client()
        .payout(&id, &f.token_id, &f.recipient, &20, &1_100);
    let dup = f
        .client()
        .try_payout(&id, &f.token_id, &f.recipient, &20, &1_100);
    assert_eq!(dup, Err(Ok(VaultError::DuplicateRequest)));
    assert_eq!(f.token().balance(&f.vault_id), 980);
}

#[test]
fn rejects_exceeds_per_tx_limit() {
    let f = setup();
    let res = f
        .client()
        .try_payout(&req_id(&f.env, 3), &f.token_id, &f.recipient, &51, &1_100);
    assert_eq!(res, Err(Ok(VaultError::ExceedsPerTxLimit)));
    assert_eq!(f.token().balance(&f.vault_id), 1_000);
}

#[test]
fn enforces_velocity_cap_and_resets_in_next_window() {
    let f = setup();

    f.client()
        .payout(&req_id(&f.env, 10), &f.token_id, &f.recipient, &50, &1_100);
    f.client()
        .payout(&req_id(&f.env, 11), &f.token_id, &f.recipient, &30, &1_100);

    let blocked = f
        .client()
        .try_payout(&req_id(&f.env, 12), &f.token_id, &f.recipient, &1, &1_100);
    assert_eq!(blocked, Err(Ok(VaultError::ExceedsWindowLimit)));

    f.env.ledger().with_mut(|li| {
        li.timestamp += 3_600;
    });

    f.client()
        .payout(&req_id(&f.env, 13), &f.token_id, &f.recipient, &40, &1_100);
    assert_eq!(f.token().balance(&f.recipient), 120);
}

#[test]
fn rejects_expired_and_overlong_request_ttl() {
    let f = setup();

    let expired = f
        .client()
        .try_payout(&req_id(&f.env, 20), &f.token_id, &f.recipient, &10, &999);
    assert_eq!(expired, Err(Ok(VaultError::RequestExpired)));

    let too_long = f
        .client()
        .try_payout(&req_id(&f.env, 21), &f.token_id, &f.recipient, &10, &1_201);
    assert_eq!(too_long, Err(Ok(VaultError::RequestTtlTooLong)));
}

#[test]
fn circuit_breaker_guardian_pauses_blocks_payout_and_admin_unpauses() {
    let f = setup();
    let outsider = Address::generate(&f.env);

    let err = f.client().try_pause(&outsider, &symbol_short!("HACK"));
    assert_eq!(err, Err(Ok(VaultError::Unauthorized)));

    f.client().pause(&f.guardian, &symbol_short!("RECON_DIV"));
    assert!(f.client().get_config().paused);

    let blocked = f
        .client()
        .try_payout(&req_id(&f.env, 30), &f.token_id, &f.recipient, &10, &1_100);
    assert_eq!(blocked, Err(Ok(VaultError::VaultPaused)));

    f.client().unpause();
    assert!(!f.client().get_config().paused);
    f.client()
        .payout(&req_id(&f.env, 31), &f.token_id, &f.recipient, &10, &1_100);
    assert_eq!(f.token().balance(&f.recipient), 10);
}

#[test]
fn tier2_payout_verified_by_mldsa44_post_quantum_signature() {
    let f = setup();
    let id = req_id(&f.env, 50);
    let amount = 180i128; // > 50 hot cap, <= 250 Tier-2 cap
    let valid_until = 1_100u32;

    let msg = f.env.as_contract(&f.vault_id, || {
        build_tier2_payout_message(&f.env, &id, &f.token_id, &f.recipient, amount, valid_until)
    });
    let sig = f.sign_pq(&msg);

    f.client().payout_pq_approved(
        &id,
        &f.token_id,
        &f.recipient,
        &amount,
        &valid_until,
        &sig,
    );

    assert_eq!(f.token().balance(&f.recipient), 180);
    assert_eq!(f.token().balance(&f.vault_id), 820);
    assert!(f.client().is_request_used(&id));

    // Replaying the exact ML-DSA signature must fail with DuplicateRequest
    let replay = f.client().try_payout_pq_approved(
        &id,
        &f.token_id,
        &f.recipient,
        &amount,
        &valid_until,
        &sig,
    );
    assert_eq!(replay, Err(Ok(VaultError::DuplicateRequest)));
}

#[test]
#[should_panic]
fn tier2_payout_panics_on_tampered_mldsa44_signature() {
    let f = setup();
    let id = req_id(&f.env, 51);
    let msg = f.env.as_contract(&f.vault_id, || {
        build_tier2_payout_message(&f.env, &id, &f.token_id, &f.recipient, 100, 1_100)
    });
    let sig = f.sign_pq(&msg);

    // Tamper amount from 100 -> 150 while reusing signature for 100
    f.client().payout_pq_approved(&id, &f.token_id, &f.recipient, &150, &1_100, &sig);
}

#[test]
fn post_quantum_unpause_recovers_paused_vault_and_blocks_replay() {
    let f = setup();
    f.client().pause(&f.guardian, &symbol_short!("RECON_DIV"));
    assert!(f.client().get_config().paused);

    let nonce = req_id(&f.env, 60);
    let valid_until = 1_100u32;
    let msg = f.env.as_contract(&f.vault_id, || {
        build_pq_unpause_message(&f.env, &nonce, valid_until)
    });
    let sig = f.sign_pq(&msg);

    f.client().unpause_pq(&nonce, &valid_until, &sig);
    assert!(!f.client().get_config().paused);

    // Pause again and try replaying the same PQ unpause signature -> DuplicateRequest
    f.client().pause(&f.guardian, &symbol_short!("RECON_DIV"));
    let replay = f.client().try_unpause_pq(&nonce, &valid_until, &sig);
    assert_eq!(replay, Err(Ok(VaultError::DuplicateRequest)));
}

#[test]
#[should_panic]
fn mldsa44_signature_rejects_cross_network_replay() {
    let f = setup();
    f.client().pause(&f.guardian, &symbol_short!("RECON_DIV"));

    let nonce = req_id(&f.env, 61);
    let valid_until = 1_100u32;
    let msg_on_net_a = f.env.as_contract(&f.vault_id, || {
        build_pq_unpause_message(&f.env, &nonce, valid_until)
    });
    let sig = f.sign_pq(&msg_on_net_a);

    // Switch network_id (e.g. Testnet -> Mainnet) and replay exact signature -> MUST panic!
    f.env.ledger().with_mut(|li| {
        li.network_id = [0x99u8; 32];
    });
    f.client().unpause_pq(&nonce, &valid_until, &sig);
}

#[test]
fn cold_wallet_sweep_transfers_only_to_allowlisted_cold_wallet() {
    let f = setup();
    let id = req_id(&f.env, 70);

    // Sweep 400 (> 50 hot cap, > 80 window cap) strictly to allowlisted cold_wallet
    f.client().sweep_to_cold(&id, &f.token_id, &400, &1_100);
    assert_eq!(f.token().balance(&f.cold_wallet), 400);
    assert_eq!(f.token().balance(&f.vault_id), 600);

    // Cannot sweep while paused
    f.client().pause(&f.guardian, &symbol_short!("ALERT"));
    let paused_sweep = f
        .client()
        .try_sweep_to_cold(&req_id(&f.env, 71), &f.token_id, &50, &1_100);
    assert_eq!(paused_sweep, Err(Ok(VaultError::VaultPaused)));
}

#[test]
#[should_panic]
fn payout_fails_without_operator_auth() {
    let env = Env::default();
    env.ledger().with_mut(|li| {
        li.sequence_number = 1_000;
        li.timestamp = 1_700_000_000;
    });

    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let guardian = Address::generate(&env);
    let recipient = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = sac.address();

    let vault_id = env.register(
        OmnibusVault,
        (
            &admin,
            &operator,
            &guardian,
            200u32,
            Option::<Address>::None,
            Option::<BytesN<1312>>::None,
        ),
    );
    let client = OmnibusVaultClient::new(&env, &vault_id);

    env.mock_all_auths();
    client.configure_asset(&token_id, &true, &50, &200, &80, &3_600);
    StellarAssetClient::new(&env, &token_id).mint(&vault_id, &500);

    env.set_auths(&[]);
    client.payout(&req_id(&env, 40), &token_id, &recipient, &10, &1_100);
}

#[test]
fn property_invariants_hold_under_randomized_payout_and_window_sequences() {
    let f = setup();
    let initial_supply = f.token().balance(&f.vault_id);
    let mut expected_total_paid = 0i128;
    let mut prng: u64 = 0x9E37_79B9_7F4A_7C15;

    for step in 0u32..60 {
        // Deterministic xorshift64* sequence
        prng ^= prng >> 12;
        prng ^= prng << 25;
        prng ^= prng >> 27;
        let sample = prng.wrapping_mul(0x2545_F491_4F6C_DD1D);

        // Occasionally advance timestamp across window boundaries
        if step % 9 == 0 {
            f.env.ledger().with_mut(|li| {
                li.timestamp += 3_600;
                li.sequence_number += 5;
            });
        }

        let amount = ((sample % 75) + 1) as i128; // ranges 1..=75 (tests both <=50 and >50)
        let mut raw_id = [0u8; 32];
        raw_id[0..4].copy_from_slice(&step.to_be_bytes());
        let id = BytesN::from_array(&f.env, &raw_id);
        let valid_until = f.env.ledger().sequence() + 50;

        let ts = f.env.ledger().timestamp();
        let spent_before = f.client().get_window_spent(&f.token_id, &ts);
        let res = f
            .client()
            .try_payout(&id, &f.token_id, &f.recipient, &amount, &valid_until);

        let spent_after = f.client().get_window_spent(&f.token_id, &ts);
        // Invariant 1: window cap is NEVER exceeded
        assert!(spent_after <= 80);

        if res.is_ok() {
            assert!(amount <= 50);
            assert_eq!(spent_after, spent_before + amount);
            assert!(f.client().is_request_used(&id));
            expected_total_paid += amount;

            // Invariant 2: immediate replay of any succeeded request_id ALWAYS fails
            let replay = f
                .client()
                .try_payout(&id, &f.token_id, &f.recipient, &amount, &valid_until);
            assert_eq!(replay, Err(Ok(VaultError::DuplicateRequest)));
        } else {
            assert_eq!(spent_after, spent_before);
        }

        // Invariant 3: strict token conservation on every step
        assert_eq!(
            f.token().balance(&f.vault_id) + f.token().balance(&f.recipient),
            initial_supply
        );
        assert_eq!(f.token().balance(&f.recipient), expected_total_paid);
    }
}
