//! Spending-cap and input-guard tests for purchase_pack / withdraw_token on real
//! bytecode (LiteSVM), incl. the UTC-day rollover exercised by warping the
//! Clock sysvar — the only place the roll_day path runs (no other test
//! advances the calendar).
//!
//! Run `anchor build` first so target/deploy/tangem_gacha_vault.so exists.

mod common;

use anchor_lang::{AccountDeserialize, AccountSerialize, Discriminator, InstructionData, ToAccountMetas};
use litesvm::LiteSVM;
use solana_sdk::{
    account::Account,
    clock::Clock,
    instruction::{AccountMeta, Instruction},
    pubkey,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_instruction, system_program,
    transaction::Transaction,
};
use tangem_gacha_vault::{
    accounts, instruction, Config, SessionKeyRotated, Vault, VaultUpdated, CONFIG_SEED, VAULT_SEED,
};

const PROGRAM_ID: Pubkey = tangem_gacha_vault::ID;
const TOKEN_PROGRAM_ID: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM_ID: Pubkey = pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SECONDS_PER_DAY: i64 = 86_400;
const D: u64 = 300_000_000; // per_spin_cap == daily_cap (min_fee_bps = 0 and fee_amount = 0)

fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), TOKEN_PROGRAM_ID.as_ref(), mint.as_ref()],
        &ATA_PROGRAM_ID,
    )
    .0
}

fn set_day(svm: &mut LiteSVM, unix: i64) {
    let mut clock = svm.get_sysvar::<Clock>();
    clock.unix_timestamp = unix;
    svm.set_sysvar::<Clock>(&clock);
}

fn day_start(day: i64) -> i64 {
    day * SECONDS_PER_DAY + 10
}

fn create_mint(svm: &mut LiteSVM, payer: &Keypair, authority: &Pubkey) -> Pubkey {
    let mint = Keypair::new();
    let rent = svm.minimum_balance_for_rent_exemption(82);
    let create = system_instruction::create_account(
        &payer.pubkey(),
        &mint.pubkey(),
        rent,
        82,
        &TOKEN_PROGRAM_ID,
    );
    let mut data = vec![20u8, 6]; // InitializeMint2, 6 decimals
    data.extend_from_slice(authority.as_ref());
    data.push(0);
    let init = Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![AccountMeta::new(mint.pubkey(), false)],
        data,
    };
    let tx = Transaction::new_signed_with_payer(
        &[create, init],
        Some(&payer.pubkey()),
        &[payer, &mint],
        svm.latest_blockhash(),
    );
    svm.send_transaction(tx).expect("create mint");
    mint.pubkey()
}

fn create_ata(svm: &mut LiteSVM, payer: &Keypair, owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    let addr = ata(owner, mint);
    let ix = Instruction {
        program_id: ATA_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(payer.pubkey(), true),
            AccountMeta::new(addr, false),
            AccountMeta::new_readonly(*owner, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(system_program::ID, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
        ],
        data: vec![1], // CreateIdempotent
    };
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&payer.pubkey()),
        &[payer],
        svm.latest_blockhash(),
    );
    svm.send_transaction(tx).expect("create ata");
    addr
}

fn mint_to(
    svm: &mut LiteSVM,
    payer: &Keypair,
    mint: &Pubkey,
    dest: &Pubkey,
    authority: &Keypair,
    amount: u64,
) {
    let mut data = vec![7u8];
    data.extend_from_slice(&amount.to_le_bytes());
    let ix = Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*mint, false),
            AccountMeta::new(*dest, false),
            AccountMeta::new_readonly(authority.pubkey(), true),
        ],
        data,
    };
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&payer.pubkey()),
        &[payer, authority],
        svm.latest_blockhash(),
    );
    svm.send_transaction(tx).expect("mint_to");
}

struct World {
    svm: LiteSVM,
    cold: Keypair,
    hot: Keypair,
    payer: Keypair,
    mint: Pubkey,
    vault: Pubkey,
    vault_usdc: Pubkey,
    config: Pubkey,
    gacha_usdc: Pubkey,
    fee_usdc: Pubkey,
}

