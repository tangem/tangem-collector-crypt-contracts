// Standalone L-3 runtime regression; deliberately outside the TS test glob.
// This is an acceptance test, not the production backend/indexer implementation.
// All signers are generated in memory; every RPC call uses this fixed localhost.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const anchor = require("@coral-xyz/anchor");
const {
  Connection, Keypair, PublicKey, SystemProgram, Transaction,
  TransactionInstruction, ComputeBudgetProgram,
} = require("@solana/web3.js");
const spl = require("@solana/spl-token");

const root = path.resolve(__dirname, "..");
const rpc = "http://127.0.0.1:28391";
const options = { commitment: "confirmed", preflightCommitment: "confirmed" };
assert(process.env.AGAVE_BIN, "AGAVE_BIN is required");
assert(process.env.VAULT_SBF_PATH, "VAULT_SBF_PATH is required");
const bin = process.env.AGAVE_BIN;
const artifactPath = path.resolve(root, process.env.VAULT_SBF_PATH);
const artifact = fs.readFileSync(artifactPath);
const idlBytes = fs.readFileSync(path.join(root, "idl/tangem_gacha_vault.json"));
const idl = JSON.parse(idlBytes);
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const sourceSnapshot = {
  source_head_at_start: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  contract_source_sha256: hash(fs.readFileSync(path.join(root, "programs/tangem-gacha-vault/src/lib.rs"))),
  tracked_worktree_changes_at_start: execFileSync("git", ["status", "--porcelain", "--untracked-files=no"],
    { cwd: root, encoding: "utf8" }).trim(),
};
const programId = new PublicKey(idl.address);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const [programData] = PublicKey.findProgramAddressSync([programId.toBuffer()], loader);
const [config] = PublicKey.findProgramAddressSync([Buffer.from("config")], programId);
const admin = Keypair.generate();
const owner = Keypair.generate();
const session = Keypair.generate();
const [vault] = PublicKey.findProgramAddressSync(
  [Buffer.from("vault"), owner.publicKey.toBuffer()], programId,
);
const connection = new Connection(rpc, "confirmed");
const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(admin), options);
const program = new anchor.Program(idl, provider);
const bn = (value) => new anchor.BN(value.toString());
const MEMO = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const PRINCIPAL = 10_000_000n;
const FEE = 100_000n;
const FILLERS = 48; // Fits the 1232-byte packet and default instruction-trace limit.
const output = path.resolve(root, process.env.AUDIT_L3_OUTPUT_DIR || "target/audit-compatibility/log-reconciliation");
fs.mkdirSync(output, { recursive: true });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "tangem-audit-l3-"));
const logFd = fs.openSync(path.join(output, "validator.log"), "w");
const validator = spawn(path.join(bin, "solana-test-validator"), [
  "--ledger", path.join(temp, "ledger"), "--bind-address", "127.0.0.1",
  "--rpc-port", "28391", "--faucet-port", "29392", "--gossip-port", "34001",
  "--dynamic-port-range", "34000-34100", "--mint", admin.publicKey.toBase58(),
  "--upgradeable-program", programId.toBase58(), artifactPath, admin.publicKey.toBase58(),
], { stdio: ["ignore", logFd, logFd] });
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const checks = [];
const evidence = [];
const pass = (name) => { checks.push(name); console.log(`PASS: ${name}`); };
const memoInstruction = (text) => new TransactionInstruction({
  programId: MEMO, keys: [], data: Buffer.from(text),
});
const padded = (instructions, fillers) => [
  ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }),
  // Keep the intended top-level purchase memo before the log fillers, as in
  // the audit reproduction; only the final vault instruction follows them.
  ...instructions.slice(0, -1),
  ...Array.from({ length: fillers }, () => memoInstruction("x")),
  ...instructions.slice(-1),
];

