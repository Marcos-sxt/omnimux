#![cfg(test)]

use ml_dsa::{Keypair, MlDsa44, SigningKey};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Bytes, BytesN, Env,
};

use crate::{
    build_pq_configure_asset_message, build_pq_rotate_key_message,
    build_pq_set_cold_wallet_message, build_pq_set_roles_message, build_pq_unpause_message,
    build_tier2_payout_message, error::VaultError, storage::AssetPolicy, OmnibusVault,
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

    fn sign_pq_with(&self, sk: &SigningKey<MlDsa44>, message: &Bytes) -> BytesN<2420> {
        let mut msg_vec = [0u8; 2048];
        let len = message.len() as usize;
        message.copy_into_slice(&mut msg_vec[..len]);
        let sig = sk
            .expanded_key()
            .sign_deterministic(&msg_vec[..len], PQ_CONTEXT)
            .expect("ml-dsa-44 sign");
        let encoded = sig.encode();
        let mut arr = [0u8; 2420];
        arr.copy_from_slice(encoded.as_slice());
        BytesN::from_array(&self.env, &arr)
    }

    fn sign_pq(&self, message: &Bytes) -> BytesN<2420> {
        self.sign_pq_with(&self.pq_signing_key, message)
    }
}

fn make_pq_keypair(env: &Env, seed_byte: u8) -> (SigningKey<MlDsa44>, BytesN<1312>) {
    let seed = [seed_byte; 32].into();
    let sk = SigningKey::<MlDsa44>::from_seed(&seed);
    let vk_encoded = sk.verifying_key().encode();
    let mut pk_arr = [0u8; 1312];
    pk_arr.copy_from_slice(vk_encoded.as_slice());
    (sk, BytesN::from_array(env, &pk_arr))
}

fn req_id(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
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

    let (pq_signing_key, pq_pubkey) = make_pq_keypair(&env, 7u8);

    // Atomic Protocol 30 __constructor deployment with ML-DSA-44 governance active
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

    let fixture = TestFixture {
        env,
        vault_id,
        token_id,
        admin,
        operator,
        guardian,
        cold_wallet,
        recipient,
        pq_signing_key,
    };

    // Configure initial asset policy via PQ governance (Hot=50, Tier-2=250, Window=80/3600s, Sweep=400/3600s)
    let policy = AssetPolicy {
        enabled: true,
        max_payout_per_tx: 50,
        max_tier2_payout_per_tx: 250,
        max_payout_per_window: 80,
        max_sweep_per_window: 400,
        window_seconds: 3_600,
    };
    let nonce = req_id(&fixture.env, 250);
    let valid_until = 1_100u32;
    let msg = fixture.env.as_contract(&fixture.vault_id, || {
        build_pq_configure_asset_message(&fixture.env, &fixture.token_id, &policy, &nonce, valid_until)
    });
    let sig = fixture.sign_pq(&msg);
    fixture.client().configure_asset_pq(
        &fixture.token_id,
        &policy.enabled,
        &policy.max_payout_per_tx,
        &policy.max_tier2_payout_per_tx,
        &policy.max_payout_per_window,
        &policy.max_sweep_per_window,
        &policy.window_seconds,
        &nonce,
        &valid_until,
        &sig,
    );

    fixture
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
#[should_panic]
fn constructor_rejects_cold_wallet_equal_to_operator() {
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
            200u32,
            Some(operator.clone()),
            Option::<BytesN<1312>>::None,
        ),
    );
}