fn setup() -> World {
    let mut svm = LiteSVM::new();
    svm.add_program_from_file(PROGRAM_ID, common::program_so_path())
        .expect("run `anchor build` first");

    let payer = Keypair::new();
    let cold = Keypair::new();
    let hot = Keypair::new();
    // Owner and session key have no SOL: a separate sponsor funds all fees.
    svm.airdrop(&payer.pubkey(), 10_000_000_000).unwrap();
    set_day(&mut svm, day_start(100));

    let mint = create_mint(&mut svm, &payer, &payer.pubkey());
    let (vault, _) =
        Pubkey::find_program_address(&[VAULT_SEED, cold.pubkey().as_ref()], &PROGRAM_ID);
    let vault_usdc = create_ata(&mut svm, &payer, &vault, &mint);
    mint_to(&mut svm, &payer, &mint, &vault_usdc, &payer, 100 * D);
    let gacha_owner = Keypair::new();
    let gacha_usdc = create_ata(&mut svm, &payer, &gacha_owner.pubkey(), &mint);
    let fee_owner = Keypair::new();
    let fee_usdc = create_ata(&mut svm, &payer, &fee_owner.pubkey(), &mint);

    // Config written directly (initialize_config's upgrade-authority gate needs
    // ProgramData, which litesvm's add_program does not create); min_fee_bps = 0 and fee_amount = 0.
    let (config, bump) = Pubkey::find_program_address(&[CONFIG_SEED], &PROGRAM_ID);
    let cfg = Config {
        admin: Pubkey::new_unique(),
        usdc_mint: mint,
        gacha_usdc_account: gacha_usdc,
        fee_usdc_account: fee_usdc,
        min_fee_bps: 0,
        max_fee_bps: 1_000,
        paused: false,
        _reserved: [0; 32],
        bump,
    };
    let mut data = Vec::new();
    cfg.try_serialize(&mut data).unwrap();
    let lamports = svm.minimum_balance_for_rent_exemption(data.len());
    svm.set_account(
        config,
        Account {
            lamports,
            data,
            owner: PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();

    let ix = Instruction {
        program_id: PROGRAM_ID,
        accounts: accounts::InitVault {
            vault,
            owner: cold.pubkey(),
            payer: payer.pubkey(),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: instruction::InitVault {
            session_key: hot.pubkey(),
            per_spin_cap: D,
            daily_cap: D,
        }
        .data(),
    };
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&payer.pubkey()),
        &[&payer, &cold],
        svm.latest_blockhash(),
    );
    svm.send_transaction(tx).expect("init_vault");

    World {
        svm,
        cold,
        hot,
        payer,
        mint,
        vault,
        vault_usdc,
        config,
        gacha_usdc,
        fee_usdc,
    }
}

/// Rewrites the config PDA in place — the direct-write analogue of an admin
/// `update_config`, for pointing treasuries at arbitrary accounts.
fn set_config(w: &mut World, gacha_usdc_account: Pubkey, fee_usdc_account: Pubkey) {
    let (config, bump) = Pubkey::find_program_address(&[CONFIG_SEED], &PROGRAM_ID);
    let cfg = Config {
        admin: Pubkey::new_unique(),
        usdc_mint: w.mint,
        gacha_usdc_account,
        fee_usdc_account,
        min_fee_bps: 0,
        max_fee_bps: 1_000,
        paused: false,
        _reserved: [0; 32],
        bump,
    };
    let mut data = Vec::new();
    cfg.try_serialize(&mut data).unwrap();
    let lamports = w.svm.minimum_balance_for_rent_exemption(data.len());
    w.svm
        .set_account(
            config,
            Account {
                lamports,
                data,
                owner: PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
}

fn send_spin(w: &mut World, amount: u64, tag: u8) -> Result<(), String> {
    // unique memo per call so identical spins do not collide on the
    // blockhash-based dedup
    send_spin_memo(w, amount, format!("dev-test-{tag}:open"))
}

fn send_spin_memo(w: &mut World, amount: u64, memo: String) -> Result<(), String> {
    let ix = Instruction {
        program_id: PROGRAM_ID,
        accounts: accounts::PurchasePack {
            config: w.config,
            vault: w.vault,
            session_key: w.hot.pubkey(),
            usdc_mint: w.mint,
            vault_usdc: w.vault_usdc,
            gacha_usdc: w.gacha_usdc,
            fee_usdc: w.fee_usdc,
            token_program: TOKEN_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: instruction::PurchasePack {
            amount,
            fee_amount: 0,
            memo,
        }
        .data(),
    };
    w.svm.expire_blockhash();
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&w.payer.pubkey()),
        &[&w.payer, &w.hot],
        w.svm.latest_blockhash(),
    );
    w.svm
        .send_transaction(tx)
        .map(|_| ())
        .map_err(|f| f.meta.logs.join("\n"))
}

/// Two full-cap spins on the same UTC day: the second must be refused.
#[test]
fn same_day_second_full_spin_blocked() {
    let mut w = setup();
    send_spin(&mut w, D, 1).expect("first spin fits the fresh day");
    let err = send_spin(&mut w, D, 2).expect_err("second same-day spin must exceed the cap");
    assert!(err.contains("ExceedsDailyCap"), "got:\n{err}");
}

/// After UTC midnight the budget resets and a full-cap spin fits again.
#[test]
fn day_rollover_resets_the_budget() {
    let mut w = setup();
    send_spin(&mut w, D, 1).expect("day-0 spin");
    let err = send_spin(&mut w, D, 2).expect_err("same-day repeat blocked");
    assert!(err.contains("ExceedsDailyCap"), "got:\n{err}");

    set_day(&mut w.svm, day_start(101));
    send_spin(&mut w, D, 3).expect("fresh UTC day allows a full spin again");
}

/// per_spin_cap binds independently of the daily budget.
#[test]
fn per_spin_cap_enforced() {
    let mut w = setup();
    let err = send_spin(&mut w, D + 1, 1).expect_err("above per-spin cap");
    assert!(err.contains("ExceedsPerSpinCap"), "got:\n{err}");
}

/// The memo is CC's reconciliation key: an empty or over-long one is refused
/// before any USDC moves.
#[test]
fn memo_bounds_enforced() {
    let mut w = setup();
    let err = send_spin_memo(&mut w, D, String::new()).expect_err("empty memo must fail");
    assert!(err.contains("InvalidMemo"), "got:\n{err}");

    let err = send_spin_memo(&mut w, D, "x".repeat(257)).expect_err("over-long memo must fail");
    assert!(err.contains("InvalidMemo"), "got:\n{err}");

    // 256 is the boundary and must still pass.
    send_spin_memo(&mut w, D, "x".repeat(256)).expect("256-byte memo is the limit, not past it");
}

/// A zero-amount spin is refused (it would burn a memo for nothing).
#[test]
fn zero_amount_spin_rejected() {
    let mut w = setup();
    let err = send_spin(&mut w, 0, 1).expect_err("zero amount must fail");
    assert!(err.contains("ZeroAmount"), "got:\n{err}");
}

/// A wrong-mint treasury in the config must fail the FIRST spin loudly — even
/// at min_fee_bps = 0 and fee_amount = 0, when no fee transfer would touch the account. Without the
/// `token::mint` pin this misconfiguration passes silently until the fee is
/// raised, then breaks every spin of every vault at once.
#[test]
fn wrong_mint_fee_treasury_fails_first_spin_even_at_zero_fee() {
    let mut w = setup();

    let payer = w.payer.insecure_clone();
    let wrong_mint = create_mint(&mut w.svm, &payer, &payer.pubkey());
    let wrong_owner = Keypair::new();
    let wrong_fee = create_ata(&mut w.svm, &payer, &wrong_owner.pubkey(), &wrong_mint);

    let (gacha_usdc, real_fee) = (w.gacha_usdc, w.fee_usdc);
    set_config(&mut w, gacha_usdc, wrong_fee);
    w.fee_usdc = wrong_fee; // pass the account the config now names
    let err = send_spin(&mut w, D, 1).expect_err("wrong-mint fee treasury must fail the spin");
    assert!(err.contains("ConstraintTokenMint"), "got:\n{err}");

    // Positive control: restoring the correct account makes the same spin pass,
    // so the failure above is the mint pin and nothing else.
    set_config(&mut w, gacha_usdc, real_fee);
    w.fee_usdc = real_fee;
    send_spin(&mut w, D, 2).expect("correct fee treasury spins fine");
}

/// Same trap on the spin-payment leg: a wrong-mint `gacha_usdc_account` must
/// be a constraint failure, not a token-program error inside the CPI.
#[test]
fn wrong_mint_gacha_treasury_fails_spin() {
    let mut w = setup();

    let payer = w.payer.insecure_clone();
    let wrong_mint = create_mint(&mut w.svm, &payer, &payer.pubkey());
    let wrong_owner = Keypair::new();
    let wrong_gacha = create_ata(&mut w.svm, &payer, &wrong_owner.pubkey(), &wrong_mint);

    let fee_usdc = w.fee_usdc;
    set_config(&mut w, wrong_gacha, fee_usdc);
    w.gacha_usdc = wrong_gacha; // pass the account the config now names
    let err = send_spin(&mut w, D, 1).expect_err("wrong-mint gacha treasury must fail the spin");
    assert!(err.contains("ConstraintTokenMint"), "got:\n{err}");
}

fn send_withdraw(w: &mut World, destination: Pubkey, amount: u64) -> Result<(), String> {
    let ix = Instruction {
        program_id: PROGRAM_ID,
        accounts: accounts::WithdrawToken {
            vault: w.vault,
            owner: w.cold.pubkey(),
            source: w.vault_usdc,
            mint: w.mint,
            destination,
            token_program: TOKEN_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: instruction::WithdrawToken { amount }.data(),
    };
    w.svm.expire_blockhash();
    let cold = w.cold.insecure_clone();
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&w.payer.pubkey()),
        &[&w.payer, &cold],
        w.svm.latest_blockhash(),
    );
    w.svm
        .send_transaction(tx)
        .map(|_| ())
        .map_err(|f| f.meta.logs.join("\n"))
}

/// `withdraw_token` with the source as its own destination must be rejected:
/// spl-token's self-transfer returns Ok having moved nothing, and the
/// TokenWithdrawn event would falsely report the full amount.
#[test]
fn withdraw_token_rejects_source_as_destination() {
    let mut w = setup();
    let vault_usdc = w.vault_usdc;
    let err = send_withdraw(&mut w, vault_usdc, D).expect_err("self-transfer must fail");
    assert!(err.contains("Unauthorized"), "got:\n{err}");

    // Positive control: a real destination of the same mint receives the funds.
    let payer = w.payer.insecure_clone();
    let recipient = Keypair::new();
    let dest = create_ata(&mut w.svm, &payer, &recipient.pubkey(), &w.mint);
    send_withdraw(&mut w, dest, D).expect("withdraw to a distinct account succeeds");
    let acc = w.svm.get_account(&dest).unwrap();
    let amount = u64::from_le_bytes(acc.data[64..72].try_into().unwrap());
    assert_eq!(amount, D, "the full amount must actually arrive");
}

fn send_owner(w: &mut World, ix: Instruction) -> Result<Vec<String>, String> {
    w.svm.expire_blockhash();
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&w.payer.pubkey()),
        &[&w.payer, &w.cold],
        w.svm.latest_blockhash(),
    );
    w.svm
        .send_transaction(tx)
        .map(|m| m.logs)
        .map_err(|f| f.meta.logs.join("\n"))
}

