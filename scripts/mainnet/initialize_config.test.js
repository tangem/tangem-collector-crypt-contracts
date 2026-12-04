// Offline safety regressions only: generated temporary keys, mocked RPC.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const anchor = require("@coral-xyz/anchor");
const { Keypair, PublicKey, SystemProgram, Transaction } = require("@solana/web3.js");
const { AccountLayout, MintLayout, TOKEN_PROGRAM_ID } = require("@solana/spl-token");
const api = require("./initialize_config");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const ROOT = process.env.MAINNET_TEST_SOURCE_ROOT
  ? path.resolve(process.env.MAINNET_TEST_SOURCE_ROOT) : path.resolve(__dirname, "../..");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tangem-mainnet-init-offline-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const programId = Keypair.generate().publicKey;
  const [config] = PublicKey.findProgramAddressSync([Buffer.from("config")], programId);
  const [programData] = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER);
  const artifact = Buffer.alloc(128); Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]).copy(artifact); artifact.writeUInt32LE(3, 48);
  fs.writeFileSync(path.join(dir, "program.so"), artifact);
  const original = fs.readFileSync(path.join(ROOT, "idl/tangem_gacha_vault.json"), "utf8");
  const oldId = JSON.parse(original).address;
  const idlBytes = Buffer.from(original.split(oldId).join(programId.toBase58()));
  fs.writeFileSync(path.join(dir, "idl.json"), idlBytes);
  const manifest = { version: 1, rpc: api.RPC, genesis_hash: api.GENESIS, ...api.PINS,
    program_id: programId.toBase58(), program_data: programData.toBase58(), config: config.toBase58(),
    min_fee_bps: 100, max_fee_bps: 500, paused: false,
    artifact: { path: "program.so", sha256: api.sha256(artifact), bytes: 128, allocated_code_bytes: 400000 },
    idl: { path: "idl.json", sha256: api.sha256(idlBytes) },
    journal_directory: "journal", max_initialization_spend_lamports: 5000000 };
  const manifestPath = path.join(dir, "release.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const ctx = api.loadContext(manifestPath);
  return { dir, manifest, manifestPath, ctx };
}

function programAccounts(ctx) {
  const p = Buffer.alloc(36); p.writeUInt32LE(2); ctx.programData.toBuffer().copy(p, 4);
  const d = Buffer.alloc(400045); d.writeUInt32LE(3); d.writeBigUInt64LE(100n, 4); d[12] = 1;
  ctx.upgrade_authority.toBuffer().copy(d, 13); ctx.artifact.copy(d, 45);
  return [{ owner: LOADER, executable: true, data: p, lamports: 833120 },
    { owner: LOADER, executable: false, data: d, lamports: 2032878840 }];
}

