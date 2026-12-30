use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VaultError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Unauthorized = 3,
    VaultPaused = 4,
    AssetNotEnabled = 5,
    InvalidAmount = 6,
    InvalidPolicy = 7,
    ExceedsPerTxLimit = 8,
    ExceedsWindowLimit = 9,
    RequestExpired = 10,
    RequestTtlTooLong = 11,
    DuplicateRequest = 12,
    ArithmeticOverflow = 13,
    PqKeyNotConfigured = 14,
    ExceedsTier2Limit = 15,
    ColdWalletNotConfigured = 16,
    InvalidDestination = 17,
    PqApprovalRequired = 18,
    ExceedsSweepLimit = 19,
    InvalidColdWallet = 20,
}