#[test]
fn spin_fee_can_be_sponsored_without_owner_or_session_sol() {
    let mut w = setup();
    let sponsor_before = w.svm.get_balance(&w.payer.pubkey()).unwrap();
    send_spin(&mut w, D, 1).expect("session consent with a separate fee payer");
    assert_eq!(w.svm.get_balance(&w.hot.pubkey()).unwrap_or(0), 0);
    assert_eq!(w.svm.get_balance(&w.cold.pubkey()).unwrap_or(0), 0);
    assert!(w.svm.get_balance(&w.payer.pubkey()).unwrap() < sponsor_before);
    let treasury = w.svm.get_account(&w.gacha_usdc).unwrap();
    assert_eq!(
        u64::from_le_bytes(treasury.data[64..72].try_into().unwrap()),
        D
    );
}

/// Funding is an ordinary SPL transfer, with owner consent but no owner SOL.
#[test]
fn owner_can_fund_vault_with_separate_sponsor() {
    let mut w = setup();
    let payer = w.payer.insecure_clone();
    let sponsor_before = w.svm.get_balance(&payer.pubkey()).unwrap();
    let owner_usdc = create_ata(&mut w.svm, &payer, &w.cold.pubkey(), &w.mint);
    mint_to(&mut w.svm, &payer, &w.mint, &owner_usdc, &payer, D);
    let before = w.svm.get_account(&w.vault_usdc).unwrap();
    let before_amount = u64::from_le_bytes(before.data[64..72].try_into().unwrap());
    let mut data = vec![12]; // TransferChecked
    data.extend_from_slice(&D.to_le_bytes());
    data.push(6);
    let ix = Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(owner_usdc, false),
            AccountMeta::new_readonly(w.mint, false),
            AccountMeta::new(w.vault_usdc, false),
            AccountMeta::new_readonly(w.cold.pubkey(), true),
        ],
        data,
    };
    send_owner(&mut w, ix).expect("sponsor pays network fee; owner authorizes USDC");
    let after = w.svm.get_account(&w.vault_usdc).unwrap();
    assert_eq!(
        u64::from_le_bytes(after.data[64..72].try_into().unwrap()),
        before_amount + D
    );
    assert_eq!(w.svm.get_balance(&w.cold.pubkey()).unwrap_or(0), 0);
    assert_eq!(w.svm.get_balance(&w.hot.pubkey()).unwrap_or(0), 0);
    assert!(w.svm.get_balance(&payer.pubkey()).unwrap() < sponsor_before);
}

