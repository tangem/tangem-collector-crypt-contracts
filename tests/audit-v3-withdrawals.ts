import * as anchor from "@coral-xyz/anchor";
import BN from "bn.js";
import { assert } from "chai";
import { readFileSync } from "fs";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import type { TransactionInstruction } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccount,
  createMint,
  getAccount,
  mintTo,
} from "@solana/spl-token";

describe("audit v3: withdrawal rejection and rollback", () => {
  const provider = anchor.AnchorProvider.env();
  const connection = provider.connection;
  assert.include(["127.0.0.1", "localhost", "[::1]"],
    new URL(connection.rpcEndpoint).hostname, "Withdrawal regressions are local-only");
  const payer = (provider.wallet as anchor.Wallet).payer;
  const program = new anchor.Program(
    JSON.parse(readFileSync("idl/tangem_gacha_vault.json", "utf8")), provider,
  );
  const owner = Keypair.generate();
  const session = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const [vault] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), owner.publicKey.toBuffer()], program.programId,
  );
  const options = { commitment: "confirmed" as const, preflightCommitment: "confirmed" as const };
  const depositedTokens = 1_000_000n;
  const depositedSol = 100_000;
  let mint: PublicKey;
  let source: PublicKey;
  let destination: PublicKey;
  let wrongMintDestination: PublicKey;

  before(async () => {
    // Independent owner/vault/mints; no Config or main-suite account is changed.
    await program.methods.initVault(session.publicKey, new BN(10), new BN(100))
      .accountsStrict({ vault, owner: owner.publicKey, payer: payer.publicKey,
        systemProgram: SystemProgram.programId })
      .signers([owner]).rpc(options);
    mint = await createMint(connection, payer, payer.publicKey, null, 6, undefined, options);
    const otherMint = await createMint(connection, payer, payer.publicKey, null, 6, undefined, options);
    source = await createAssociatedTokenAccount(connection, payer, mint, vault,
      options, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, true);
    destination = await createAssociatedTokenAccount(connection, payer, mint, owner.publicKey, options);
    wrongMintDestination = await createAssociatedTokenAccount(connection, payer, otherMint, owner.publicKey, options);
    await mintTo(connection, payer, mint, source, payer, depositedTokens, [], options);
    await provider.sendAndConfirm(new Transaction().add(
      SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: vault, lamports: depositedSol }),
      SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: recipient,
        lamports: await connection.getMinimumBalanceForRentExemption(0) }),
    ), [], options);
  });

  const tokenInstruction = (amount: bigint, target = destination, authority = owner.publicKey) =>
    program.methods.withdrawToken(new BN(amount.toString())).accountsStrict({
      vault, owner: authority, source, mint, destination: target, tokenProgram: TOKEN_PROGRAM_ID,
    }).instruction();
  const solInstruction = (authority = owner.publicKey) =>
    program.methods.withdrawSol(new BN(10_000)).accountsStrict({
      vault, owner: authority, recipient,
    }).instruction();

  async function snapshot() {
    return (await connection.getMultipleAccountsInfo(
      [vault, source, destination, wrongMintDestination, recipient], "confirmed",
    )).map(account => account && ({
      data: account.data.toString("base64"), lamports: account.lamports,
      owner: account.owner.toBase58(), executable: account.executable,
    }));
  }

  async function rejectsUnchanged(
    ix: TransactionInstruction, code: number, expectedLog: string, signers = [owner],
  ) {
    const before = await snapshot();
    const lifetime = await connection.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: lifetime.blockhash }).add(ix);
    tx.sign(payer, ...signers);
    // Only the isolated validator is allowed. Record the failed execution itself,
    // so a client-side signature/serialization failure cannot satisfy this test.
    const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true });
    const confirmation = await connection.confirmTransaction({ signature, ...lifetime }, "confirmed");
    const expectedError = { InstructionError: [0, { Custom: code }] };
    assert.deepEqual(confirmation.value.err, expectedError, "Unexpected runtime error");
    let recorded = await connection.getTransaction(signature,
      { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    for (let attempt = 0; !recorded && attempt < 20; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      recorded = await connection.getTransaction(signature,
        { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    }
    assert.isNotNull(recorded, "Failed transaction must be recorded by the local runtime");
    assert.deepEqual(recorded!.meta!.err, expectedError);
    const logs = recorded!.meta!.logMessages || [];
    assert.include(logs.join("\n"), `Program ${program.programId.toBase58()} invoke [1]`);
    assert.include(logs.join("\n"), expectedLog);
    assert.deepEqual(await snapshot(), before,
      "Rejected withdrawal changed vault data, token accounts or recipient lamports");
  }

  it("rejects zero-token and self-transfer withdrawals without state or balance changes", async () => {
    for (const row of [
      { amount: 0n, target: destination, code: 6001, name: "ZeroAmount" },
      { amount: 1n, target: source, code: 6018, name: "Unauthorized" },
    ]) {
      await rejectsUnchanged(await tokenInstruction(row.amount, row.target), row.code,
        `Error Code: ${row.name}. Error Number: ${row.code}.`);
    }
  });

  it("rejects a token destination with a different mint before transferring", async () => {
    await rejectsUnchanged(await tokenInstruction(1n, wrongMintDestination), 2014,
      "Error Code: ConstraintTokenMint. Error Number: 2014.");
  });

  it("rolls back a token withdrawal that exceeds the actual source balance", async () => {
    await rejectsUnchanged(await tokenInstruction(depositedTokens + 1n), 1,
      `Program ${TOKEN_PROGRAM_ID.toBase58()} failed: custom program error: 0x1`);
    assert.equal((await getAccount(connection, source)).amount, depositedTokens);
    assert.equal((await getAccount(connection, destination)).amount, 0n);
  });

  it("requires the real owner's signature for both token and SOL withdrawals", async () => {
    for (const instruction of [
      (authority: PublicKey) => tokenInstruction(1n, destination, authority),
      solInstruction,
    ]) {
      await rejectsUnchanged(await instruction(session.publicKey), 2006,
        "Error Code: ConstraintSeeds. Error Number: 2006.", [session]);

      const unsigned = await instruction(owner.publicKey);
      const ownerMeta = unsigned.keys.find(account => account.pubkey.equals(owner.publicKey));
      assert.isDefined(ownerMeta);
      ownerMeta!.isSigner = false;
      // The separate sponsor signs only as transaction payer; it cannot promote
      // the owner account to signer through another role in this transaction.
      await rejectsUnchanged(unsigned, 3010,
        "Error Code: AccountNotSigner. Error Number: 3010.", []);
    }

    // Positive controls use the exact same fixtures and the authorized owner.
    const beforeVault = (await connection.getAccountInfo(vault))!;
    const beforeRecipient = await connection.getBalance(recipient, "confirmed");
    await provider.sendAndConfirm(new Transaction().add(
      await tokenInstruction(1n), await solInstruction(),
    ), [owner], options);
    assert.equal((await getAccount(connection, source)).amount, depositedTokens - 1n);
    assert.equal((await getAccount(connection, destination)).amount, 1n);
    const afterVault = (await connection.getAccountInfo(vault))!;
    assert.deepEqual(afterVault.data, beforeVault.data, "Withdrawal changed vault management/spending state");
    assert.equal(afterVault.lamports, beforeVault.lamports - 10_000);
    assert.equal(await connection.getBalance(recipient, "confirmed"), beforeRecipient + 10_000);
  });
});
