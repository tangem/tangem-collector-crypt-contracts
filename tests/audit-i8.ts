import * as anchor from "@coral-xyz/anchor";
import BN from "bn.js";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAccount,
  createAssociatedTokenAccount,
  createCloseAccountInstruction,
  createMint,
  getAccount,
  mintTo,
} from "@solana/spl-token";
import { assert } from "chai";
import { createHash } from "crypto";
import { readFileSync } from "fs";

describe("Cyfrin I-8: owner-only nested ATA recovery", () => {
  const provider = anchor.AnchorProvider.env();
  const program = new anchor.Program(
    JSON.parse(readFileSync("target/idl/tangem_gacha_vault.json", "utf8")),
    provider,
  );
  const connection = provider.connection;
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(
      new URL(connection.rpcEndpoint).hostname,
    )
  ) {
    throw new Error(
      "I-8 integration tests require an isolated localhost validator",
    );
  }
  const payer = (provider.wallet as anchor.Wallet).payer;
  const options = { commitment: "confirmed" as const };
  let mint: PublicKey;
  let otherMint: PublicKey;

  type Fixture = {
    owner: Keypair;
    vault: PublicKey;
    vaultToken: PublicKey;
    nestedToken: PublicKey;
  };

  before(async () => {
    // Config is deliberately not initialized or read. Recovery is available
    // independently of the global mint, purchase pause and treasury settings.
    mint = await createMint(
      connection,
      payer,
      payer.publicKey,
      null,
      6,
      undefined,
      options,
    );
    otherMint = await createMint(
      connection,
      payer,
      payer.publicKey,
      null,
      6,
      undefined,
      options,
    );
  });

  async function fixture(): Promise<Fixture> {
    const owner = Keypair.generate();
    const [vault] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), owner.publicKey.toBuffer()],
      program.programId,
    );
    await program.methods
      .initVault(
        Keypair.generate().publicKey,
        new BN(1_000_000),
        new BN(2_000_000),
      )
      .accountsStrict({
        vault,
        owner: owner.publicKey,
        payer: payer.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([owner])
      .rpc(options);
    const vaultToken = await createAssociatedTokenAccount(
      connection,
      payer,
      mint,
      vault,
      options,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
      true,
    );
    const nestedToken = await createAssociatedTokenAccount(
      connection,
      payer,
      mint,
      vaultToken,
      options,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
      true,
    );
    await mintTo(
      connection,
      payer,
      mint,
      nestedToken,
      payer,
      10_000_000,
      [],
      options,
    );
    await mintTo(
      connection,
      payer,
      mint,
      vaultToken,
      payer,
      1_000_000,
      [],
      options,
    );
    return { owner, vault, vaultToken, nestedToken };
  }

  function accounts(f: Fixture) {
    return {
      vault: f.vault,
      owner: f.owner.publicKey,
      mint,
      vaultToken: f.vaultToken,
      nestedToken: f.nestedToken,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
    };
  }

  async function instruction(
    f: Fixture,
    overrides: Record<string, PublicKey> = {},
  ) {
    return program.methods
      .recoverNested()
      .accountsStrict({ ...accounts(f), ...overrides })
      .instruction();
  }

  async function snapshot(f: Fixture) {
    const [vault, outer, nested] = await connection.getMultipleAccountsInfo(
      [f.vault, f.vaultToken, f.nestedToken],
      "confirmed",
    );
    return [vault, outer, nested].map(
      (account) =>
        account && {
          data: account.data.toString("base64"),
          lamports: account.lamports,
          owner: account.owner.toBase58(),
        },
    );
  }

  async function rejectsUnchanged(
    f: Fixture,
    ix: TransactionInstruction,
    signers = [f.owner],
  ) {
    const before = await snapshot(f);
    let rejected = false;
    try {
      await provider.sendAndConfirm(new Transaction().add(ix), signers, {
        commitment: "confirmed",
        preflightCommitment: "confirmed",
      });
    } catch (error) {
      // Require a program/runtime rejection, not a client-side argument error.
      const message = String(error);
      assert.match(
        message,
        /simulation failed|AnchorError|custom program error|signature verification/i,
        message,
      );
      rejected = true;
    }
    assert.isTrue(rejected, "malformed recovery unexpectedly succeeded");
    assert.deepEqual(
      await snapshot(f),
      before,
      "rejected recovery changed vault or token accounts",
    );
  }

  it("recovers the entire nested balance and rent without closing the vault or its canonical ATA", async () => {
    const f = await fixture();
    const before = await snapshot(f);
    const nestedRent = before[2]!.lamports;
    await provider.sendAndConfirm(
      new Transaction().add(await instruction(f)),
      [f.owner],
      {
        commitment: "confirmed",
        preflightCommitment: "confirmed",
      },
    );
    assert.isNull(await connection.getAccountInfo(f.nestedToken, "confirmed"));
    assert.equal(
      (await getAccount(connection, f.vaultToken, "confirmed")).amount,
      11_000_000n,
    );
    const after = await snapshot(f);
    assert.equal(
      after[0]!.data,
      before[0]!.data,
      "vault state must be unchanged",
    );
    assert.equal(after[0]!.lamports, before[0]!.lamports + nestedRent);
    assert.equal(
      after[1]!.lamports,
      before[1]!.lamports,
      "canonical ATA rent must remain locked",
    );
    assert.equal(
      (
        await getAccount(connection, f.vaultToken, "confirmed")
      ).owner.toBase58(),
      f.vault.toBase58(),
    );
  });

  it("rejects an unsigned owner and a signed different owner", async () => {
    const f = await fixture();
    const unsigned = await instruction(f);
    unsigned.keys.find((key) =>
      key.pubkey.equals(f.owner.publicKey),
    )!.isSigner = false;
    await rejectsUnchanged(f, unsigned, []);
    const attacker = Keypair.generate();
    await rejectsUnchanged(
      f,
      await instruction(f, { owner: attacker.publicKey }),
      [attacker],
    );
  });

  it("rejects a different outer account or destination, even when owned by the vault", async () => {
    const f = await fixture();
    const arbitraryVaultAccount = await createAccount(
      connection,
      payer,
      mint,
      f.vault,
      Keypair.generate(),
      options,
    );
    // There is no independent destination argument: replacing vaultToken
    // would replace both the outer account and destination, and must fail.
    await rejectsUnchanged(
      f,
      await instruction(f, { vaultToken: arbitraryVaultAccount }),
    );
    const ownerAccount = await createAssociatedTokenAccount(
      connection,
      payer,
      mint,
      f.owner.publicKey,
      options,
    );
    await rejectsUnchanged(
      f,
      await instruction(f, { vaultToken: ownerAccount }),
    );
  });

  it("rejects a noncanonical nested account and the canonical ATA as the nested source", async () => {
    const f = await fixture();
    const arbitraryNested = await createAccount(
      connection,
      payer,
      mint,
      f.vaultToken,
      Keypair.generate(),
      options,
    );
    await mintTo(
      connection,
      payer,
      mint,
      arbitraryNested,
      payer,
      7_000_000,
      [],
      options,
    );
    await rejectsUnchanged(
      f,
      await instruction(f, { nestedToken: arbitraryNested }),
    );
    assert.equal(
      (await getAccount(connection, arbitraryNested, "confirmed")).amount,
      7_000_000n,
    );
    await rejectsUnchanged(
      f,
      await instruction(f, { nestedToken: f.vaultToken }),
    );
  });

  it("rejects a different mint, Token-2022, and an arbitrary CPI program", async () => {
    const f = await fixture();
    await rejectsUnchanged(f, await instruction(f, { mint: otherMint }));
    await rejectsUnchanged(
      f,
      await instruction(f, { tokenProgram: TOKEN_2022_PROGRAM_ID }),
    );
    await rejectsUnchanged(
      f,
      await instruction(f, { associatedTokenProgram: SystemProgram.programId }),
    );
  });

  it("does not restore historical closure instructions or permit direct canonical ATA closure", async () => {
    const f = await fixture();
    // Move tokens out with the supported owner path, then attempt to reclaim
    // the canonical ATA's rent. This remains forbidden even when empty.
    const ownerAccount = await createAssociatedTokenAccount(
      connection,
      payer,
      mint,
      f.owner.publicKey,
      options,
    );
    await program.methods
      .withdrawToken(new BN(1_000_000))
      .accountsStrict({
        vault: f.vault,
        owner: f.owner.publicKey,
        source: f.vaultToken,
        mint,
        destination: ownerAccount,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([f.owner])
      .rpc(options);
    await rejectsUnchanged(
      f,
      createCloseAccountInstruction(
        f.vaultToken,
        f.owner.publicKey,
        f.owner.publicKey,
      ),
    );
    for (const name of ["close_vault", "close_token_account"]) {
      const discriminator = createHash("sha256")
        .update(`global:${name}`)
        .digest()
        .subarray(0, 8);
      const ix = new TransactionInstruction({
        programId: program.programId,
        keys: [
          { pubkey: f.vault, isSigner: false, isWritable: true },
          { pubkey: f.owner.publicKey, isSigner: true, isWritable: true },
          { pubkey: f.vaultToken, isSigner: false, isWritable: true },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: discriminator,
      });
      await rejectsUnchanged(f, ix);
    }
  });
});
