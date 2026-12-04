//! Local-only L-1 fixture. The hook requires one additional account and rejects
//! propagated owner/PDA signer privileges. It is not deployed outside localhost.
#![allow(unexpected_cfgs)]

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    entrypoint,
    entrypoint::ProgramResult,
    program::invoke_signed,
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction, system_program,
    sysvar::Sysvar,
};
use spl_tlv_account_resolution::{account::ExtraAccountMeta, state::ExtraAccountMetaList};
use spl_transfer_hook_interface::instruction::{ExecuteInstruction, TransferHookInstruction};

entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    input: &[u8],
) -> ProgramResult {
    // Fixture-only setup: the test payer creates the canonical validation PDA.
    if input == [255] {
        let mut accounts = accounts.iter();
        let payer = next_account_info(&mut accounts)?;
        let validation = next_account_info(&mut accounts)?;
        let mint = next_account_info(&mut accounts)?;
        let system = next_account_info(&mut accounts)?;
        if !payer.is_signer || *system.key != system_program::ID {
            return Err(ProgramError::MissingRequiredSignature);
        }
        let (expected, bump) = Pubkey::find_program_address(
            &[b"extra-account-metas", mint.key.as_ref()],
            program_id,
        );
        if expected != *validation.key {
            return Err(ProgramError::InvalidSeeds);
        }
        let metas = [ExtraAccountMeta::new_with_pubkey(&system_program::ID, false, false)?];
        let size = ExtraAccountMetaList::size_of(metas.len())?;
        invoke_signed(
            &system_instruction::create_account(
                payer.key,
                validation.key,
                Rent::get()?.minimum_balance(size),
                size as u64,
                program_id,
            ),
            &[payer.clone(), validation.clone(), system.clone()],
            &[&[b"extra-account-metas", mint.key.as_ref(), &[bump]]],
        )?;
        return ExtraAccountMetaList::init::<ExecuteInstruction>(
            &mut validation.try_borrow_mut_data()?,
            &metas,
        );
    }

    match TransferHookInstruction::unpack(input)? {
        TransferHookInstruction::Execute { amount } => {
            // Four standard accounts, validation PDA, then the required extra.
            if accounts.len() != 6 || amount == 0 || *accounts[5].key != system_program::ID {
                return Err(ProgramError::NotEnoughAccountKeys);
            }
            let expected = Pubkey::find_program_address(
                &[b"extra-account-metas", accounts[1].key.as_ref()],
                program_id,
            ).0;
            if *accounts[4].key != expected || accounts[4].owner != program_id {
                return Err(ProgramError::InvalidAccountData);
            }
            // Token-2022 de-escalates the source, mint, destination and authority.
            if accounts[..4].iter().any(|a| a.is_signer || a.is_writable) {
                return Err(ProgramError::InvalidAccountData);
            }
            Ok(())
        }
        _ => Err(ProgramError::InvalidInstructionData),
    }
}