#[test]
fn session_key_cannot_withdraw_or_rotate() {
    let mut w = setup();
    let hot = w.hot.pubkey();
    let instructions = [
        Instruction {
            program_id: PROGRAM_ID,
            accounts: accounts::WithdrawToken {
                vault: w.vault,
                owner: hot,
                source: w.vault_usdc,
                mint: w.mint,
                destination: w.gacha_usdc,
                token_program: TOKEN_PROGRAM_ID,
            }
            .to_account_metas(None),
            data: instruction::WithdrawToken { amount: 1 }.data(),
        },
        Instruction {
            program_id: PROGRAM_ID,
            accounts: accounts::WithdrawSol {
                vault: w.vault,
                owner: hot,
                recipient: hot,
            }
            .to_account_metas(None),
            data: instruction::WithdrawSol { lamports: 1 }.data(),
        },
        Instruction {
            program_id: PROGRAM_ID,
            accounts: accounts::OwnerAuthority {
                vault: w.vault,
                owner: hot,
            }
            .to_account_metas(None),
            data: instruction::UpdateVault {
                session_key: Some(Pubkey::new_unique()),
                per_spin_cap: None,
                daily_cap: None,
            }
            .data(),
        },
    ];
    let vault_before = w.svm.get_account(&w.vault).unwrap();
    let funds_before = w.svm.get_account(&w.vault_usdc).unwrap();
    for ix in instructions {
        w.svm.expire_blockhash();
        let tx = Transaction::new_signed_with_payer(
            &[ix],
            Some(&w.payer.pubkey()),
            &[&w.payer, &w.hot],
            w.svm.latest_blockhash(),
        );
        let err = w
            .svm
            .send_transaction(tx)
            .expect_err("session key is not the owner");
        assert!(
            err.meta.logs.iter().any(|l| l.contains("ConstraintSeeds")),
            "{:?}",
            err.meta.logs
        );
    }
    assert_eq!(w.svm.get_account(&w.vault).unwrap().data, vault_before.data);
    assert_eq!(
        w.svm.get_account(&w.vault_usdc).unwrap().data,
        funds_before.data
    );
}