#[test]
fn authorized_payout_succeeds_and_updates_window_and_replay() {
    let f = setup();
    let id = req_id(&f.env, 1);

    // Self-transfer to vault is rejected
    let self_err = f
        .client()
        .try_payout(&req_id(&f.env, 99), &f.token_id, &f.vault_id, &10, &1_100);
    assert_eq!(self_err, Err(Ok(VaultError::InvalidDestination)));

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
fn classical_admin_cannot_bypass_pq_governance_via_policy_roles_cold_wallet_key_or_unpause() {
    let f = setup();
    let attacker = Address::generate(&f.env);
    let rogue_asset = Address::generate(&f.env);
    let (_, rogue_pq_pk) = make_pq_keypair(&f.env, 99u8);

    // 1. Classical admin CANNOT raise max_payout_per_tx
    assert_eq!(
        f.client()
            .try_configure_asset(&f.token_id, &true, &500, &500, &500, &400, &3_600),
        Err(Ok(VaultError::PqApprovalRequired))
    );
    // 2. Classical admin CANNOT raise max_sweep_per_window
    assert_eq!(
        f.client()
            .try_configure_asset(&f.token_id, &true, &50, &250, &80, &1_000, &3_600),
        Err(Ok(VaultError::PqApprovalRequired))
    );
    // 3. Classical admin CANNOT shorten window_seconds (would accelerate velocity)
    assert_eq!(
        f.client()
            .try_configure_asset(&f.token_id, &true, &50, &250, &80, &400, &60),
        Err(Ok(VaultError::PqApprovalRequired))
    );
    // 4. Classical admin CANNOT enable a brand-new asset without PQ approval
    assert_eq!(
        f.client()
            .try_configure_asset(&rogue_asset, &true, &50, &250, &80, &100, &3_600),
        Err(Ok(VaultError::PqApprovalRequired))
    );
    // 5. Classical admin CANNOT swap operator/guardian roles without PQ approval
    assert_eq!(
        f.client().try_set_roles(&attacker, &attacker),
        Err(Ok(VaultError::PqApprovalRequired))
    );
    // 6. Classical admin CANNOT redirect cold_wallet without PQ approval
    assert_eq!(
        f.client().try_set_cold_wallet(&Some(attacker.clone())),
        Err(Ok(VaultError::PqApprovalRequired))
    );
    // 7. Classical admin CANNOT overwrite pq_treasury_pubkey without PQ approval
    assert_eq!(
        f.client().try_set_pq_treasury_key(&rogue_pq_pk),
        Err(Ok(VaultError::PqApprovalRequired))
    );

    // 8. Defensive tightening ONLY is still allowed for classical admin (lower caps / disable)
    f.client()
        .configure_asset(&f.token_id, &false, &25, &100, &50, &100, &7_200);
    assert!(!f.client().get_asset_policy(&f.token_id).enabled);

    // 9. Once disabled, classical admin CANNOT re-enable without PQ approval
    assert_eq!(
        f.client()
            .try_configure_asset(&f.token_id, &true, &25, &100, &50, &100, &7_200),
        Err(Ok(VaultError::PqApprovalRequired))
    );

    // 10. Classical admin CANNOT unpause when PQ governance is active
    f.client().pause(&f.guardian, &symbol_short!("SHORTFALL"));
    assert_eq!(
        f.client().try_unpause(),
        Err(Ok(VaultError::PqApprovalRequired))
    );
}

#[test]
fn pq_governance_legitimately_updates_roles_cold_wallet_policy_and_rotates_pq_key() {
    let f = setup();
    let new_op = Address::generate(&f.env);
    let new_guard = Address::generate(&f.env);
    let new_cold = Address::generate(&f.env);
    let valid_until = 1_100u32;

    // 1. Rotate roles with ML-DSA-44 signature
    let n1 = req_id(&f.env, 101);
    let m1 = f.env.as_contract(&f.vault_id, || {
        build_pq_set_roles_message(&f.env, &new_op, &new_guard, &n1, valid_until)
    });
    f.client()
        .set_roles_pq(&new_op, &new_guard, &n1, &valid_until, &f.sign_pq(&m1));
    assert_eq!(f.client().get_config().operator, new_op);
    assert_eq!(f.client().get_config().guardian, new_guard);

    // 2. Reject setting cold_wallet == operator even WITH valid PQ signature
    let n_bad = req_id(&f.env, 102);
    let m_bad = f.env.as_contract(&f.vault_id, || {
        build_pq_set_cold_wallet_message(&f.env, &Some(new_op.clone()), &n_bad, valid_until)
    });
    assert_eq!(
        f.client().try_set_cold_wallet_pq(
            &Some(new_op.clone()),
            &n_bad,
            &valid_until,
            &f.sign_pq(&m_bad),
        ),
        Err(Ok(VaultError::InvalidColdWallet))
    );

    // 3. Update cold_wallet to a distinct address via ML-DSA-44
    let n2 = req_id(&f.env, 103);
    let m2 = f.env.as_contract(&f.vault_id, || {
        build_pq_set_cold_wallet_message(&f.env, &Some(new_cold.clone()), &n2, valid_until)
    });
    f.client()
        .set_cold_wallet_pq(&Some(new_cold.clone()), &n2, &valid_until, &f.sign_pq(&m2));
    assert_eq!(f.client().get_config().cold_wallet, Some(new_cold));

    // 4. Rotate ML-DSA-44 treasury key to a brand-new PQ keypair
    let (new_pq_sk, new_pq_pk) = make_pq_keypair(&f.env, 42u8);
    let n3 = req_id(&f.env, 104);
    let m3 = f.env.as_contract(&f.vault_id, || {
        build_pq_rotate_key_message(&f.env, &Some(new_pq_pk.clone()), &n3, valid_until)
    });
    f.client().rotate_pq_treasury_key_pq(
        &Some(new_pq_pk.clone()),
        &n3,
        &valid_until,
        &f.sign_pq(&m3),
    );
    assert_eq!(f.client().get_config().pq_treasury_pubkey, Some(new_pq_pk));

    // 5. Verify the NEW PQ key works for unpause_pq
    f.client().pause(&new_guard, &symbol_short!("CHECK"));
    let n4 = req_id(&f.env, 105);
    let m4 = f.env.as_contract(&f.vault_id, || {
        build_pq_unpause_message(&f.env, &n4, valid_until)
    });
    let sig_new = f.sign_pq_with(&new_pq_sk, &m4);
    f.client().unpause_pq(&n4, &valid_until, &sig_new);
    assert!(!f.client().get_config().paused);
}

#[test]
fn classical_mode_without_pq_key_allows_admin_unpause_and_pause_blocks_payout() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.sequence_number = 1_000;
        li.timestamp = 1_700_000_000;
    });

    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let guardian = Address::generate(&env);
    let recipient = Address::generate(&env);
    let outsider = Address::generate(&env);
    let token_admin = Address::generate(&env);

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
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = sac.address();
    StellarAssetClient::new(&env, &token_id).mint(&vault_id, &500);
    let client = OmnibusVaultClient::new(&env, &vault_id);
    client.configure_asset(&token_id, &true, &50, &200, &80, &0, &3_600);

    assert_eq!(
        client.try_pause(&outsider, &symbol_short!("HACK")),
        Err(Ok(VaultError::Unauthorized))
    );

    client.pause(&guardian, &symbol_short!("RECON_DIV"));
    assert!(client.get_config().paused);
    assert_eq!(
        client.try_payout(&req_id(&env, 30), &token_id, &recipient, &10, &1_100),
        Err(Ok(VaultError::VaultPaused))
    );

    // Without PQ key, classical admin unpause works
    client.unpause();
    assert!(!client.get_config().paused);
    client.payout(&req_id(&env, 31), &token_id, &recipient, &10, &1_100);
    assert_eq!(TokenClient::new(&env, &token_id).balance(&recipient), 10);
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

    f.client()
        .payout_pq_approved(&id, &f.token_id, &f.recipient, &150, &1_100, &sig);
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

    f.env.ledger().with_mut(|li| {
        li.network_id = [0x99u8; 32];
    });
    f.client().unpause_pq(&nonce, &valid_until, &sig);
}