function tokenInfo(ctx, owner, { delegate = null, frozen = false } = {}) {
  const data = Buffer.alloc(165);
  AccountLayout.encode({ mint: ctx.usdc_mint, owner, amount: 0n,
    delegateOption: delegate ? 1 : 0, delegate: delegate || PublicKey.default,
    state: frozen ? 2 : 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n,
    closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
  return { owner: TOKEN_PROGRAM_ID, executable: false, data, lamports: 1488440 };
}

function configInfo(ctx) {
  const data = Buffer.alloc(174);
  Buffer.from(ctx.idl.accounts.find((a) => a.name === "Config").discriminator).copy(data);
  ctx.admin.toBuffer().copy(data, 8); ctx.usdc_mint.toBuffer().copy(data, 40);
  ctx.gacha_usdc_account.toBuffer().copy(data, 72); ctx.fee_usdc_account.toBuffer().copy(data, 104);
  data.writeUInt16LE(100, 136); data.writeUInt16LE(500, 138); data[141] = ctx.configBump;
  return { owner: ctx.programId, executable: false, data, lamports: 1534160 };
}

function runtime(t) {
  const f = fixture(t);
  // Test-only in-memory context replaces signer with an ephemeral key.
  // The CLI always obtains context through loadContext's fixed mainnet pins.
  const payer = Keypair.generate();
  f.ctx.admin = payer.publicKey; f.ctx.payer = payer.publicKey; f.ctx.upgrade_authority = payer.publicKey;
  const payerPath = path.join(f.dir, "ephemeral-payer.json");
  fs.writeFileSync(payerPath, JSON.stringify([...payer.secretKey]), { mode: 0o600 });
  const program = new anchor.Program(f.ctx.idl, { connection: {}, publicKey: payer.publicKey });
  const state = { landed: false, sent: [], blockhashCalls: 0, simulationCalls: 0, height: 100, failSend: false, simulationError: null };
  const connection = {
    getGenesisHash: async () => api.GENESIS,
    getMultipleAccountsInfoAndContext: async (_keys, options) => {
      const mintData = Buffer.alloc(82);
      MintLayout.encode({ mintAuthorityOption: 1, mintAuthority: PublicKey.default, supply: 1000000000n,
        decimals: 6, isInitialized: true, freezeAuthorityOption: 1, freezeAuthority: PublicKey.default }, mintData);
      return { context: { slot: Math.max(200, options.minContextSlot || 0) }, value: [
        ...programAccounts(f.ctx), state.landed ? configInfo(f.ctx) : null,
        { owner: TOKEN_PROGRAM_ID, executable: false, data: mintData, lamports: 1000000 },
        tokenInfo(f.ctx, f.ctx.gacha_owner, { delegate: Keypair.generate().publicKey }),
        state.landed ? tokenInfo(f.ctx, f.ctx.fee_owner) : null,
        { owner: SystemProgram.programId, executable: false, data: Buffer.alloc(0), lamports: 10000000 }, null,
      ] };
    },
    getLatestBlockhashAndContext: async () => { state.blockhashCalls++; return { context: { slot: 200 }, value: {
      blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 300 } }; },
    getFeeForMessage: async () => ({ value: 5000 }),
    getMinimumBalanceForRentExemption: async (size) => size === 174 ? 1534160 : 1488440,
    simulateTransaction: async (tx, options) => {
      state.simulationCalls++;
      assert.equal(options.sigVerify, true); assert.equal(options.minContextSlot, 200);
      const stored = JSON.parse(fs.readFileSync(f.ctx.journalPath, "utf8"));
      assert.deepEqual(Buffer.from(tx.serialize()), Buffer.from(stored.transaction_base64, "base64"));
      assert(Transaction.from(tx.serialize()).verifySignatures());
      return { context: { slot: 200 }, value: { err: state.simulationError, logs: [], unitsConsumed: 10000 } };
    },
    sendRawTransaction: async (raw, options) => {
      const stored = JSON.parse(fs.readFileSync(f.ctx.journalPath, "utf8"));
      assert.deepEqual(raw, Buffer.from(stored.transaction_base64, "base64"));
      assert.equal(options.skipPreflight, false); assert.equal(options.minContextSlot, 200);
      state.sent.push(Buffer.from(raw));
      if (state.failSend) throw new Error("Mock transport failure after journal persistence");
      state.landed = true; return stored.signature;
    },
    confirmTransaction: async () => ({ context: { slot: 201 }, value: { err: null } }),
    getSignatureStatuses: async () => ({ value: [state.landed ? { slot: 201, err: null, confirmationStatus: "finalized" } : null] }),
    getBlockHeight: async () => state.height,
  };
  return { ...f, payer, payerPath, program, state, connection };
}

test("manifest requires mainnet, exact approved recipients and a fresh identity", (t) => {
  const f = fixture(t);
  assert.equal(f.ctx.manifestSha.length, 64);
  for (const change of [ { genesis_hash: "devnet" }, { admin: Keypair.generate().publicKey.toBase58() },
    { fee_usdc_account: api.PINS.fee_owner }, { min_fee_bps: 0 }, { max_initialization_spend_lamports: 10000001 },
    { program_id: "FKWs2cd5E9Fi8t2Gqbq6SkgekL4MJwZgkRMrGFcPGVvt" } ]) {
    fs.writeFileSync(f.manifestPath, JSON.stringify({ ...f.manifest, ...change }));
    assert.throws(() => api.loadContext(f.manifestPath));
  }
});

test("artifact/IDL content pins reject tampering", (t) => {
  const f = fixture(t);
  fs.appendFileSync(path.join(f.dir, "program.so"), Buffer.from([1]));
  assert.throws(() => api.loadContext(f.manifestPath), /artifact/);
  fs.writeFileSync(path.join(f.dir, "program.so"), f.ctx.artifact);
  fs.appendFileSync(path.join(f.dir, "idl.json"), " ");
  assert.throws(() => api.loadContext(f.manifestPath), /IDL/);
});

test("program verifier rejects wrong authority, code and nonzero tail", (t) => {
  const { ctx } = fixture(t);
  assert.equal(api.verifyProgram(ctx, ...programAccounts(ctx)).last_deploy_slot, "100");
  for (const offset of [13, 45, 45 + ctx.artifact.length]) {
    const accounts = programAccounts(ctx); accounts[1].data[offset] ^= 1;
    assert.throws(() => api.verifyProgram(ctx, ...accounts));
  }
});

test("CC receiving delegate is allowed, wrong mint/owner and fee delegate are rejected", (t) => {
  const { ctx } = fixture(t); const delegate = Keypair.generate().publicKey;
  assert.equal(api.verifyTreasury(ctx, ctx.gacha_usdc_account, ctx.gacha_owner,
    tokenInfo(ctx, ctx.gacha_owner, { delegate })).delegate, delegate.toBase58());
  assert.throws(() => api.verifyTreasury(ctx, ctx.fee_usdc_account, ctx.fee_owner,
    tokenInfo(ctx, ctx.fee_owner, { delegate }), true), /delegate/);
  assert.throws(() => api.verifyTreasury(ctx, ctx.gacha_usdc_account, ctx.gacha_owner,
    tokenInfo(ctx, ctx.fee_owner)), /mint, owner/);
  assert.throws(() => api.verifyTreasury(ctx, ctx.gacha_usdc_account, ctx.gacha_owner,
    tokenInfo(ctx, ctx.gacha_owner, { frozen: true })), /state/);
});

test("preflight rejects another chain and existing mismatched Config", async (t) => {
  const r = runtime(t);
  await assert.rejects(api.inspect(r.ctx, { getGenesisHash: async () => "devnet" }, r.program), /mainnet chain/);
  const info = configInfo(r.ctx); info.data.writeUInt16LE(50, 136);
  assert.throws(() => api.verifyConfig(r.ctx, info, r.program.coder.accounts), /corridor/);
  const preflight = await api.inspect(r.ctx, r.connection, r.program);
  assert.equal(preflight.fee_ata_creation_required, true); assert.equal(preflight.config, null);
});

test("atomic two-instruction transaction is durable before simulation/send and finalized state is verified", async (t) => {
  const r = runtime(t); const preflight = await api.inspect(r.ctx, r.connection, r.program);
  const expected = await api.instructions(r.ctx, r.program);
  assert.equal(expected.length, 2); assert.deepEqual([...expected[0].data], [1]);
  const result = await api.execute(r.ctx, r.connection, r.program, preflight, r.payerPath);
  assert.equal(result.status, "finalized"); assert.equal(result.network_writes, true);
  assert.equal(r.state.sent.length, 1); assert.equal(r.state.simulationCalls, 1);
  const journal = JSON.parse(fs.readFileSync(r.ctx.journalPath));
  assert.equal(journal.estimated_spend_lamports.total, 3027600); assert.equal(journal.state, "finalized");
  assert.equal(Transaction.from(r.state.sent[0]).instructions.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(r.ctx.snapshotPath)).config.fee_usdc_account, api.PINS.fee_usdc_account);
});

test("malformed payer credentials are redacted before blockhash, journal or send", async (t) => {
  const r = runtime(t);
  const preflight = await api.inspect(r.ctx, r.connection, r.program);
  fs.writeFileSync(r.payerPath, "SYNTHETIC-PAYER-MARKER-NOT-A-REAL-KEY");
  await assert.rejects(api.execute(r.ctx, r.connection, r.program, preflight, r.payerPath), (error) => {
    assert.equal(error.message, "Invalid keypair JSON");
    assert.equal(error.cause, undefined);
    assert(!error.stack.includes("SYNTHETIC"));
    return true;
  });
  assert.equal(r.state.blockhashCalls, 0);
  assert.equal(r.state.simulationCalls, 0);
  assert.equal(r.state.sent.length, 0);
  assert.equal(fs.existsSync(r.ctx.journalPath), false);
});

test("retry after transport failure uses identical signed bytes, never a second blockhash", async (t) => {
  const r = runtime(t); const preflight = await api.inspect(r.ctx, r.connection, r.program);
  r.state.failSend = true;
  await assert.rejects(api.execute(r.ctx, r.connection, r.program, preflight, r.payerPath), /transport failure/);
  r.state.failSend = false;
  await api.execute(r.ctx, r.connection, r.program, preflight); // no payer file needed to reconcile/rebroadcast
  assert.equal(r.state.blockhashCalls, 1); assert.equal(r.state.sent.length, 2);
  assert.deepEqual(r.state.sent[0], r.state.sent[1]);
});

test("unresolved expired journal blocks replacement without signing/sending", async (t) => {
  const r = runtime(t); const preflight = await api.inspect(r.ctx, r.connection, r.program);
  r.state.failSend = true;
  await assert.rejects(api.execute(r.ctx, r.connection, r.program, preflight, r.payerPath));
  r.state.height = 301;
  await assert.rejects(api.execute(r.ctx, r.connection, r.program, preflight), /expired unresolved/);
  assert.equal(r.state.sent.length, 1); assert.equal(r.state.blockhashCalls, 1);
  assert.equal(JSON.parse(fs.readFileSync(r.ctx.journalPath)).state, "expired_unresolved");
});

test("failed simulation never broadcasts and prevents automatic replacement", async (t) => {
  const r = runtime(t); const preflight = await api.inspect(r.ctx, r.connection, r.program);
  r.state.simulationError = { InstructionError: [1, { Custom: 6018 }] };
  await assert.rejects(api.execute(r.ctx, r.connection, r.program, preflight, r.payerPath), /simulation failed/);
  await assert.rejects(api.execute(r.ctx, r.connection, r.program, preflight), /reconciliation/);
  assert.equal(r.state.sent.length, 0); assert.equal(r.state.blockhashCalls, 1);
});

test("finalized journal resumes read-only; existing matching Config needs no key or new transaction", async (t) => {
  const r = runtime(t); const preflight = await api.inspect(r.ctx, r.connection, r.program);
  await api.execute(r.ctx, r.connection, r.program, preflight, r.payerPath);
  const current = await api.inspect(r.ctx, r.connection, r.program);
  const reconciled = await api.execute(r.ctx, r.connection, r.program, current);
  assert.equal(reconciled.status, "finalized"); assert.equal(reconciled.network_writes, false);
  assert.equal(r.state.sent.length, 1);
  fs.unlinkSync(r.ctx.journalPath); // test fixture only: emulate externally initialized matching Config
  const existing = await api.execute(r.ctx, r.connection, r.program, current);
  assert.equal(existing.status, "existing_config_verified"); assert.equal(existing.network_writes, false);
  assert.equal(r.state.sent.length, 1);
});

test("validly signed journal with an extra transfer is rejected", async (t) => {
  const r = runtime(t); const preflight = await api.inspect(r.ctx, r.connection, r.program);
  r.state.failSend = true;
  await assert.rejects(api.execute(r.ctx, r.connection, r.program, preflight, r.payerPath));
  const journal = JSON.parse(fs.readFileSync(r.ctx.journalPath));
  const tx = Transaction.from(Buffer.from(journal.transaction_base64, "base64"));
  tx.add(SystemProgram.transfer({ fromPubkey: r.payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  tx.sign(r.payer); journal.transaction_base64 = tx.serialize().toString("base64");
  journal.signature = anchor.utils.bytes.bs58.encode(tx.signature);
  const expected = await api.instructions(r.ctx, r.program);
  assert.throws(() => api.verifyJournal(r.ctx, journal, expected), /exactly fee-ATA/);
});

test("budget overrun fails before journal creation or sending", async (t) => {
  const r = runtime(t); const preflight = await api.inspect(r.ctx, r.connection, r.program);
  r.ctx.manifest.max_initialization_spend_lamports = 1000000;
  await assert.rejects(api.execute(r.ctx, r.connection, r.program, preflight, r.payerPath), /exceeds the budget/);
  assert.equal(fs.existsSync(r.ctx.journalPath), false); assert.equal(r.state.sent.length, 0);
});

test("CLI defaults to read-only and requires a manifest", () => {
  assert.equal(api.parseArgs(["--manifest", "release.json"]).execute, false);
  assert.throws(() => api.parseArgs([]), /Usage/);
  assert.throws(() => api.parseArgs(["--manifest", "release.json", "--execute", "--check"]), /only once/);
});