/// Pause stops spending, while the card can rotate and recover funds above rent.
#[test]
fn paused_vault_still_allows_sponsored_owner_recovery_without_releasing_rent() {
    let mut w = setup();
    let mut config_account = w.svm.get_account(&w.config).unwrap();
    let mut cfg = Config::try_deserialize(&mut config_account.data.as_slice()).unwrap();
    cfg.paused = true;
    config_account.data.clear();
    cfg.try_serialize(&mut config_account.data).unwrap();
    w.svm.set_account(w.config, config_account).unwrap();
    let err = send_spin(&mut w, 1, 1).expect_err("pause blocks spins");
    assert!(err.contains("Paused"), "{err}");

    let replacement = Pubkey::new_unique();
    let rotate = Instruction {
        program_id: PROGRAM_ID,
        accounts: accounts::OwnerAuthority {
            vault: w.vault,
            owner: w.cold.pubkey(),
        }
        .to_account_metas(None),
        data: instruction::UpdateVault {
            session_key: Some(replacement),
            per_spin_cap: Some(D / 2),
            daily_cap: None,
        }
        .data(),
    };
    send_owner(&mut w, rotate).expect("owner can rotate while paused");
    let account = w.svm.get_account(&w.vault).unwrap();
    let vault = Vault::try_deserialize(&mut account.data.as_slice()).unwrap();
    assert_eq!(vault.session_key, replacement);
    assert_eq!(vault.per_spin_cap, D / 2);

    let recipient = w.gacha_usdc;
    send_withdraw(&mut w, recipient, 100 * D).expect("owner recovers all USDC while paused");
    assert_eq!(
        w.svm.get_balance(&w.cold.pubkey()).unwrap_or(0),
        0,
        "withdraw paid no SOL from owner"
    );

    let mut vault_account = w.svm.get_account(&w.vault).unwrap();
    let rent = vault_account.lamports;
    vault_account.lamports += 1234;
    w.svm.set_account(w.vault, vault_account).unwrap();
    let withdraw_sol = Instruction {
        program_id: PROGRAM_ID,
        accounts: accounts::WithdrawSol {
            vault: w.vault,
            owner: w.cold.pubkey(),
            recipient: w.cold.pubkey(),
        }
        .to_account_metas(None),
        data: instruction::WithdrawSol { lamports: 1234 }.data(),
    };
    send_owner(&mut w, withdraw_sol).expect("owner recovers excess SOL while paused");
    assert_eq!(w.svm.get_balance(&w.vault).unwrap(), rent);
    assert_eq!(w.svm.get_balance(&w.cold.pubkey()).unwrap(), 1234);

    let vault_before = w.svm.get_account(&w.vault).unwrap();
    let withdraw_rent = Instruction {
        program_id: PROGRAM_ID,
        accounts: accounts::WithdrawSol {
            vault: w.vault,
            owner: w.cold.pubkey(),
            recipient: w.cold.pubkey(),
        }
        .to_account_metas(None),
        data: instruction::WithdrawSol { lamports: 1 }.data(),
    };
    let err = send_owner(&mut w, withdraw_rent).expect_err("even one rent lamport stays locked");
    assert!(err.contains("InsufficientSol"), "{err}");
    assert_eq!(w.svm.get_account(&w.vault).unwrap(), vault_before);
    let token = w.svm.get_account(&w.vault_usdc).unwrap();
    assert_eq!(
        u64::from_le_bytes(token.data[64..72].try_into().unwrap()),
        0
    );
    assert_eq!(
        token.lamports,
        w.svm.minimum_balance_for_rent_exemption(165)
    );
}