async function send(instructions, signer, expectedError = false) {
  const lifetime = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signer.publicKey, recentBlockhash: lifetime.blockhash })
    .add(...instructions);
  tx.sign(signer);
  const raw = tx.serialize();
  assert(raw.length <= 1232, `Local test transaction exceeds packet limit: ${raw.length}`);
  // Only the deliberately failing local negative control skips preflight so its
  // failed on-chain metadata can also be inspected. Never used with external RPC.
  const signature = await connection.sendRawTransaction(raw, {
    skipPreflight: expectedError, preflightCommitment: "confirmed", maxRetries: 3,
  });
  const confirmed = await connection.confirmTransaction({ signature, ...lifetime }, "confirmed");
  assert.equal(!!confirmed.value.err, expectedError);
  let recorded;
  for (let i = 0; i < 80 && !recorded; i++) {
    recorded = await connection.getTransaction(signature, {
      commitment: "confirmed", maxSupportedTransactionVersion: 0,
    });
    if (!recorded) await delay(250);
  }
  assert(recorded?.meta, "Confirmed transaction metadata is unavailable");
  assert.equal(!!recorded.meta.err, expectedError);
  assert.equal(recorded.transaction.signatures[0], signature);
  // The recorded signed message is exactly the one whose instructions we check.
  assert.deepEqual(recorded.transaction.message.serialize(), tx.serializeMessage());
  return { signature, serialized_bytes: raw.length, recorded };
}

function outer(row, name) {
  const message = row.recorded.transaction.message;
  const found = message.instructions.flatMap((ix, index) => {
    if (!message.accountKeys[ix.programIdIndex].equals(programId)) return [];
    const decoded = program.coder.instruction.decode(ix.data, "base58");
    return decoded?.name === name ? [{ index, ix, decoded, message }] : [];
  });
  assert.equal(found.length, 1, `Expected one ${name} invocation`);
  return found[0];
}

function checkEvent(row, eventName, truncated) {
  const logs = row.recorded.meta.logMessages;
  assert(Array.isArray(logs), "Local RPC unexpectedly omitted all logs");
  assert.equal(logs.includes("Log truncated"), truncated, "Unexpected log-truncation status");
  const parsed = [...new anchor.EventParser(programId, program.coder).parseLogs(logs)];
  assert.equal(parsed.filter(event => event.name === eventName).length, truncated ? 0 : 1,
    `Unexpected ${eventName} event presence`);
  if (truncated) {
    assert(!logs.some(line => line.startsWith("Program data: ")),
      "An event payload survived despite the expected exhausted log budget");
  }
  return { event_recorded: !truncated, log_truncated: truncated };
}

function tokenDelta(row, address) {
  const index = row.recorded.transaction.message.accountKeys.findIndex(key => key.equals(address));
  assert(index >= 0, "Token account missing from signed message");
  const amount = (balances) => {
    const item = balances.find(balance => balance.accountIndex === index);
    assert(item, "Token balance metadata missing for existing account");
    return BigInt(item.uiTokenAmount.amount);
  };
  return amount(row.recorded.meta.postTokenBalances) - amount(row.recorded.meta.preTokenBalances);
}

