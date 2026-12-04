// Standalone legacy-client upgrade rehearsal; intentionally outside the TS test glob.
// Every signer is generated locally and every RPC/CLI call uses this fixed
// localhost URL. No deployment key, external RPC or existing ledger is used.
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile, execFileSync, spawn } = require("child_process");
const { once } = require("events");
const { promisify } = require("util");
const anchor = require("@coral-xyz/anchor");
const {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} = require("@solana/web3.js");
const spl = require("@solana/spl-token");

const run = promisify(execFile);
const root = path.resolve(__dirname, "..");
const rpc = "http://127.0.0.1:28291";
const options = { commitment: "confirmed", preflightCommitment: "confirmed" };
const bin = process.env.AGAVE_BIN;
assert(bin, "AGAVE_BIN is required");
assert(process.env.VAULT_SBF_PATH, "VAULT_SBF_PATH is required");
const oldArtifact = path.resolve(
  root,
  process.env.OLD_VAULT_SBF_PATH ||
    "target/mainnet-2026-11-06/source/target/deploy-v3/tangem_gacha_vault.so",
);
const newArtifact = path.resolve(root, process.env.VAULT_SBF_PATH);
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const oldBytes = fs.readFileSync(oldArtifact);
const newBytes = fs.readFileSync(newArtifact);
assert.equal(
  hash(oldBytes),
  "559d8685db96352f7aa6e9e09afd66bc3e10cfbec7c5e8435aa18060f7098955",
  "The rehearsal must start with the actual historical mainnet executable",
);
assert.notEqual(
  hash(newBytes),
  hash(oldBytes),
  "The candidate must differ from the historical executable",
);
const oldIdl = JSON.parse(
  execFileSync(
    "git",
    [
      "show",
      "8af87fbde9fb4b3690a65cf71e911f153e40c39f:idl/tangem_gacha_vault.json",
    ],
    { cwd: root, encoding: "utf8" },
  ),
);
const candidateIdl = JSON.parse(
  fs.readFileSync(path.join(root, "idl/tangem_gacha_vault.json")),
);
assert.equal(
  oldIdl.address,
  candidateIdl.address,
  "Upgrade must preserve the mainnet program ID",
);
const programId = new PublicKey(oldIdl.address);
const [config] = PublicKey.findProgramAddressSync(
  [Buffer.from("config")],
  programId,
);
const [programData] = PublicKey.findProgramAddressSync(
  [programId.toBuffer()],
  new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
);
const output = path.resolve(root, process.env.AUDIT_UPGRADE_OUTPUT_DIR || "target/audit-compatibility/upgrade-rehearsal");
fs.mkdirSync(output, { recursive: true });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "tangem-audit-upgrade-"));
const admin = Keypair.generate();
const newAdmin = Keypair.generate();
const owner = Keypair.generate();
const session = Keypair.generate();
const buffer = Keypair.generate();
const adminFile = path.join(temp, "local-admin.json");
const bufferFile = path.join(temp, "local-buffer.json");
for (const [file, signer] of [
  [adminFile, admin],
  [bufferFile, buffer],
]) {
  fs.writeFileSync(file, JSON.stringify([...signer.secretKey]), {
    mode: 0o600,
    flag: "wx",
  });
}
const connection = new Connection(rpc, "confirmed");
const provider = new anchor.AnchorProvider(
  connection,
  new anchor.Wallet(admin),
  options,
);
const oldProgram = new anchor.Program(oldIdl, provider);
const candidate = new anchor.Program(candidateIdl, provider);
const bn = (number) => new anchor.BN(number.toString());
const [vault] = PublicKey.findProgramAddressSync(
  [Buffer.from("vault"), owner.publicKey.toBuffer()],
  programId,
);
const logFd = fs.openSync(path.join(output, "validator.log"), "w");
const validator = spawn(
  path.join(bin, "solana-test-validator"),
  [
    "--ledger",
    path.join(temp, "ledger"),
    "--bind-address",
    "127.0.0.1",
    "--rpc-port",
    "28291",
    "--faucet-port",
    "29292",
    "--gossip-port",
    "32001",
    "--dynamic-port-range",
    "32000-32100",
    "--mint",
    admin.publicKey.toBase58(),
    "--upgradeable-program",
    programId.toBase58(),
    oldArtifact,
    admin.publicKey.toBase58(),
  ],
  { stdio: ["ignore", logFd, logFd] },
);
const checks = [];
const passed = (check) => {
  checks.push(check);
  console.log(`PASS: ${check}`);
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function rejected(action, expected) {
  await assert.rejects(action, (error) => {
    assert(String(error).includes(expected), String(error));
    return true;
  });
}
async function binaryMatches(expected) {
  const account = await connection.getAccountInfo(programData, "confirmed");
  assert(account, "ProgramData must exist");
  assert.equal(account.data.readUInt32LE(0), 3);
  assert.equal(account.data[12], 1);
  assert.equal(
    new PublicKey(account.data.subarray(13, 45)).toBase58(),
    admin.publicKey.toBase58(),
  );
  const executable = account.data.subarray(45);
  assert.deepEqual(executable.subarray(0, expected.length), expected);
  assert(executable.subarray(expected.length).every((byte) => byte === 0));
  return {
    slot: Number(account.data.readBigUInt64LE(4)),
    allocation: executable.length,
  };
}
async function main() {
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (validator.exitCode !== null)
      throw new Error(
        "Local validator exited; inspect upgrade-rehearsal/validator.log",
      );
    try {
      const health = await fetch(rpc, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
        signal: AbortSignal.timeout(500),
      });
      if ((await health.json()).result === "ok") {
        const programs = await connection.getMultipleAccountsInfo([
          spl.TOKEN_PROGRAM_ID,
          spl.ASSOCIATED_TOKEN_PROGRAM_ID,
        ]);
        if (
          programs.every((account) => account?.executable) &&
          (await connection.getSlot("confirmed")) >= 5
        ) {
          ready = true;
          break;
        }
      }
    } catch {
      /* Wait for genesis programs and a confirmed bank. */
    }
    await delay(250);
  }
  assert(ready, "Local validator did not become ready");
  const beforeProgram = await binaryMatches(oldBytes);
  const mint = await spl.createMint(
    connection,
    admin,
    admin.publicKey,
    null,
    6,
    undefined,
    options,
  );
  const gacha = await spl.createAssociatedTokenAccount(
    connection,
    admin,
    mint,
    Keypair.generate().publicKey,
    options,
  );
  const fee = await spl.createAssociatedTokenAccount(
    connection,
    admin,
    mint,
    Keypair.generate().publicKey,
    options,
  );
  // The old setter accepts equal treasuries. Actually exercise that old code
  // rather than fabricating a post-upgrade account image.
  await oldProgram.methods
    .initializeConfig(gacha, gacha, 100, 500)
    .accountsStrict({
      config,
      usdcMint: mint,
      admin: admin.publicKey,
      program: programId,
      programData,
      systemProgram: SystemProgram.programId,
    })
    .rpc(options);
  await oldProgram.methods
    .initVault(session.publicKey, bn(100_000_000), bn(200_000_000))
    .accountsStrict({
      vault,
      owner: owner.publicKey,
      payer: admin.publicKey,
      systemProgram: SystemProgram.programId,
    })
    .signers([owner])
    .rpc(options);
  const vaultToken = await spl.createAssociatedTokenAccount(
    connection,
    admin,
    mint,
    vault,
    options,
    spl.TOKEN_PROGRAM_ID,
    spl.ASSOCIATED_TOKEN_PROGRAM_ID,
    true,
  );
  const ownerToken = await spl.createAssociatedTokenAccount(
    connection,
    admin,
    mint,
    owner.publicKey,
    options,
  );
  await spl.mintTo(
    connection,
    admin,
    mint,
    vaultToken,
    admin,
    100_000_000n,
    [],
    options,
  );
  let activeSession = session;
  const purchase = (program, feeAccount, memo) =>
    program.methods
      .purchasePack(bn(1_000_000), bn(10_000), memo)
      .accountsStrict({
        config,
        vault,
        sessionKey: activeSession.publicKey,
        usdcMint: mint,
        vaultUsdc: vaultToken,
        gachaUsdc: gacha,
        feeUsdc: feeAccount,
        tokenProgram: spl.TOKEN_PROGRAM_ID,
      })
      .signers([activeSession])
      .rpc(options);
  await purchase(oldProgram, gacha, "before-audit-upgrade:open");
  assert.equal(
    (await spl.getAccount(connection, gacha, "confirmed")).amount,
    1_010_000n,
  );
  assert.equal(
    (await oldProgram.account.vault.fetch(vault)).spentToday.toString(),
    "1010000",
  );
  const observed = [config, vault, vaultToken, gacha, fee, ownerToken];
  const before = await connection.getMultipleAccountsInfo(
    observed,
    "confirmed",
  );
  assert.equal(before[0].data.length, 174);
  assert.equal(before[1].data.length, 137);
  passed(
    "Historical mainnet executable accepted a shared treasury and created/funded/spent from real Config174/Vault137 accounts",
  );

  // Allow the local CLI to extend ProgramData if the reviewed candidate has
  // grown; every payer/authority/buffer here is a disposable local signer.
  const result = await run(
    path.join(bin, "solana"),
    [
      "--url",
      rpc,
      "--commitment",
      "confirmed",
      "--keypair",
      adminFile,
      "program",
      "deploy",
      newArtifact,
      "--program-id",
      programId.toBase58(),
      "--upgrade-authority",
      adminFile,
      "--fee-payer",
      adminFile,
      "--buffer",
      bufferFile,
      "--use-tpu-client",
      "--max-sign-attempts",
      "3",
      "--with-compute-unit-price",
      "0",
    ],
    { maxBuffer: 2_000_000 },
  );
  fs.writeFileSync(
    path.join(output, "upgrade-cli.log"),
    result.stdout + result.stderr,
  );
  const afterProgram = await binaryMatches(newBytes);
  for (
    let attempt = 0;
    (await connection.getSlot("confirmed")) <= afterProgram.slot;
    attempt++
  ) {
    assert(attempt < 80, "Updated code did not become visible in a later bank");
    await delay(250);
  }
  assert.deepEqual(
    await connection.getMultipleAccountsInfo(observed, "confirmed"),
    before,
  );
  assert.equal(
    await connection.getAccountInfo(buffer.publicKey, "confirmed"),
    null,
  );
  passed(
    "Actual same-ID loader upgrade preserved every Config/Vault/ATA byte and lamport; exact candidate bytes and zero tail verified, buffer closed",
  );
  // Every retained entrypoint below is built with the unchanged deployed IDL.
  // The shared-treasury behavior is deliberately retained after deferring I-3.
  await purchase(oldProgram, gacha, "after-audit-upgrade:open");
  assert.equal((await spl.getAccount(connection, gacha, "confirmed")).amount, 2_020_000n);
  passed("Historical purchase wire remains accepted after upgrade, including the deferred shared-treasury case");

  const vaultBeforeUpdate = await oldProgram.account.vault.fetch(vault);
  const replacement = Keypair.generate();
  const oldUpdateIx = await oldProgram.methods
    .updateVault(replacement.publicKey, bn(50_000_000), bn(150_000_000))
    .accountsStrict({ vault, owner: owner.publicKey }).instruction();
  assert.equal(oldUpdateIx.data.length, 8 + 33 + 9 + 9);
  assert.equal(oldUpdateIx.keys.length, 2);
  const updateSig = await provider.sendAndConfirm(new Transaction().add(oldUpdateIx), [owner], options);
  const vaultAfterUpdate = await oldProgram.account.vault.fetch(vault);
  assert(vaultAfterUpdate.sessionKey.equals(replacement.publicKey));
  assert.equal(vaultAfterUpdate.perSpinCap.toString(), "50000000");
  assert.equal(vaultAfterUpdate.dailyCap.toString(), "150000000");
  assert.equal(vaultAfterUpdate.spentToday.toString(), vaultBeforeUpdate.spentToday.toString());
  assert.equal(vaultAfterUpdate.dayIndex.toString(), vaultBeforeUpdate.dayIndex.toString());
  assert.deepEqual(vaultAfterUpdate.reserved, vaultBeforeUpdate.reserved);
  let updateReceipt;
  for (let attempt = 0; attempt < 40 && !updateReceipt; attempt++) {
    updateReceipt = await connection.getTransaction(updateSig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (!updateReceipt) await delay(250);
  }
  assert(updateReceipt && updateReceipt.meta.err === null);
  // The old Anchor decoder ignores the additive VaultUpdated event while
  // continuing to recognize the unchanged SessionKeyRotated event.
  const oldEvents = [...new anchor.EventParser(programId, oldProgram.coder).parseLogs(updateReceipt.meta.logMessages || [])];
  assert.deepEqual(oldEvents.map(event => event.name), ["sessionKeyRotated"]);
  const newEvents = [...new anchor.EventParser(programId, candidate.coder).parseLogs(updateReceipt.meta.logMessages || [])];
  assert.deepEqual(newEvents.map(event => event.name), ["sessionKeyRotated", "vaultUpdated"]);
  passed("Historical three-argument update_vault rotates the key and changes caps, preserves reserve/spending, and remains readable by the old event decoder");
  await rejected(purchase(oldProgram, gacha, "revoked-key-after-upgrade:open"), "ConstraintHasOne");
  activeSession = replacement;

  const update = (
    authority,
    nextAdmin,
    gachaAccount,
    feeAccount,
    min,
    max,
    paused,
  ) =>
    oldProgram.methods
      .updateConfig(nextAdmin, gachaAccount, feeAccount, min, max, paused)
      .accountsStrict({ config, admin: authority.publicKey })
      .signers(authority === admin ? [] : [authority])
      .rpc(options);
  await update(admin, null, null, null, null, null, true);
  await update(admin, null, null, null, 50, 400, null);
  await update(admin, newAdmin.publicKey, null, null, null, null, null);
  const broken = await candidate.account.config.fetch(config);
  assert(
    broken.paused &&
      broken.gachaUsdcAccount.equals(gacha) &&
      broken.feeUsdcAccount.equals(gacha),
  );
  assert(broken.admin.equals(newAdmin.publicKey));
  assert.equal(broken.minFeeBps, 50);
  assert.equal(broken.maxFeeBps, 400);
  await rejected(
    update(admin, null, null, null, null, null, false),
    "ConstraintHasOne",
  );
  passed(
    "Historical admin wire supports pause, fee-only change and actual admin handover without extra accounts; former admin is rejected",
  );

  // Owner recovery uses the historical client and remains independent of the
  // treasury configuration and purchase pause under the candidate executable.
  await oldProgram.methods
    .withdrawToken(bn(2_000_000))
    .accountsStrict({
      vault,
      owner: owner.publicKey,
      source: vaultToken,
      mint,
      destination: ownerToken,
      tokenProgram: spl.TOKEN_PROGRAM_ID,
    })
    .signers([owner])
    .rpc(options);
  assert.equal(
    (await spl.getAccount(connection, ownerToken, "confirmed")).amount,
    2_000_000n,
  );
  await provider.sendAndConfirm(
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: admin.publicKey,
        toPubkey: vault,
        lamports: 100_000,
      }),
    ),
    [],
    options,
  );
  await oldProgram.methods
    .withdrawSol(bn(100_000))
    .accountsStrict({
      vault,
      owner: owner.publicKey,
      recipient: admin.publicKey,
    })
    .signers([owner])
    .rpc(options);
  assert.equal(
    (await connection.getAccountInfo(vault, "confirmed")).lamports,
    before[1].lamports,
  );
  assert.equal(
    (await connection.getAccountInfo(vaultToken, "confirmed")).lamports,
    before[2].lamports,
  );
  passed(
    "Historical owner token/SOL withdrawals still work while purchases are paused and treasuries alias; rent floors remain intact",
  );

  await update(newAdmin, null, gacha, fee, null, null, false);
  // Passing existing treasury values again must not require extra accounts.
  await update(newAdmin, null, gacha, fee, null, null, null);
  await purchase(oldProgram, fee, "after-admin-repair:open");
  assert.equal(
    (await spl.getAccount(connection, vaultToken, "confirmed")).amount,
    94_970_000n,
  );
  assert.equal(
    (await spl.getAccount(connection, fee, "confirmed")).amount,
    10_000n,
  );
  assert.equal(
    (await candidate.account.vault.fetch(vault)).spentToday.toString(),
    "3030000",
  );
  passed(
    "Historical admin wire changes and reaffirms treasury addresses without extras; rotated session purchases with the original wire and preserves prior spending",
  );
  const report = {
    checked_at: new Date().toISOString(),
    scope: "isolated localhost only; no external chain transactions",
    source_head: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
    contract_source_sha256: hash(
      fs.readFileSync(
        path.join(root, "programs/tangem-gacha-vault/src/lib.rs"),
      ),
    ),
    candidate_idl_sha256: hash(
      fs.readFileSync(path.join(root, "idl/tangem_gacha_vault.json")),
    ),
    tracked_worktree_changes: execFileSync(
      "git",
      ["status", "--porcelain", "--untracked-files=no"],
      {
        cwd: root,
        encoding: "utf8",
      },
    ).trim(),
    program_id: programId.toBase58(),
    old_artifact_sha256: hash(oldBytes),
    new_artifact_sha256: hash(newBytes),
    old_code_bytes: oldBytes.length,
    new_code_bytes: newBytes.length,
    before_program: beforeProgram,
    after_program: afterProgram,
    checks,
  };
  fs.writeFileSync(
    path.join(output, "report.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
}
main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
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
    process.exit(process.exitCode || 0); // Stop reconnect timers after the isolated validator exits.
  });