/// Submit the actual historical wire instructions with the owner's valid
/// signature and an empty ATA: removing client methods alone is insufficient.
#[test]
fn removed_close_instructions_cannot_reclaim_sponsored_rent() {
    let mut w = setup();
    let destination = w.gacha_usdc;
    send_withdraw(&mut w, destination, 100 * D).expect("empty the sponsored ATA");
    let vault_before = w.svm.get_account(&w.vault).unwrap();
    let ata_before = w.svm.get_account(&w.vault_usdc).unwrap();
    let owner_before = w.svm.get_balance(&w.cold.pubkey()).unwrap_or(0);
    let instructions = [
        Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new_readonly(w.vault, false),
                AccountMeta::new(w.cold.pubkey(), true),
                AccountMeta::new(w.vault_usdc, false),
                AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
            ],
            data: vec![132, 172, 24, 60, 100, 156, 135, 97], // close_token_account
        },
        Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new(w.vault, false),
                AccountMeta::new(w.cold.pubkey(), true),
            ],
            data: vec![141, 103, 17, 126, 72, 75, 29, 29], // close_vault
        },
    ];
    for paused in [false, true] {
        let mut config = w.svm.get_account(&w.config).unwrap();
        config.data[140] = u8::from(paused);
        w.svm.set_account(w.config, config).unwrap();
        for instruction in &instructions {
            let err = send_owner(&mut w, instruction.clone())
                .expect_err("removed instruction must fail at dispatch");
            assert!(err.contains("InstructionFallbackNotFound"), "{err}");
            assert!(err.contains("101"), "{err}");
            assert_eq!(w.svm.get_account(&w.vault).unwrap(), vault_before);
            assert_eq!(w.svm.get_account(&w.vault_usdc).unwrap(), ata_before);
            assert_eq!(
                w.svm.get_balance(&w.cold.pubkey()).unwrap_or(0),
                owner_before
            );
        }
    }
}

