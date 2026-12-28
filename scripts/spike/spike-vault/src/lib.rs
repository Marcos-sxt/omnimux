#![no_std]
use soroban_sdk::{contract, contractimpl, contracttype, token, Address, Env};

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Operator,
}

#[contract]
pub struct SpikeVault;

#[contractimpl]
impl SpikeVault {
    pub fn initialize(env: Env, operator: Address) {
        if env.storage().instance().has(&DataKey::Operator) {
            panic!("already initialized");
        }
        env.storage().instance().set(&DataKey::Operator, &operator);
    }

    pub fn get_operator(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Operator)
            .expect("not initialized")
    }

    pub fn payout(env: Env, asset: Address, to: Address, amount: i128) {
        let operator: Address = env
            .storage()
            .instance()
            .get(&DataKey::Operator)
            .expect("not initialized");
        operator.require_auth();
        assert!(amount > 0, "amount must be positive");
        let client = token::Client::new(&env, &asset);
        client.transfer(&env.current_contract_address(), &to, &amount);
    }
}