async function main() {
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (validator.exitCode !== null) throw new Error("Local validator exited; inspect log-reconciliation/validator.log");
    try {
      const state = await connection.getMultipleAccountsInfo([
        spl.TOKEN_PROGRAM_ID, spl.ASSOCIATED_TOKEN_PROGRAM_ID, MEMO,
      ]);
      if (state.every(account => account?.executable) && await connection.getSlot("confirmed") >= 5) {
        ready = true; break;
      }
    } catch { /* Wait for genesis programs and a confirmed bank. */ }
    await delay(250);
  }
  assert(ready, "Local validator did not become ready");
  const loaded = await connection.getAccountInfo(programData, "confirmed");
  assert(loaded && loaded.owner.equals(loader) && !loaded.executable);
  assert.equal(loaded.data.readUInt32LE(0), 3);
  assert.deepEqual(loaded.data.subarray(45, 45 + artifact.length), artifact);
  assert(loaded.data.subarray(45 + artifact.length).every(byte => byte === 0));
  pass("Loaded v3 executable matches the selected artifact byte-for-byte");

  const mint = await spl.createMint(connection, admin, admin.publicKey, null, 6, undefined, options);
  const ata = (wallet) => spl.createAssociatedTokenAccount(connection, admin, mint,
    wallet, options, spl.TOKEN_PROGRAM_ID, spl.ASSOCIATED_TOKEN_PROGRAM_ID, true);
  const gacha = await ata(Keypair.generate().publicKey);
  const fee = await ata(Keypair.generate().publicKey);
  const otherGacha = await ata(Keypair.generate().publicKey);
  const thirdGacha = await ata(Keypair.generate().publicKey);
  await program.methods.initializeConfig(gacha, fee, 100, 500).accountsStrict({
    config, usdcMint: mint, admin: admin.publicKey, program: programId,
    programData, systemProgram: SystemProgram.programId,
  })
    .rpc(options);
  await program.methods.initVault(session.publicKey, bn(20_000_000), bn(100_000_000)).accountsStrict({
    vault, owner: owner.publicKey, payer: admin.publicKey, systemProgram: SystemProgram.programId,
  }).signers([owner]).rpc(options);
  const source = await ata(vault);
  await spl.mintTo(connection, admin, mint, source, admin, 50_000_000n, [], options);
  await send([SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: session.publicKey,
    lamports: 1_000_000_000 })], admin);
  const purchase = (memo, feeAmount = FEE) => program.methods.purchasePack(bn(PRINCIPAL), bn(feeAmount), memo)
    .accountsStrict({ config, vault, sessionKey: session.publicKey, usdcMint: mint,
      vaultUsdc: source, gachaUsdc: gacha, feeUsdc: fee, tokenProgram: spl.TOKEN_PROGRAM_ID }).instruction();
  const vaultState = () => program.account.vault.fetch(vault, "confirmed");
  const rawVault = async () => (await connection.getAccountInfo(vault, "confirmed")).data;
  const tokenBalances = async () => Promise.all([source, gacha, fee].map(async address =>
    (await spl.getAccount(connection, address, "confirmed")).amount));

  for (const fillers of [0, FILLERS]) {
    const memo = `local-l3-${fillers}:open`;
    const before = await vaultState();
    const row = await send(padded([memoInstruction(memo), await purchase(memo)], fillers), session);
    const invocation = outer(row, "purchasePack");
    assert.equal(invocation.decoded.data.amount.toString(), PRINCIPAL.toString());
    assert.equal(invocation.decoded.data.feeAmount.toString(), FEE.toString());
    assert.equal(invocation.decoded.data.memo, memo);
    assert(invocation.message.accountKeys[invocation.ix.accounts[2]].equals(session.publicKey));
    assert(invocation.message.isAccountSigner(invocation.ix.accounts[2]));
    const inner = row.recorded.meta.innerInstructions.find(group => group.index === invocation.index);
    assert(inner, "Purchase inner instructions are required even when logs truncate");
    const transfers = inner.instructions.map(ix => {
      assert(invocation.message.accountKeys[ix.programIdIndex].equals(spl.TOKEN_PROGRAM_ID));
      return spl.decodeTransferCheckedInstruction(new TransactionInstruction({
        programId: spl.TOKEN_PROGRAM_ID,
        keys: ix.accounts.map(index => ({ pubkey: invocation.message.accountKeys[index],
          isSigner: invocation.message.isAccountSigner(index), isWritable: invocation.message.isAccountWritable(index) })),
        data: anchor.utils.bytes.bs58.decode(ix.data),
      }));
    });
    assert.equal(transfers.length, 2);
    for (const [transfer, destination, amount] of [[transfers[0], gacha, PRINCIPAL], [transfers[1], fee, FEE]]) {
      assert(transfer.keys.source.pubkey.equals(source));
      assert(transfer.keys.mint.pubkey.equals(mint));
      assert(transfer.keys.owner.pubkey.equals(vault));
      assert(transfer.keys.destination.pubkey.equals(destination));
      assert.equal(transfer.data.amount, amount);
      assert.equal(transfer.data.decimals, 6);
    }
    assert.equal(tokenDelta(row, source), -(PRINCIPAL + FEE));
    assert.equal(tokenDelta(row, gacha), PRINCIPAL);
    assert.equal(tokenDelta(row, fee), FEE);
    const after = await vaultState();
    const priorSpend = after.dayIndex.eq(before.dayIndex) ? BigInt(before.spentToday.toString()) : 0n;
    assert.equal(BigInt(after.spentToday.toString()), priorSpend + PRINCIPAL + FEE);
    const logs = checkEvent(row, "packOpened", fillers > 0);
    evidence.push({ kind: "purchase", fillers, signature: row.signature, serialized_bytes: row.serialized_bytes,
      ...logs, principal: PRINCIPAL.toString(), fee: FEE.toString(), memo,
      charged_total: (PRINCIPAL + FEE).toString(), inner_transfers: transfers.length });
    pass(`Purchase with ${fillers} filler memos: signed data, transfers, balances and caps verified; event ${logs.event_recorded ? "present" : "absent"}`);
  }

  // A missing event cannot distinguish success from failure. The success bit
  // and execution effects must be checked before recording or crediting payment.
  const beforeFailedTokens = await tokenBalances();
  const beforeFailedVault = await rawVault();
  const failedMemo = "local-l3-failure:open";
  const failed = await send(padded([memoInstruction(failedMemo), await purchase(failedMemo, 0n)], FILLERS), session, true);
  assert.equal(failed.recorded.meta.err.InstructionError[1].Custom,
    idl.errors.find(error => error.name === "FeeBelowMinimum").code);
  assert.deepEqual(await tokenBalances(), beforeFailedTokens);
  assert.deepEqual(await rawVault(), beforeFailedVault);
  assert(!(failed.recorded.meta.logMessages || []).some(line => line.startsWith("Program data: ")));
  evidence.push({ kind: "failed_purchase", signature: failed.signature, error: failed.recorded.meta.err,
    balances_unchanged: true, vault_unchanged: true });
  pass("Failed purchase is rejected by transaction status and has no balance/cap changes, despite absent events");

  for (const [fillers, destination] of [[0, otherGacha], [FILLERS, thirdGacha]]) {
    const before = await program.account.config.fetch(config, "confirmed");
    const vaultBefore = await rawVault();
    const update = await program.methods.updateConfig(null, destination, null, null, null, null)
      .accountsStrict({ config, admin: admin.publicKey }).instruction();
    const row = await send(padded([update], fillers), admin);
    const invocation = outer(row, "updateConfig");
    assert(invocation.decoded.data.gachaUsdcAccount.equals(destination));
    assert(invocation.message.accountKeys[invocation.ix.accounts[1]].equals(admin.publicKey));
    assert(invocation.message.isAccountSigner(invocation.ix.accounts[1]));
    const after = await program.account.config.fetch(config, "confirmed");
    assert(after.gachaUsdcAccount.equals(destination));
    for (const field of ["admin", "usdcMint", "feeUsdcAccount"]) assert(after[field].equals(before[field]));
    for (const field of ["minFeeBps", "maxFeeBps", "paused"]) assert.equal(after[field], before[field]);
    assert.deepEqual(await rawVault(), vaultBefore);
    const logs = checkEvent(row, "configUpdated", fillers > 0);
    evidence.push({ kind: "config_update", fillers, signature: row.signature,
      serialized_bytes: row.serialized_bytes, ...logs, new_treasury: destination.toBase58(), state_verified: true });
    pass(`Config update with ${fillers} filler memos: signed arguments and actual state verified; event ${logs.event_recorded ? "present" : "absent"}`);
  }
  fs.writeFileSync(path.join(output, "report.json"), JSON.stringify({
    checked_at: new Date().toISOString(), scope: "isolated localhost only; no external chain transactions",
    program_id: programId.toBase58(), artifact_sha256: hash(artifact), artifact_bytes: artifact.length,
    idl_sha256: hash(idlBytes), ...sourceSnapshot,
    checks, evidence,
    production_backend_verified: false,
  }, null, 2) + "\n");
}
main().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(async () => {
    if (validator.exitCode === null) {
      const stopped = once(validator, "exit");
      validator.kill("SIGTERM");
      const timeout = setTimeout(() => validator.kill("SIGKILL"), 10_000);
      await stopped;
      clearTimeout(timeout);
    }
    fs.closeSync(logFd);
    fs.rmSync(temp, { recursive: true, force: true });
    process.exit(process.exitCode || 0); // Stop reconnect timers after the local validator exits.
  });