/// The owner key cannot bypass the vault program with a direct SPL close.
#[test]
fn owner_cannot_close_the_vault_ata_through_token_program() {
    let mut w = setup();
    let destination = w.gacha_usdc;
    send_withdraw(&mut w, destination, 100 * D).expect("empty the sponsored ATA");
    let before = w.svm.get_account(&w.vault_usdc).unwrap();
    let ix = Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(w.vault_usdc, false),
            AccountMeta::new(w.cold.pubkey(), false),
            AccountMeta::new_readonly(w.cold.pubkey(), true),
        ],
        data: vec![9], // SPL CloseAccount, signed by owner instead of vault PDA
    };
    let err = send_owner(&mut w, ix).expect_err("only vault PDA can authorize closing its ATA");
    assert!(err.contains("owner does not match"), "{err}");
    assert_eq!(w.svm.get_account(&w.vault_usdc).unwrap(), before);
    assert_eq!(w.svm.get_balance(&w.cold.pubkey()).unwrap_or(0), 0);
}

/// Independently assemble the exact state bytes deployed before closure was
/// removed. Executing against these accounts must need no reinitialization or
/// migration, and must retain the existing spending counter and reserves.
#[test]
fn existing_day1_account_bytes_remain_usable_without_migration() {
    let mut w = setup();
    let (_, config_bump) = Pubkey::find_program_address(&[b"config"], &PROGRAM_ID);
    let (_, vault_bump) =
        Pubkey::find_program_address(&[b"vault", w.cold.pubkey().as_ref()], &PROGRAM_ID);
    // Config: discriminator, four keys, fee corridor, paused, bump, reserve.
    let mut config_bytes = vec![155, 12, 170, 224, 30, 250, 204, 130];
    for key in [w.payer.pubkey(), w.mint, w.gacha_usdc, w.fee_usdc] {
        config_bytes.extend_from_slice(key.as_ref());
    }
    config_bytes.extend_from_slice(&0u16.to_le_bytes());
    config_bytes.extend_from_slice(&1_000u16.to_le_bytes());
    config_bytes.extend_from_slice(&[0, config_bump]);
    config_bytes.extend_from_slice(&[0xC3; 32]);
    assert_eq!(config_bytes.len(), 174);
    let mut config = w.svm.get_account(&w.config).unwrap();
    config.data = config_bytes.clone();
    w.svm.set_account(w.config, config).unwrap();

    // Vault: discriminator, owner, session, caps, spent, day, bump, reserve.
    let mut vault_bytes = vec![211, 8, 232, 43, 2, 152, 117, 119];
    vault_bytes.extend_from_slice(w.cold.pubkey().as_ref());
    vault_bytes.extend_from_slice(w.hot.pubkey().as_ref());
    for value in [D, D, D / 4] {
        vault_bytes.extend_from_slice(&value.to_le_bytes());
    }
    vault_bytes.extend_from_slice(&100i64.to_le_bytes());
    vault_bytes.push(vault_bump);
    vault_bytes.extend_from_slice(&[0xA7; 32]);
    assert_eq!(vault_bytes.len(), 137);
    let mut vault = w.svm.get_account(&w.vault).unwrap();
    vault.data = vault_bytes.clone();
    w.svm.set_account(w.vault, vault).unwrap();

    send_spin(&mut w, D / 4, 90).expect("existing accounts allow a purchase");
    vault_bytes[88..96].copy_from_slice(&(D / 2).to_le_bytes());
    assert_eq!(w.svm.get_account(&w.vault).unwrap().data, vault_bytes);
    assert_eq!(w.svm.get_account(&w.config).unwrap().data, config_bytes);
    // The old spending counter cannot be reset by the upgrade.
    let err = send_spin(&mut w, D / 2 + 1, 91).expect_err("preserved daily cap is enforced");
    assert!(err.contains("ExceedsDailyCap"), "{err}");
    let destination = w.gacha_usdc;
    send_withdraw(&mut w, destination, 100 * D - D / 4)
        .expect("owner can recover the existing token balance");
    assert_eq!(w.svm.get_account(&w.vault).unwrap().data, vault_bytes);
    assert_eq!(w.svm.get_account(&w.config).unwrap().data, config_bytes);
    assert_eq!(
        w.svm.get_balance(&w.vault).unwrap(),
        w.svm.minimum_balance_for_rent_exemption(137),
    );
    let token = w.svm.get_account(&w.vault_usdc).unwrap();
    assert_eq!(
        u64::from_le_bytes(token.data[64..72].try_into().unwrap()),
        0
    );
    assert_eq!(
        token.lamports,
        w.svm.minimum_balance_for_rent_exemption(165)
    );
}