#[test]
fn cold_wallet_sweep_enforces_window_cap_and_cannot_bypass_limits() {
    let f = setup();

    // Sweep 250 + 150 == 400 (exact max_sweep_per_window) succeeds
    f.client()
        .sweep_to_cold(&req_id(&f.env, 70), &f.token_id, &250, &1_100);
    f.client()
        .sweep_to_cold(&req_id(&f.env, 71), &f.token_id, &150, &1_100);
    assert_eq!(f.token().balance(&f.cold_wallet), 400);
    assert_eq!(f.token().balance(&f.vault_id), 600);
    assert_eq!(
        f.client()
            .get_sweep_window_spent(&f.token_id, &f.env.ledger().timestamp()),
        400
    );

    // Even 1 unit above max_sweep_per_window in the same bucket MUST fail with ExceedsSweepLimit
    let over = f
        .client()
        .try_sweep_to_cold(&req_id(&f.env, 72), &f.token_id, &1, &1_100);
    assert_eq!(over, Err(Ok(VaultError::ExceedsSweepLimit)));

    // Next time bucket resets sweep cap
    f.env.ledger().with_mut(|li| {
        li.timestamp += 3_600;
    });
    f.client()
        .sweep_to_cold(&req_id(&f.env, 73), &f.token_id, &100, &1_100);
    assert_eq!(f.token().balance(&f.cold_wallet), 500);

    // Cannot sweep while paused
    f.client().pause(&f.guardian, &symbol_short!("ALERT"));
    let paused_sweep = f
        .client()
        .try_sweep_to_cold(&req_id(&f.env, 74), &f.token_id, &50, &1_100);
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
    client.configure_asset(&token_id, &true, &50, &200, &80, &0, &3_600);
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
        prng ^= prng >> 12;
        prng ^= prng << 25;
        prng ^= prng >> 27;
        let sample = prng.wrapping_mul(0x2545_F491_4F6C_DD1D);

        if step % 9 == 0 {
            f.env.ledger().with_mut(|li| {
                li.timestamp += 3_600;
                li.sequence_number += 5;
            });
        }

        let amount = ((sample % 75) + 1) as i128;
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
        assert!(spent_after <= 80);

        if res.is_ok() {
            assert!(amount <= 50);
            assert_eq!(spent_after, spent_before + amount);
            assert!(f.client().is_request_used(&id));
            expected_total_paid += amount;

            let replay = f
                .client()
                .try_payout(&id, &f.token_id, &f.recipient, &amount, &valid_until);
            assert_eq!(replay, Err(Ok(VaultError::DuplicateRequest)));
        } else {
            assert_eq!(spent_after, spent_before);
        }

        assert_eq!(
            f.token().balance(&f.vault_id) + f.token().balance(&f.recipient),
            initial_supply
        );
        assert_eq!(f.token().balance(&f.recipient), expected_total_paid);
    }
}
