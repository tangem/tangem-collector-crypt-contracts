import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  createMint,
  createAssociatedTokenAccount,
  getAssociatedTokenAddressSync,
  mintTo,
  getAccount,
  createCloseAccountInstruction,
  freezeAccount,
  thawAccount,
  decodeTransferCheckedInstruction,
} from "@solana/spl-token";
import { assert } from "chai";
import { readFileSync } from "fs";
import { TangemGachaVault } from "../target/types/tangem_gacha_vault";

const BPF_UPGRADEABLE_LOADER = new PublicKey(
  "BPFLoaderUpgradeab1e11111111111111111111111"
);

describe("tangem-gacha-vault", () => {
  const environment = anchor.AnchorProvider.env();
  // Setup writes, preflight and rollback snapshots must observe the same bank
  // commitment. Anchor's default processed reads can precede confirmed funding.
  const connection = new anchor.web3.Connection(environment.connection.rpcEndpoint, "confirmed");
  const provider = new anchor.AnchorProvider(connection, environment.wallet, {
    ...environment.opts, commitment: "confirmed", preflightCommitment: "confirmed",
  });
  anchor.setProvider(provider);
  const program = anchor.workspace
    .TangemGachaVault as Program<TangemGachaVault>;
  // Build legacy transactions from independently pinned release ABI fixtures,
  // including when a fresh/shallow clone has no historical commit objects.
  const legacyUser = JSON.parse(readFileSync("tests/abi/purchase_pack_release.json", "utf8"));
  const legacyState = JSON.parse(readFileSync("tests/abi/day1_state_and_admin.json", "utf8"));
  const removedInstructions = new Set(["close_vault", "close_token_account"]);
  const removedEvents = new Set(["VaultClosed", "TokenAccountClosed"]);
  const legacyIdl = {
    address: program.programId.toBase58(),
    metadata: {
      name: program.idl.metadata.name,
      version: program.idl.metadata.version,
      spec: program.idl.metadata.spec,
    },
    instructions: [
      ...legacyUser.instructions.filter((ix: any) => !removedInstructions.has(ix.name)),
      ...legacyState.instructions,
    ],
    accounts: legacyState.accounts,
    types: [
      ...legacyUser.types.filter((type: any) => !removedEvents.has(type.name)),
      ...legacyState.types,
    ],
    events: [
      ...legacyUser.events.filter((event: any) => !removedEvents.has(event.name)),
      ...legacyState.events,
    ],
    errors: legacyUser.errors,
  };
  // Fresh local clones may select a new program keypair. Normalize only the
  // program's own identity, preserving all Token/System program addresses.
  for (const ix of legacyIdl.instructions) {
    for (const account of ix.accounts) {
      if (account.address === legacyState.program_id) account.address = legacyIdl.address;
    }
  }
  const legacyProgram = new Program(legacyIdl, provider);
  const admin = (provider.wallet as anchor.Wallet).payer;

  // Actors
  const owner = Keypair.generate(); // simulates the Tangem card key
  const coldOwner2 = Keypair.generate(); // second vault for daily-cap test
  const sessionKey2 = Keypair.generate(); // rotated-in session key of the second vault
  // Field names of an IDL struct type, normalized to snake_case: Anchor's
  // Program converts the loaded IDL (type and field names) to camelCase.
  const snake = (n: string) => n.replace(/[A-Z]/g, (m) => "_" + m.toLowerCase());
  const idlStructFields = (typeName: string): string[] => {
    const t = (program.idl as any).types.find(
      (x: any) => x.name.toLowerCase() === typeName.toLowerCase()
    );
    assert.ok(t, `IDL type ${typeName} not found`);
    return (t.type.fields as any[]).map((f) => snake(f.name));
  };
  const sessionKey = Keypair.generate(); // simulates the phone key
  const gachaWallet = Keypair.generate(); // simulates Collector Crypt treasury
  const feeTreasury = Keypair.generate(); // Tangem fee wallet
  const attacker = Keypair.generate();
  // The genesis admin balance can exceed Number.MAX_SAFE_INTEGER in lamports.
  // Keep failed-transaction fee/rent accounting on a modest separate sponsor.
  const rejectionPayer = Keypair.generate();

  const USDC_DECIMALS = 6;
  const usd = (n: number) => new anchor.BN(n * 10 ** USDC_DECIMALS);

  let usdcMint: PublicKey;
  let gachaUsdc: PublicKey;
  let feeUsdc: PublicKey;
  let attackerUsdc: PublicKey;
  let vaultPda: PublicKey;
  let vault2Pda: PublicKey;
  let configPda: PublicKey;
  let programDataPda: PublicKey;
  let vaultUsdc: PublicKey;
  let vault2Usdc: PublicKey;

  const FEE_BPS = 100; // 1% on top — corridor floor (min_fee_bps)
  const MAX_FEE_BPS_CFG = 500; // corridor ceiling (max_fee_bps), admin-set
  // What a compliant backend sends as fee_amount: floor(amount * rate / 10_000).
  const feeFor = (a: anchor.BN) => a.muln(FEE_BPS).divn(10_000);
  const PER_SPIN_CAP = usd(300); // covers a 250 USDC pack + fee
  const DAILY_CAP = usd(1000);

  // On-chain memo = generatePack's "<slug>-<uuid>" + ":open" (appended by our
  // backend; the API field is the bare join key).
  const memo = (uuid: string) => `tangem-${uuid}:open`;

  // Decode the program's Anchor events from a confirmed transaction's logs —
  // deterministic, unlike addEventListener on a local validator.
  const eventsOf = async (sig: string) => {
    let tx = null;
    for (let i = 0; i < 40 && !tx; i++) {
      tx = await connection.getTransaction(sig, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (!tx) await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(tx, `transaction ${sig} not found`);
    assert.isNull(tx!.meta!.err, "Events from a failed transaction are not accepted updates");
    const parser = new anchor.EventParser(program.programId, program.coder);
    return [...parser.parseLogs(tx!.meta!.logMessages ?? [])];
  };

  before(async () => {
    await Promise.all(
      [attacker, rejectionPayer].map(
        async (kp) => {
          const sig = await connection.requestAirdrop(
            kp.publicKey,
            5 * LAMPORTS_PER_SOL
          );
          const latest = await connection.getLatestBlockhash();
          await connection.confirmTransaction({ signature: sig, ...latest });
        }
      )
    );

    usdcMint = await createMint(
      connection,
      admin,
      admin.publicKey,
      admin.publicKey,
      USDC_DECIMALS
    );
    gachaUsdc = await createAssociatedTokenAccount(
      connection,
      admin,
      usdcMint,
      gachaWallet.publicKey
    );
    feeUsdc = await createAssociatedTokenAccount(
      connection,
      admin,
      usdcMint,
      feeTreasury.publicKey
    );
    attackerUsdc = await createAssociatedTokenAccount(
      connection,
      admin,
      usdcMint,
      attacker.publicKey
    );

    [configPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("config")],
      program.programId
    );
    [programDataPda] = PublicKey.findProgramAddressSync(
      [program.programId.toBuffer()],
      BPF_UPGRADEABLE_LOADER
    );
    [vaultPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), owner.publicKey.toBuffer()],
      program.programId
    );
    [vault2Pda] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), coldOwner2.publicKey.toBuffer()],
      program.programId
    );
    vaultUsdc = getAssociatedTokenAddressSync(usdcMint, vaultPda, true);
    vault2Usdc = getAssociatedTokenAddressSync(usdcMint, vault2Pda, true);
  });

  it("publishes exactly the Day 1 ABI and preserves the five retained user instructions", () => {
    const publishedIdl = JSON.parse(readFileSync("idl/tangem_gacha_vault.json", "utf8"));
    assert.equal(program.programId.toBase58(), publishedIdl.address,
      "Workspace program ID differs from the committed IDL");
    const instructions = (program.idl as any).instructions;
    const names = instructions.map((i: any) => snake(i.name)).sort();
    assert.deepEqual(names, [
      "initialize_config", "update_config", "init_vault", "update_vault",
      "purchase_pack", "withdraw_token", "withdraw_sol", "recover_nested",
    ].sort());
    const userAbi: Record<string, { accounts: string[]; args: string[] }> = {
      init_vault: { accounts: ["vault", "owner", "payer", "system_program"], args: ["session_key", "per_spin_cap", "daily_cap"] },
      update_vault: { accounts: ["vault", "owner"], args: ["session_key", "per_spin_cap", "daily_cap"] },
      purchase_pack: { accounts: ["config", "vault", "session_key", "usdc_mint", "vault_usdc", "gacha_usdc", "fee_usdc", "token_program"], args: ["amount", "fee_amount", "memo"] },
      withdraw_token: { accounts: ["vault", "owner", "source", "mint", "destination", "token_program"], args: ["amount"] },
      withdraw_sol: { accounts: ["vault", "owner", "recipient"], args: ["lamports"] },
      recover_nested: { accounts: ["vault", "owner", "mint", "vault_token", "nested_token", "token_program", "associated_token_program"], args: [] },
    };
    for (const [name, expected] of Object.entries(userAbi)) {
      const ix = instructions.find((i: any) => snake(i.name) === name);
      assert.deepEqual(ix.accounts.map((a: any) => snake(a.name)), expected.accounts, `${name} accounts`);
      assert.deepEqual(ix.args.map((a: any) => snake(a.name)), expected.args, `${name} args`);
    }
    assert.deepEqual(idlStructFields("Config"), [
      "admin", "usdc_mint", "gacha_usdc_account", "fee_usdc_account", "min_fee_bps", "max_fee_bps", "paused", "bump", "reserved",
    ]);
    assert.deepEqual(idlStructFields("Vault"), [
      "owner", "session_key", "per_spin_cap", "daily_cap", "spent_today", "day_index", "bump", "reserved",
    ]);
    assert.deepEqual(idlStructFields("PackOpened"), ["vault", "owner", "amount", "fee", "memo"]);
    assert.deepEqual((program.idl as any).errors.map((e: any) => [e.code, e.name[0].toUpperCase() + e.name.slice(1)]), [
      [6000, "Paused"], [6001, "ZeroAmount"], [6002, "InvalidMemo"], [6003, "InvalidFeeBps"],
      [6004, "InvalidCaps"], [6005, "ExceedsPerSpinCap"], [6006, "ExceedsDailyCap"], [6007, "MathOverflow"],
      [6015, "TokenAccountNotEmpty"], [6016, "DelegateStillSet"], [6017, "InsufficientSol"],
      [6018, "Unauthorized"], [6021, "UnsupportedMint"], [6022, "FeeBelowMinimum"], [6023, "FeeAboveMaximum"],
    ]);
  });

  it("initialize_config: rejects an admin that is not the upgrade authority", async () => {
    // Front-running protection: only the program's upgrade authority may
    // initialize the config (program_data.upgrade_authority_address == admin).
    try {
      await program.methods
        .initializeConfig(
          gachaUsdc,
          feeUsdc,
          FEE_BPS,
          MAX_FEE_BPS_CFG
        )
        .accountsPartial({
          config: configPda,
          usdcMint,
          admin: attacker.publicKey, // <-- not the upgrade authority
          program: program.programId,
          programData: programDataPda,
          systemProgram: SystemProgram.programId,
        })
        .signers([attacker])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "Unauthorized");
    }
    // Nothing was written — the positive init below still starts from scratch.
    assert.isNull(await program.account.config.fetchNullable(configPda));
  });

  const failsWith = async (action: Promise<unknown>, error: string) => {
    try {
      await action;
    } catch (e: any) {
      assert.include(e.toString(), error);
      return;
    }
    assert.fail(`expected ${error}`);
  };

  const rejectsOnChain = async (
    ix: anchor.web3.TransactionInstruction,
    signers: Keypair[],
    errorCode: number,
  ) => {
    const latest = await connection.getLatestBlockhash("confirmed");
    const tx = new anchor.web3.Transaction({ feePayer: rejectionPayer.publicKey, ...latest }).add(ix);
    const adminSigners = ix.keys.some((meta) => meta.isSigner && meta.pubkey.equals(admin.publicKey))
      ? [admin] : [];
    tx.sign(rejectionPayer, ...adminSigners, ...signers);
    // Bypass preflight so these checks exercise the loaded executable and
    // transaction rollback, rather than only an SDK or simulation rejection.
    const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true });
    const result = await connection.confirmTransaction({ signature: sig, ...latest }, "confirmed");
    assert.deepEqual(result.value.err, { InstructionError: [0, { Custom: errorCode }] });
    let receipt = null;
    for (let i = 0; i < 40 && !receipt; i++) {
      receipt = await connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      if (!receipt) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok(receipt);
    assert.deepEqual(receipt!.meta!.err, result.value.err);
    assert.isTrue(Number.isSafeInteger(receipt!.meta!.preBalances[0]));
    assert.isTrue(Number.isSafeInteger(receipt!.meta!.postBalances[0]));
    assert.equal(
      receipt!.meta!.preBalances[0] - receipt!.meta!.postBalances[0],
      receipt!.meta!.fee,
      "Rejected transaction must charge only the transaction fee",
    );
    const parser = new anchor.EventParser(program.programId, program.coder);
    assert.isEmpty([...parser.parseLogs(receipt!.meta!.logMessages ?? [])],
      "Rejected instruction must not emit a success event");
    return receipt!;
  };

  it("initialize_config: rejects Token-2022 payment mints and invalid fee corridors", async () => {
    const token2022Mint = await createMint(
      connection, admin, admin.publicKey, null, USDC_DECIMALS,
      undefined, undefined, TOKEN_2022_PROGRAM_ID,
    );
    const token2022Gacha = await createAssociatedTokenAccount(
      connection, admin, token2022Mint, gachaWallet.publicKey, undefined, TOKEN_2022_PROGRAM_ID,
    );
    const token2022Fee = await createAssociatedTokenAccount(
      connection, admin, token2022Mint, feeTreasury.publicKey, undefined, TOKEN_2022_PROGRAM_ID,
    );
    for (const [mint, gacha, fee, min, max, errorCode] of [
      [token2022Mint, token2022Gacha, token2022Fee, FEE_BPS, MAX_FEE_BPS_CFG, 6021],
      [usdcMint, gachaUsdc, feeUsdc, 501, 500, 6003],
      [usdcMint, gachaUsdc, feeUsdc, 100, 1001, 6003],
    ] as [PublicKey, PublicKey, PublicKey, number, number, number][]) {
      assert.isNull(await connection.getAccountInfo(configPda, "confirmed"));
      const ix = await program.methods.initializeConfig(gacha, fee, min, max)
        .accountsPartial({ config: configPda, usdcMint: mint, admin: admin.publicKey,
          program: program.programId, programData: programDataPda, systemProgram: SystemProgram.programId }).instruction();
      await rejectsOnChain(ix, [], errorCode);
      assert.isNull(await connection.getAccountInfo(configPda, "confirmed"),
        "Rejected Config initialization must roll back its allocation and rent");
    }
  });

  it("initializes config with the deployed IDL and no treasury account metas", async () => {
    await legacyProgram.methods
      .initializeConfig(
        gachaUsdc,
        feeUsdc,
        FEE_BPS,
        MAX_FEE_BPS_CFG
      )
      .accountsPartial({
        config: configPda,
        usdcMint,
        admin: admin.publicKey,
        program: program.programId,
        programData: programDataPda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const cfg = await program.account.config.fetch(configPda);
    assert.ok(cfg.gachaUsdcAccount.equals(gachaUsdc));
    assert.equal(cfg.minFeeBps, FEE_BPS);
    assert.equal(cfg.maxFeeBps, MAX_FEE_BPS_CFG);
    assert.isFalse(cfg.paused);
    assert.lengthOf((await connection.getAccountInfo(configPda))!.data, 174);
  });

  it("init_vault: invalid caps roll back account creation and sponsor rent", async () => {
    const card = Keypair.generate();
    const phone = Keypair.generate().publicKey;
    const [vault] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), card.publicKey.toBuffer()], program.programId,
    );
    for (const [perSpin, daily] of [[0, 20], [20, 10]]) {
      const ix = await program.methods.initVault(phone, usd(perSpin), usd(daily))
        .accountsPartial({ vault, owner: card.publicKey, payer: rejectionPayer.publicKey, systemProgram: SystemProgram.programId })
        .instruction();
      await rejectsOnChain(ix, [card], 6004);
      assert.isNull(await connection.getAccountInfo(vault, "confirmed"),
        "Invalid caps must not leave a funded or initialized vault");
    }
    // A failed init must not strand the PDA or require a different owner.
    await program.methods.initVault(phone, usd(10), usd(20))
      .accountsPartial({ vault, owner: card.publicKey, payer: admin.publicKey, systemProgram: SystemProgram.programId })
      .signers([card]).rpc({ commitment: "confirmed", preflightCommitment: "confirmed" });
    const state = await program.account.vault.fetch(vault);
    assert.ok(state.owner.equals(card.publicKey));
    assert.ok(state.sessionKey.equals(phone));
    assert.equal(state.perSpinCap.toString(), usd(10).toString());
    assert.equal(state.dailyCap.toString(), usd(20).toString());
    assert.deepEqual(state.reserved, new Array(32).fill(0));
  });

  it("init_vault: a sponsor cannot initialize another owner's vault without its signature", async () => {
    const card = Keypair.generate();
    const [vault] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), card.publicKey.toBuffer()], program.programId,
    );
    const ix = await program.methods.initVault(attacker.publicKey, usd(10), usd(20))
      .accountsPartial({ vault, owner: card.publicKey, payer: rejectionPayer.publicKey, systemProgram: SystemProgram.programId })
      .instruction();
    const ownerMeta = ix.keys.find((account) => account.pubkey.equals(card.publicKey));
    assert.ok(ownerMeta?.isSigner, "Published instruction must require the owner signature");
    // An attacker can construct its own account metas. Remove the signer bit
    // so the transaction reaches Anchor's Signer check, not an SDK error.
    ownerMeta!.isSigner = false;
    await rejectsOnChain(ix, [], 3010); // AccountNotSigner
    assert.isNull(await connection.getAccountInfo(vault, "confirmed"));
    assert.equal(await connection.getBalance(card.publicKey, "confirmed"), 0);

    const phone = Keypair.generate().publicKey;
    await program.methods.initVault(phone, usd(10), usd(20))
      .accountsPartial({ vault, owner: card.publicKey, payer: admin.publicKey, systemProgram: SystemProgram.programId })
      .signers([card]).rpc({ commitment: "confirmed", preflightCommitment: "confirmed" });
    const state = await program.account.vault.fetch(vault);
    assert.ok(state.owner.equals(card.publicKey));
    assert.ok(state.sessionKey.equals(phone), "Only the owner-authorized session key may be installed");
  });

  it("initializes a vault with a separate fee/rent sponsor and funds it", async () => {
    await program.methods
      .initVault(sessionKey.publicKey, PER_SPIN_CAP, DAILY_CAP)
      .accountsPartial({
        vault: vaultPda,
        owner: owner.publicKey,
        payer: admin.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([owner])
      .rpc();

    const vault = await program.account.vault.fetch(vaultPda);
    assert.ok(vault.owner.equals(owner.publicKey));
    assert.ok(vault.sessionKey.equals(sessionKey.publicKey));
    assert.lengthOf((await connection.getAccountInfo(vaultPda))!.data, 137);
    assert.equal(await connection.getBalance(owner.publicKey), 0);
    assert.equal(await connection.getBalance(sessionKey.publicKey), 0);

    // Deposit: in production a plain SPL transfer signed by the cold key
    // (one tap). Here we just mint directly to the vault ATA.
    await createAssociatedTokenAccount(
      connection,
      admin,
      usdcMint,
      vaultPda,
      undefined,
      undefined,
      undefined,
      true
    );
    await mintTo(connection, admin, usdcMint, vaultUsdc, admin, 500_000_000); // 500 USDC
  });

  it("purchase_pack: pays gacha + fee with memo, signed only by hot key", async () => {
    await program.methods
      .purchasePack(usd(50), feeFor(usd(50)), memo("11111111-aaaa-bbbb-cccc-000000000001"))
      .accountsPartial({
        config: configPda,
        vault: vaultPda,
        sessionKey: sessionKey.publicKey,
        usdcMint,
        vaultUsdc,
        gachaUsdc,
        feeUsdc,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([sessionKey])
      // The following rollback regressions snapshot confirmed state.
      .rpc({ commitment: "confirmed", preflightCommitment: "confirmed" });

    const gacha = await getAccount(connection, gachaUsdc);
    const fee = await getAccount(connection, feeUsdc);
    assert.equal(gacha.amount.toString(), usd(50).toString());
    assert.equal(fee.amount.toString(), usd(0.5).toString()); // 1% of 50

    const vault = await program.account.vault.fetch(vaultPda);
    assert.equal(vault.spentToday.toString(), usd(50.5).toString());
  });

  it("purchase_pack: rejects zero amounts and invalid memo bytes without moving tokens or caps", async () => {
    const observed = [vaultPda, vaultUsdc, gachaUsdc, feeUsdc];
    const before = await connection.getMultipleAccountsInfo(observed, "confirmed");
    for (const [value, packMemo, errorCode] of [
      [0, memo("zero-amount"), 6001],
      [1, "", 6002],
      [1, "x".repeat(257), 6002],
      [1, "é".repeat(129), 6002], // 129 characters, but 258 UTF-8 bytes.
    ] as [number, string, number][]) {
      const amount = usd(value);
      const ix = await program.methods.purchasePack(amount, feeFor(amount), packMemo)
        .accountsPartial({ config: configPda, vault: vaultPda, sessionKey: sessionKey.publicKey,
          usdcMint, vaultUsdc, gachaUsdc, feeUsdc, tokenProgram: TOKEN_PROGRAM_ID })
        .instruction();
      await rejectsOnChain(ix, [sessionKey], errorCode);
      assert.deepEqual(await connection.getMultipleAccountsInfo(observed, "confirmed"), before);
    }
  });

  it("purchase_pack: fee transfer failure rolls back the successful principal CPI and spending", async () => {
    const card = Keypair.generate();
    const phone = Keypair.generate();
    const [vault] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), card.publicKey.toBuffer()], program.programId,
    );
    await program.methods.initVault(phone.publicKey, usd(10), usd(20))
      .accountsPartial({ vault, owner: card.publicKey, payer: admin.publicKey, systemProgram: SystemProgram.programId })
      .signers([card]).rpc({ commitment: "confirmed", preflightCommitment: "confirmed" });
    const source = await createAssociatedTokenAccount(
      connection, admin, usdcMint, vault, undefined, TOKEN_PROGRAM_ID, undefined, true,
    );
    const principal = usd(1);
    const fee = feeFor(principal);
    assert.isTrue(fee.gtn(0));
    await mintTo(connection, admin, usdcMint, source, admin, BigInt(principal.toString()), [],
      { commitment: "confirmed", preflightCommitment: "confirmed" });
    assert.equal((await getAccount(connection, source, "confirmed")).amount, BigInt(principal.toString()));
    const observed = [vault, source, gachaUsdc, feeUsdc];
    const before = await connection.getMultipleAccountsInfo(observed, "confirmed");
    const ix = await program.methods.purchasePack(principal, fee, memo("fee-underfunded"))
      .accountsPartial({ config: configPda, vault, sessionKey: phone.publicKey,
        usdcMint, vaultUsdc: source, gachaUsdc, feeUsdc, tokenProgram: TOKEN_PROGRAM_ID })
      .instruction();
    const receipt = await rejectsOnChain(ix, [phone], 1); // SPL Token InsufficientFunds
    const message = receipt.transaction.message;
    const inner = receipt.meta!.innerInstructions?.find((group) => group.index === 0);
    assert.ok(inner, "Failed purchase must record the attempted inner transfers");
    const transfers = inner!.instructions.map((instruction) => {
      assert.ok(message.staticAccountKeys[instruction.programIdIndex].equals(TOKEN_PROGRAM_ID));
      return decodeTransferCheckedInstruction(new anchor.web3.TransactionInstruction({
        programId: TOKEN_PROGRAM_ID,
        keys: instruction.accounts.map((index) => ({
          pubkey: message.staticAccountKeys[index],
          isSigner: message.isAccountSigner(index), isWritable: message.isAccountWritable(index),
        })),
        data: anchor.utils.bytes.bs58.decode(instruction.data),
      }));
    });
    assert.lengthOf(transfers, 2);
    for (const [transfer, destination, amount] of [
      [transfers[0], gachaUsdc, principal], [transfers[1], feeUsdc, fee],
    ] as [typeof transfers[number], PublicKey, anchor.BN][]) {
      assert.ok(transfer.keys.source.pubkey.equals(source));
      assert.ok(transfer.keys.mint.pubkey.equals(usdcMint));
      assert.ok(transfer.keys.owner.pubkey.equals(vault));
      assert.ok(transfer.keys.destination.pubkey.equals(destination));
      assert.equal(transfer.data.amount, BigInt(amount.toString()));
      assert.equal(transfer.data.decimals, USDC_DECIMALS);
    }
    const logs = receipt.meta!.logMessages ?? [];
    assert.lengthOf(logs.filter((line) => line === `Program ${TOKEN_PROGRAM_ID.toBase58()} success`), 1,
      "The first transfer must execute successfully before the fee transfer fails");
    assert.include(logs, `Program ${TOKEN_PROGRAM_ID.toBase58()} failed: custom program error: 0x1`);
    assert.deepEqual(await connection.getMultipleAccountsInfo(observed, "confirmed"), before,
      "Principal, fee, vault spending state and account rent must all roll back");
  });

  it("purchase_pack: rejects a non-whitelisted destination", async () => {
    try {
      await program.methods
        .purchasePack(usd(10), feeFor(usd(10)), memo("11111111-aaaa-bbbb-cccc-000000000002"))
        .accountsPartial({
          config: configPda,
          vault: vaultPda,
          sessionKey: sessionKey.publicKey,
          usdcMint,
          vaultUsdc,
          gachaUsdc: attackerUsdc, // <-- attacker swaps destination
          feeUsdc,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([sessionKey])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "ConstraintAddress");
    }
  });

  it("purchase_pack: rejects a non-delegate signer", async () => {
    try {
      await program.methods
        .purchasePack(usd(10), feeFor(usd(10)), memo("11111111-aaaa-bbbb-cccc-000000000003"))
        .accountsPartial({
          config: configPda,
          vault: vaultPda,
          sessionKey: attacker.publicKey,
          usdcMint,
          vaultUsdc,
          gachaUsdc,
          feeUsdc,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([attacker])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "ConstraintHasOne");
    }
  });

  it("purchase_pack: fee below the corridor floor is rejected (FeeBelowMinimum)", async () => {
    // floor(50 USDC * 1%) = 0.5 USDC; one base unit less is under the floor.
    const amount = usd(50);
    const fee = feeFor(amount).subn(1);
    assert.isTrue(feeFor(amount).gtn(0)); // floor(min) > 0 for this amount
    try {
      await program.methods
        .purchasePack(amount, fee, memo("11111111-aaaa-bbbb-cccc-000000000006"))
        .accountsPartial({
          config: configPda,
          vault: vaultPda,
          sessionKey: sessionKey.publicKey,
          usdcMint,
          vaultUsdc,
          gachaUsdc,
          feeUsdc,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([sessionKey])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "FeeBelowMinimum");
    }
  });

  it("purchase_pack: fee above the corridor ceiling is rejected (FeeAboveMaximum)", async () => {
    // max_fee_bps = 5%: 50 USDC * 5% = 2.5 USDC; one base unit more breaks
    // fee * 10_000 <= amount * max_fee_bps (exact cross-multiplication).
    const amount = usd(50);
    const fee = amount.muln(MAX_FEE_BPS_CFG).divn(10_000).addn(1);
    try {
      await program.methods
        .purchasePack(amount, fee, memo("11111111-aaaa-bbbb-cccc-000000000007"))
        .accountsPartial({
          config: configPda,
          vault: vaultPda,
          sessionKey: sessionKey.publicKey,
          usdcMint,
          vaultUsdc,
          gachaUsdc,
          feeUsdc,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([sessionKey])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "FeeAboveMaximum");
    }
  });

  it("purchase_pack: fee exactly at the corridor ceiling passes, PackOpened carries owner + fee", async () => {
    // 20 USDC * 5% = 1 USDC — the boundary itself must be accepted.
    const amount = usd(20);
    const fee = amount.muln(MAX_FEE_BPS_CFG).divn(10_000);
    const m = memo("11111111-aaaa-bbbb-cccc-000000000008");
    const gachaBefore = (await getAccount(connection, gachaUsdc)).amount;
    const feeBefore = (await getAccount(connection, feeUsdc)).amount;
    const sig = await program.methods
      .purchasePack(amount, fee, m)
      .accountsPartial({
        config: configPda,
        vault: vaultPda,
        sessionKey: sessionKey.publicKey,
        usdcMint,
        vaultUsdc,
        gachaUsdc,
        feeUsdc,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([sessionKey])
      .rpc({ commitment: "confirmed", preflightCommitment: "confirmed" });

    const gachaAfter = (await getAccount(connection, gachaUsdc)).amount;
    const feeAfter = (await getAccount(connection, feeUsdc)).amount;
    assert.equal((gachaAfter - gachaBefore).toString(), amount.toString());
    assert.equal((feeAfter - feeBefore).toString(), fee.toString());

    const opened = (await eventsOf(sig)).find((e) => e.name === "packOpened");
    assert.ok(opened, "PackOpened not emitted");
    assert.ok((opened!.data.vault as PublicKey).equals(vaultPda));
    assert.ok((opened!.data.owner as PublicKey).equals(owner.publicKey)); // was cold_owner
    // The rename is pinned at the IDL level (a decoder can only ever produce
    // names that exist in the IDL, so asserting on decoded data would be vacuous).
    const packOpenedFields = idlStructFields("PackOpened");
    assert.include(packOpenedFields, "owner");
    assert.notInclude(packOpenedFields, "cold_owner");
    assert.equal(opened!.data.amount.toString(), amount.toString());
    assert.equal(opened!.data.fee.toString(), fee.toString());
    assert.equal(opened!.data.memo, m);
  });

  it("purchase_pack: per-spin cap is fee-inclusive (fee pushes total over)", async () => {
    // 299 alone fits the 300 cap; 299 + 1% fee = 301.99 must be refused.
    // (The bare above-cap case is covered by caps.rs::per_spin_cap_enforced.)
    try {
      await program.methods
        .purchasePack(usd(299), feeFor(usd(299)), memo("11111111-aaaa-bbbb-cccc-000000000004"))
        .accountsPartial({
          config: configPda,
          vault: vaultPda,
          sessionKey: sessionKey.publicKey,
          usdcMint,
          vaultUsdc,
          gachaUsdc,
          feeUsdc,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([sessionKey])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "ExceedsPerSpinCap");
    }
  });

  it("purchase_pack: enforces the daily cap (second vault, tight caps)", async () => {
    await program.methods
      .initVault(sessionKey.publicKey, usd(100 * 1.01), usd(150))
      .accountsPartial({
        vault: vault2Pda,
        owner: coldOwner2.publicKey,
        payer: admin.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([coldOwner2])
      .rpc();
    await createAssociatedTokenAccount(
      connection,
      admin,
      usdcMint,
      vault2Pda,
      undefined,
      undefined,
      undefined,
      true
    );
    await mintTo(connection, admin, usdcMint, vault2Usdc, admin, 300_000_000);

    const spin = (uuid: string, amount: anchor.BN) =>
      program.methods
        .purchasePack(amount, feeFor(amount), memo(uuid))
        .accountsPartial({
          config: configPda,
          vault: vault2Pda,
          sessionKey: sessionKey.publicKey,
          usdcMint,
          vaultUsdc: vault2Usdc,
          gachaUsdc,
          feeUsdc,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([sessionKey])
        .rpc();

    // 100 + 1% fee = 101 charged; next 50-spin needs 50.5 more > 150 cap.
    await spin("22222222-aaaa-bbbb-cccc-000000000001", usd(100));
    try {
      await spin("22222222-aaaa-bbbb-cccc-000000000002", usd(50));
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "ExceedsDailyCap");
    }
  });

  it("update_vault: owner rotates the session key and SessionKeyRotated is emitted", async () => {
    const sig = await program.methods
      .updateVault(sessionKey2.publicKey, null, null)
      .accountsPartial({ vault: vault2Pda, owner: coldOwner2.publicKey })
      .signers([coldOwner2])
      .rpc({ commitment: "confirmed", preflightCommitment: "confirmed" });

    const vault = await program.account.vault.fetch(vault2Pda);
    assert.ok(vault.sessionKey.equals(sessionKey2.publicKey));

    const events = await eventsOf(sig);
    const rotated = events.find((e) => e.name === "sessionKeyRotated");
    assert.ok(
      rotated,
      `SessionKeyRotated not emitted, got: ${events.map((e) => e.name).join(",")}`
    );
    // Old event name gone — pinned at the IDL level.
    assert.notInclude(
      (program.idl as any).events.map((e: any) => e.name.toLowerCase()),
      "hotdelegaterotated"
    );
    assert.ok((rotated!.data.vault as PublicKey).equals(vault2Pda));
    assert.ok((rotated!.data.sessionKey as PublicKey).equals(sessionKey2.publicKey));
    assert.deepEqual(idlStructFields("SessionKeyRotated"), ["vault", "session_key"]);
    assert.deepEqual(idlStructFields("VaultUpdated"), ["vault", "session_key", "per_spin_cap", "daily_cap"]);
    const updated = events.filter((e) => e.name === "vaultUpdated");
    assert.lengthOf(updated, 1);
    assert.ok((updated[0].data.vault as PublicKey).equals(vault2Pda));
    assert.ok((updated[0].data.sessionKey as PublicKey).equals(sessionKey2.publicKey));
    assert.equal(updated[0].data.perSpinCap.toString(), vault.perSpinCap.toString());
    assert.equal(updated[0].data.dailyCap.toString(), vault.dailyCap.toString());

    // Caps-only update: no rotation event.
    const sig2 = await program.methods
      .updateVault(null, null, usd(200))
      .accountsPartial({ vault: vault2Pda, owner: coldOwner2.publicKey })
      .signers([coldOwner2])
      .rpc({ commitment: "confirmed", preflightCommitment: "confirmed" });
    assert.isUndefined(
      (await eventsOf(sig2)).find((e) => e.name === "sessionKeyRotated")
    );
    const capEvents = (await eventsOf(sig2)).filter((e) => e.name === "vaultUpdated");
    assert.lengthOf(capEvents, 1);
    assert.ok((capEvents[0].data.sessionKey as PublicKey).equals(sessionKey2.publicKey));
    assert.equal(capEvents[0].data.perSpinCap.toString(), vault.perSpinCap.toString());
    assert.equal(capEvents[0].data.dailyCap.toString(), usd(200).toString());
  });

  it("I-7: rejected key/cap updates do not emit management events", async () => {
    const card = Keypair.generate();
    const key = Keypair.generate().publicKey;
    const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault"), card.publicKey.toBuffer()], program.programId);
    await program.methods.initVault(key, usd(10), usd(20))
      .accountsPartial({ vault, owner: card.publicKey, payer: admin.publicKey, systemProgram: SystemProgram.programId })
      .signers([card]).rpc();
    const before = (await connection.getAccountInfo(vault))!.data;
    for (const cap of [0, 30]) {
      const ix = await program.methods.updateVault(attacker.publicKey, usd(cap), null)
        .accountsPartial({ vault, owner: card.publicKey }).instruction();
      const latest = await connection.getLatestBlockhash("confirmed");
      const tx = new anchor.web3.Transaction({ feePayer: admin.publicKey, ...latest }).add(ix);
      tx.sign(admin, card);
      const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true });
      const result = await connection.confirmTransaction({ signature: sig, ...latest }, "confirmed");
      assert.deepEqual(result.value.err, { InstructionError: [0, { Custom: 6004 }] });
      let receipt = null;
      for (let i = 0; i < 40 && !receipt; i++) {
        receipt = await connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
        if (!receipt) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert.ok(receipt);
      const parser = new anchor.EventParser(program.programId, program.coder);
      const events = [...parser.parseLogs(receipt!.meta!.logMessages ?? [])];
      assert.isEmpty(events, "A rejected update must not emit a rotation or management event");
      assert.deepEqual((await connection.getAccountInfo(vault))!.data, before);
    }
  });

  it("update_vault: the session key cannot rotate itself", async () => {
    // sessionKey2 is vault2's CURRENT session key after the rotation above.
    try {
      await program.methods
        .updateVault(attacker.publicKey, null, null)
        .accountsPartial({ vault: vault2Pda, owner: sessionKey2.publicKey })
        .signers([sessionKey2])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "ConstraintSeeds");
    }
  });

  it("legacy update_vault wire rotates keys, updates caps and preserves all reserved bytes", async () => {
    const card = Keypair.generate();
    const revoked = Keypair.generate();
    const replacement = Keypair.generate();
    const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault"), card.publicKey.toBuffer()], program.programId);
    await legacyProgram.methods.initVault(revoked.publicKey, usd(10), usd(20))
      .accountsStrict({ vault, owner: card.publicKey, payer: admin.publicKey, systemProgram: SystemProgram.programId })
      .signers([card]).rpc();
    const reservedBefore = Buffer.from((await program.account.vault.fetch(vault)).reserved);
    assert.lengthOf(reservedBefore, 32);
    const vaultToken = await createAssociatedTokenAccount(connection, admin, usdcMint, vault, undefined, TOKEN_PROGRAM_ID, undefined, true);
    await mintTo(connection, admin, usdcMint, vaultToken, admin, 10_000_000);

    const ix = await legacyProgram.methods.updateVault(replacement.publicKey, usd(5), usd(10))
      .accountsStrict({ vault, owner: card.publicKey }).instruction();
    // 8-byte discriminator + Some(pubkey) + Some(u64) + Some(u64).
    assert.lengthOf(ix.data, 8 + 33 + 9 + 9);
    assert.lengthOf(ix.keys, 2);
    const sig = await provider.sendAndConfirm(new anchor.web3.Transaction().add(ix), [card]);
    const state = await program.account.vault.fetch(vault);
    assert.ok(state.sessionKey.equals(replacement.publicKey));
    assert.equal(state.perSpinCap.toString(), usd(5).toString());
    assert.equal(state.dailyCap.toString(), usd(10).toString());
    assert.deepEqual(Buffer.from(state.reserved), reservedBefore);
    const events = (await eventsOf(sig)).filter((event) => event.name === "vaultUpdated");
    assert.lengthOf(events, 1);
    assert.ok((events[0].data.sessionKey as PublicKey).equals(replacement.publicKey));
    assert.equal(events[0].data.perSpinCap.toString(), usd(5).toString());
    assert.equal(events[0].data.dailyCap.toString(), usd(10).toString());

    const buy = (key: Keypair) => legacyProgram.methods.purchasePack(usd(1), feeFor(usd(1)), memo("legacy-key-check"))
      .accountsStrict({ config: configPda, vault, sessionKey: key.publicKey,
        usdcMint, vaultUsdc: vaultToken, gachaUsdc, feeUsdc, tokenProgram: TOKEN_PROGRAM_ID })
      .signers([key]).rpc();
    await failsWith(buy(revoked), "ConstraintHasOne");
    await buy(replacement);
    const beforeInvalid = (await connection.getAccountInfo(vault))!.data;
    await failsWith(legacyProgram.methods.updateVault(null, usd(10), usd(5))
      .accountsStrict({ vault, owner: card.publicKey }).signers([card]).rpc(), "InvalidCaps");
    assert.deepEqual((await connection.getAccountInfo(vault))!.data, beforeInvalid);

    const noOpSig = await legacyProgram.methods.updateVault(null, null, null)
      .accountsStrict({ vault, owner: card.publicKey }).signers([card]).rpc();
    assert.deepEqual((await connection.getAccountInfo(vault))!.data, beforeInvalid);
    const noOpEvents = await eventsOf(noOpSig);
    assert.lengthOf(noOpEvents, 1);
    assert.equal(noOpEvents[0].name, "vaultUpdated");
    assert.equal(noOpEvents[0].data.perSpinCap.toString(), usd(5).toString());
    assert.equal(noOpEvents[0].data.dailyCap.toString(), usd(10).toString());
  });

  it("withdraws all USDC but rejects both historical close instructions and retains rent", async () => {
    const recipient = await createAssociatedTokenAccount(
      connection, admin, usdcMint, coldOwner2.publicKey
    );
    const balance = (await getAccount(connection, vault2Usdc)).amount;
    await program.methods
      .withdrawToken(new anchor.BN(balance.toString()))
      .accountsPartial({
        vault: vault2Pda, owner: coldOwner2.publicKey, source: vault2Usdc,
        mint: usdcMint, destination: recipient, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([coldOwner2]).rpc();
    assert.equal((await getAccount(connection, recipient)).amount.toString(), balance.toString());
    assert.equal((await getAccount(connection, vault2Usdc)).amount, 0n);

    // Submit the actual old wire instructions, independent of the new IDL.
    // Both used to succeed for this owner and empty ATA.
    const legacy = JSON.parse(readFileSync("tests/abi/purchase_pack_release.json", "utf8"));
    const accounts: Record<string, PublicKey> = {
      vault: vault2Pda, owner: coldOwner2.publicKey, token: vault2Usdc,
      token_program: TOKEN_PROGRAM_ID,
    };
    const before = await connection.getMultipleAccountsInfo([vault2Pda, vault2Usdc]);
    const ownerBefore = await connection.getBalance(coldOwner2.publicKey);
    for (const name of ["close_token_account", "close_vault"]) {
      const oldIx = legacy.instructions.find((ix: any) => ix.name === name);
      const ix = new anchor.web3.TransactionInstruction({
        programId: program.programId,
        data: Buffer.from(oldIx.discriminator),
        keys: oldIx.accounts.map((a: any) => ({
          pubkey: accounts[a.name], isSigner: !!a.signer, isWritable: !!a.writable,
        })),
      });
      try {
        await provider.sendAndConfirm(new anchor.web3.Transaction().add(ix), [coldOwner2]);
        assert.fail(`${name} must not be dispatched`);
      } catch (e: any) {
        assert.include(e.toString(), "custom program error: 0x65", `${name} must return Anchor fallback error 101`);
      }
    }
    const after = await connection.getMultipleAccountsInfo([vault2Pda, vault2Usdc]);
    assert.deepEqual(after, before, "Rejected closures must preserve account data and rent");
    assert.equal(await connection.getBalance(coldOwner2.publicKey), ownerBefore);
  });

  it("withdraw_token: hot key cannot withdraw", async () => {
    try {
      await program.methods
        .withdrawToken(usd(1))
        .accountsPartial({
          vault: vaultPda,
          owner: sessionKey.publicKey, // wrong authority
          source: vaultUsdc,
          mint: usdcMint,
          destination: attackerUsdc,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([sessionKey])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      // vault PDA seeds derive from owner, so a wrong signer breaks them
      assert.include(e.toString(), "ConstraintSeeds");
    }
  });

  it("withdraw_token: cold key withdraws anywhere", async () => {
    const coldUsdc = await createAssociatedTokenAccount(
      connection,
      admin,
      usdcMint,
      owner.publicKey
    );
    await program.methods
      .withdrawToken(usd(100))
      .accountsPartial({
        vault: vaultPda,
        owner: owner.publicKey,
        source: vaultUsdc,
        mint: usdcMint,
        destination: coldUsdc,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([owner])
      .rpc();
    const acc = await getAccount(connection, coldUsdc);
    assert.equal(acc.amount.toString(), usd(100).toString());
  });

  it("the owner cannot bypass the vault by closing its ATA directly through SPL Token", async () => {
    const junkMint = await createMint(connection, admin, admin.publicKey, null, 0);
    const junkAta = await createAssociatedTokenAccount(
      connection, admin, junkMint, vaultPda, undefined, undefined, undefined, true
    );
    const before = await connection.getAccountInfo(junkAta);
    const ix = createCloseAccountInstruction(junkAta, owner.publicKey, owner.publicKey);
    try {
      await provider.sendAndConfirm(new anchor.web3.Transaction().add(ix), [owner]);
      assert.fail("The owner cannot sign for the vault PDA");
    } catch (e: any) {
      assert.include(e.toString(), "custom program error: 0x4", "SPL Token must reject mismatched authority");
    }
    assert.deepEqual(await connection.getAccountInfo(junkAta), before);
  });

  it("withdraw_sol: cold key sweeps excess lamports, rent floor stays", async () => {
    const topUp = anchor.web3.SystemProgram.transfer({
      fromPubkey: admin.publicKey,
      toPubkey: vaultPda,
      lamports: 0.1 * LAMPORTS_PER_SOL,
    });
    await provider.sendAndConfirm(new anchor.web3.Transaction().add(topUp));

    await program.methods
      .withdrawSol(new anchor.BN(0.1 * LAMPORTS_PER_SOL))
      .accountsPartial({
        vault: vaultPda,
        owner: owner.publicKey,
        recipient: owner.publicKey,
      })
      .signers([owner])
      .rpc();

    const rentMinimum = await connection.getMinimumBalanceForRentExemption(137);
    assert.equal(await connection.getBalance(vaultPda), rentMinimum);
    try {
      await program.methods
        .withdrawSol(new anchor.BN(1)) // even one lamport of the rent deposit stays locked
        .accountsPartial({
          vault: vaultPda,
          owner: owner.publicKey,
          recipient: owner.publicKey,
        })
        .signers([owner])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "InsufficientSol");
    }
  });

  it("withdraw_sol: small amounts need an existing funded recipient", async () => {
    const emptyRecipient = Keypair.generate().publicKey;
    const recipientRent = await connection.getMinimumBalanceForRentExemption(0);
    const amount = Math.floor(recipientRent / 2);
    assert.isAbove(amount, 0);
    const before = await connection.getBalance(vaultPda);
    await provider.sendAndConfirm(new anchor.web3.Transaction().add(
      SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: vaultPda, lamports: amount })
    ));

    // Sponsoring the network fee does not fund the recipient's own rent floor.
    try {
      await program.methods.withdrawSol(new anchor.BN(amount))
        .accountsPartial({ vault: vaultPda, owner: owner.publicKey, recipient: emptyRecipient })
        .signers([owner]).rpc();
      assert.fail("A new SOL account below its rent minimum must be rejected by the runtime");
    } catch (e: any) {
      assert.include(e.toString(), "insufficient funds for rent");
    }
    assert.equal(await connection.getBalance(emptyRecipient), 0);
    assert.equal(await connection.getBalance(vaultPda), before + amount);

    await program.methods.withdrawSol(new anchor.BN(amount))
      .accountsPartial({ vault: vaultPda, owner: owner.publicKey, recipient: admin.publicKey })
      .signers([owner]).rpc();
    assert.equal(await connection.getBalance(vaultPda), before);
  });

  it("withdraw_sol: rejects a zero amount and the vault as its own recipient", async () => {
    try {
      await program.methods
        .withdrawSol(new anchor.BN(0))
        .accountsPartial({
          vault: vaultPda,
          owner: owner.publicKey,
          recipient: owner.publicKey,
        })
        .signers([owner])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "ZeroAmount");
    }

    // Aliasing the vault into the recipient slot would net out to a no-op and
    // report success, so it is refused outright.
    try {
      await program.methods
        .withdrawSol(new anchor.BN(1))
        .accountsPartial({
          vault: vaultPda,
          owner: owner.publicKey,
          recipient: vaultPda,
        })
        .signers([owner])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "Unauthorized");
    }
  });

  it("legacy update_config changes treasuries without additional account metas", async () => {
    const before = (await connection.getAccountInfo(configPda))!.data;
    const update = async (gacha: PublicKey | null, fee: PublicKey | null) => {
      const ix = await legacyProgram.methods.updateConfig(null, gacha, fee, null, null, null)
        .accountsStrict({ config: configPda, admin: admin.publicKey }).instruction();
      assert.lengthOf(ix.keys, 2, "Only the historical Config/admin accounts are required");
      await provider.sendAndConfirm(new anchor.web3.Transaction().add(ix));
    };
    // Explicitly resupplying existing addresses must still work without extras.
    await update(gachaUsdc, feeUsdc);
    assert.deepEqual((await connection.getAccountInfo(configPda))!.data, before);
    await update(attackerUsdc, null);
    assert.ok((await program.account.config.fetch(configPda)).gachaUsdcAccount.equals(attackerUsdc));
    await update(null, gachaUsdc);
    assert.ok((await program.account.config.fetch(configPda)).feeUsdcAccount.equals(gachaUsdc));
    await update(feeUsdc, gachaUsdc);
    assert.ok((await program.account.config.fetch(configPda)).gachaUsdcAccount.equals(feeUsdc));
    await update(gachaUsdc, feeUsdc);
    assert.deepEqual((await connection.getAccountInfo(configPda))!.data, before);
  });

  it("pause blocks purchase_pack", async () => {
    await program.methods
      .updateConfig(null, null, null, null, null, true)
      .accountsPartial({ config: configPda, admin: admin.publicKey })
      .rpc();
    try {
      await program.methods
        .purchasePack(usd(10), feeFor(usd(10)), memo("11111111-aaaa-bbbb-cccc-000000000005"))
        .accountsPartial({
          config: configPda,
          vault: vaultPda,
          sessionKey: sessionKey.publicKey,
          usdcMint,
          vaultUsdc,
          gachaUsdc,
          feeUsdc,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([sessionKey])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "Paused");
    }
  });

  it("update_config: non-admin is rejected", async () => {
    try {
      await program.methods
        .updateConfig(null, null, null, null, null, false)
        .accountsPartial({ config: configPda, admin: attacker.publicKey })
        .signers([attacker])
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "ConstraintHasOne");
    }
  });

  it("update_config: fee above MAX_FEE_BPS is rejected", async () => {
    try {
      await program.methods
        .updateConfig(null, null, null, null, 5000, null)
        .accountsPartial({ config: configPda, admin: admin.publicKey })
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "InvalidFeeBps");
    }
  });

  it("update_config: max_fee_bps below min_fee_bps is rejected", async () => {
    // min stays 100 (1%); max = 50 would invert the corridor.
    try {
      await program.methods
        .updateConfig(null, null, null, null, FEE_BPS - 50, null)
        .accountsPartial({ config: configPda, admin: admin.publicKey })
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "InvalidFeeBps");
    }
    // Raising min above the current max in one call fails the same way.
    try {
      await program.methods
        .updateConfig(null, null, null, MAX_FEE_BPS_CFG + 1, null, null)
        .accountsPartial({ config: configPda, admin: admin.publicKey })
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "InvalidFeeBps");
    }
    const cfg = await program.account.config.fetch(configPda);
    assert.equal(cfg.minFeeBps, FEE_BPS);
    assert.equal(cfg.maxFeeBps, MAX_FEE_BPS_CFG);
  });
});