/// Build the deployed three-argument wire format independently of the current
/// generated instruction type, and keep every reserved byte untouched.
#[test]
fn legacy_owner_updates_preserve_reserve_and_emit_validated_state() {
    let mut w = setup();
    let mut account = w.svm.get_account(&w.vault).unwrap();
    account.data[105..137].fill(0xA5);
    w.svm.set_account(w.vault, account).unwrap();
    let metas = accounts::OwnerAuthority {
        vault: w.vault,
        owner: w.cold.pubkey(),
    }.to_account_metas(None);
    let instruction_for = |session_key: Option<Pubkey>, per_spin_cap: Option<u64>, daily_cap: Option<u64>| {
        let mut data = instruction::UpdateVault::DISCRIMINATOR.to_vec();
        data.push(u8::from(session_key.is_some()));
        if let Some(key) = session_key { data.extend_from_slice(key.as_ref()); }
        for cap in [per_spin_cap, daily_cap] {
            data.push(u8::from(cap.is_some()));
            if let Some(value) = cap { data.extend_from_slice(&value.to_le_bytes()); }
        }
        Instruction { program_id: PROGRAM_ID, accounts: metas.clone(), data }
    };
    let replacement = Pubkey::new_unique();
    let logs = send_owner(&mut w, instruction_for(Some(replacement), Some(D / 2), Some(D * 2)))
        .expect("legacy key-and-cap update succeeds");
    let event: VaultUpdated = common::decode_event(&logs).expect("final state event emitted");
    assert_eq!(event.vault, w.vault);
    assert_eq!(event.session_key, replacement);
    assert_eq!(event.per_spin_cap, D / 2);
    assert_eq!(event.daily_cap, D * 2);
    let rotation: SessionKeyRotated = common::decode_event(&logs).expect("legacy rotation event retained");
    assert_eq!(rotation.session_key, replacement);
    assert_eq!(&w.svm.get_account(&w.vault).unwrap().data[105..137], &[0xA5; 32]);

    let logs = send_owner(&mut w, instruction_for(None, Some(D / 3), None))
        .expect("legacy cap-only update succeeds");
    let event: VaultUpdated = common::decode_event(&logs).expect("cap-only update emits final state");
    assert_eq!(event.session_key, replacement);
    assert_eq!(event.per_spin_cap, D / 3);
    assert_eq!(event.daily_cap, D * 2);
    assert!(common::decode_event::<SessionKeyRotated>(&logs).is_none());
    let before_invalid = w.svm.get_account(&w.vault).unwrap().data;
    assert_eq!(&before_invalid[105..137], &[0xA5; 32]);

    let error = send_owner(&mut w, instruction_for(Some(Pubkey::new_unique()), Some(0), None))
        .expect_err("invalid caps reject the entire update");
    assert!(error.contains("InvalidCaps"), "{error}");
    assert!(!error.contains("Program data:"), "invalid update emitted an event: {error}");
    assert_eq!(w.svm.get_account(&w.vault).unwrap().data, before_invalid);

    let logs = send_owner(&mut w, instruction_for(None, None, None))
        .expect("legacy no-op update succeeds");
    assert!(common::decode_event::<VaultUpdated>(&logs).is_some());
    assert!(common::decode_event::<SessionKeyRotated>(&logs).is_none());
    assert_eq!(w.svm.get_account(&w.vault).unwrap().data, before_invalid);
}
