import * as anchor from "@coral-xyz/anchor";
import BN from "bn.js";
import { assert } from "chai";
import type { AccountMeta } from "@solana/web3.js";
import { readFileSync } from "fs";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  ExtensionType,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccount,
  createInitializeMint2Instruction,
  createInitializeTransferHookInstruction,
  createMint,
  createTransferCheckedInstruction,
  createTransferCheckedWithTransferHookInstruction,
  createUpdateTransferHookInstruction,
  getAccount,
  getMintLen,
  mintTo,
} from "@solana/spl-token";

// This source-built fixture must be loaded by the local validator. Never deploy
// it to devnet/mainnet; scripts/test_audit_l1.sh provides an isolated runner.
const HOOK = new PublicKey("3mg7sM6RFEBHiiFotFNfvteH1WdFcc9cujKuPaqZdfDz");
const AMOUNT = 100_000n;

describe("audit L-1: Token-2022 transfer-hook withdrawals", () => {
  const provider = anchor.AnchorProvider.env();
  const connection = provider.connection;
  const payer = (provider.wallet as anchor.Wallet).payer;
  const program = new anchor.Program(
    JSON.parse(readFileSync("idl/tangem_gacha_vault.json", "utf8")), provider
  );
  const owner = Keypair.generate();
  const stranger = Keypair.generate();
  const [vault] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), owner.publicKey.toBuffer()], program.programId
  );
  const options = { commitment: "confirmed" as const, preflightCommitment: "confirmed" as const };

  before(async () => {
    const rpc = new URL(connection.rpcEndpoint);
    assert.include(["127.0.0.1", "localhost", "[::1]"], rpc.hostname,
      "L-1 tests are local-only");
    assert.isTrue((await connection.getAccountInfo(HOOK))?.executable,
      "Build/load tests/fixtures/audit-transfer-hook; see scripts/test_audit_l1.sh");
    await program.methods.initVault(Keypair.generate().publicKey, new BN(10), new BN(100))
      .accountsStrict({ vault, owner: owner.publicKey, payer: payer.publicKey, systemProgram: SystemProgram.programId })
      .signers([owner]).rpc(options);
  });

  async function send(...instructions: TransactionInstruction[]) {
    return sendAndConfirmTransaction(connection, new Transaction().add(...instructions), [payer], options);
  }

  async function asset(tokenProgram: PublicKey, activeHook?: boolean) {
    let mint: PublicKey;
    if (activeHook === undefined) {
      mint = await createMint(connection, payer, payer.publicKey, null, 6, undefined, options, tokenProgram);
    } else {
      const mintKey = Keypair.generate();
      mint = mintKey.publicKey;
      const space = getMintLen([ExtensionType.TransferHook]);
      await sendAndConfirmTransaction(connection, new Transaction().add(
        SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: mint,
          lamports: await connection.getMinimumBalanceForRentExemption(space), space, programId: tokenProgram }),
        createInitializeTransferHookInstruction(mint, payer.publicKey,
          activeHook ? HOOK : PublicKey.default, tokenProgram),
        createInitializeMint2Instruction(mint, 6, payer.publicKey, null, tokenProgram)
      ), [payer, mintKey], options);
      const [validation] = PublicKey.findProgramAddressSync(
        [Buffer.from("extra-account-metas"), mint.toBuffer()], HOOK
      );
      await send(new TransactionInstruction({ programId: HOOK, data: Buffer.from([255]), keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: validation, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ] }));
    }
    const ata = (address: PublicKey) => createAssociatedTokenAccount(connection, payer, mint,
      address, options, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID, true);
    const sender = await ata(payer.publicKey);
    const source = await ata(vault);
    const destination = await ata(owner.publicKey);
    await mintTo(connection, payer, mint, sender, payer, AMOUNT, [], options, tokenProgram);
    // A real inbound transfer, not minting directly into the vault, proves that
    // the active hook accepts deposits while the old withdrawal cannot forward it.
    const deposit = activeHook
      ? await createTransferCheckedWithTransferHookInstruction(connection, sender, mint, source,
        payer.publicKey, AMOUNT, 6, [], "confirmed", tokenProgram)
      : createTransferCheckedInstruction(sender, mint, source, payer.publicKey, AMOUNT, 6, [], tokenProgram);
    await send(deposit);
    return { mint, source, destination, tokenProgram };
  }

  type Asset = Awaited<ReturnType<typeof asset>>;
  async function extras(a: Asset, amount = AMOUNT): Promise<AccountMeta[]> {
    const transfer = await createTransferCheckedWithTransferHookInstruction(connection,
      a.source, a.mint, a.destination, vault, amount, 6, [], "confirmed", a.tokenProgram);
    return transfer.keys.slice(4);
  }
  async function withdraw(a: Asset, additional: AccountMeta[] = [], signer = owner, amount = AMOUNT) {
    return program.methods.withdrawToken(new BN(amount.toString())).accountsStrict({
      vault, owner: signer.publicKey, source: a.source, mint: a.mint,
      destination: a.destination, tokenProgram: a.tokenProgram,
    }).remainingAccounts(additional).signers([signer]).rpc(options);
  }
  async function balances(a: Asset) {
    return Promise.all([a.source, a.destination].map(async (address) =>
      (await getAccount(connection, address, "confirmed", a.tokenProgram)).amount));
  }
  async function failsWithoutMoving(a: Asset, operation: () => Promise<unknown>, expected?: RegExp) {
    const before = await balances(a);
    let failure: unknown;
    try { await operation(); } catch (error) { failure = error; }
    assert.isDefined(failure, "expected withdrawal failure");
    if (expected) assert.match(String(failure), expected);
    assert.deepEqual(await balances(a), before, "failed withdrawal changed token balances");
  }

  it("preserves ordinary legacy SPL withdrawals without extra accounts", async () => {
    const a = await asset(TOKEN_PROGRAM_ID);
    await withdraw(a);
    assert.deepEqual(await balances(a), [0n, AMOUNT]);
  });

  it("preserves ordinary Token-2022 withdrawals without extra accounts", async () => {
    const a = await asset(TOKEN_2022_PROGRAM_ID);
    await withdraw(a);
    assert.deepEqual(await balances(a), [0n, AMOUNT]);
  });

  it("withdraws an active-hook deposit using the resolved extra account", async () => {
    const a = await asset(TOKEN_2022_PROGRAM_ID, true);
    await withdraw(a, await extras(a));
    assert.deepEqual(await balances(a), [0n, AMOUNT]);
  });

  it("rejects omitted hook accounts atomically, then recovers with correct accounts", async () => {
    const a = await asset(TOKEN_2022_PROGRAM_ID, true);
    await failsWithoutMoving(a, () => withdraw(a));
    await withdraw(a, await extras(a));
    assert.deepEqual(await balances(a), [0n, AMOUNT]);
  });

  it("rejects a missing required extra even when hook and validation are provided", async () => {
    const a = await asset(TOKEN_2022_PROGRAM_ID, true);
    const withoutRequiredExtra = (await extras(a)).filter(meta => !meta.pubkey.equals(SystemProgram.programId));
    await failsWithoutMoving(a, () => withdraw(a, withoutRequiredExtra));
    await withdraw(a, await extras(a));
    assert.deepEqual(await balances(a), [0n, AMOUNT]);
  });

  it("supports a hook activated after the deposit and an earlier plain withdrawal", async () => {
    const a = await asset(TOKEN_2022_PROGRAM_ID, false);
    await withdraw(a, [], owner, 1n);
    await send(createUpdateTransferHookInstruction(a.mint, payer.publicKey, HOOK, [], TOKEN_2022_PROGRAM_ID));
    const remaining = AMOUNT - 1n;
    await failsWithoutMoving(a, () => withdraw(a, [], owner, remaining));
    await withdraw(a, await extras(a, remaining), owner, remaining);
    assert.deepEqual(await balances(a), [0n, AMOUNT]);
  });

  it("does not let a non-owner use a valid hook account set", async () => {
    const a = await asset(TOKEN_2022_PROGRAM_ID, true);
    const additional = await extras(a);
    await failsWithoutMoving(a, () => withdraw(a, additional, stranger), /ConstraintSeeds|ConstraintHasOne|Unauthorized/);
    await withdraw(a, additional);
    assert.deepEqual(await balances(a), [0n, AMOUNT]);
  });
});
