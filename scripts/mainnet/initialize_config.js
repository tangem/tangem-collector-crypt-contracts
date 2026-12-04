// One mainnet Day 1 release: verify exact deployment, then atomically create
// Tangem's USDC ATA and initialize Config. No purchases, updates or migrations.
// Default: --check (no key-file reads or network writes).
// node initialize_config.js --manifest release.json --execute --payer key.json
// Freeze the manifest once signing starts. Never delete a journal to retry.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const anchor = require("@coral-xyz/anchor");
const {
  Connection, PublicKey, SystemProgram, Transaction, VersionedTransaction,
} = require("@solana/web3.js");
const {
  TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync, unpackAccount, unpackMint,
} = require("@solana/spl-token");
const { parseKeypairJson } = require("../audit/keypair_json");

const GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const RPC = "https://api.mainnet-beta.solana.com";
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const PINS = Object.freeze({
  admin: "CfzgiAsor8k46oAr1zLybapCbAK44892DYxBJUerNX31",
  payer: "CfzgiAsor8k46oAr1zLybapCbAK44892DYxBJUerNX31",
  upgrade_authority: "CfzgiAsor8k46oAr1zLybapCbAK44892DYxBJUerNX31",
  usdc_mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  gacha_owner: "GachaNgyXTU3zFogQ8Z5jR2BLXs8215X2AtEH18VxJq3",
  gacha_usdc_account: "D9CEogjHA6CpS12F8St9zpSco7pQKJB5uR1RqDsuzQZk",
  fee_owner: "DxwnCKZohmE4A4GxkEWhg9mmr4wZcS4ex1hpkx6XW6t8",
  fee_usdc_account: "F8Svzbz9geNzLYEo6dtyEYhXwTkKT6auJcpC4Nx5aGAB",
});
const INSTRUCTIONS = [
  "initialize_config", "update_config", "init_vault", "update_vault",
  "purchase_pack", "withdraw_token", "withdraw_sol",
];
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const pk = (value) => value ? value.toBase58() : null;
const assert = (condition, message) => { if (!condition) throw new Error(message); };

// File and containing directory are fsynced before any signed bytes are sent.
function save(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
  const directory = fs.openSync(path.dirname(file), "r");
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}

function loadContext(manifestPath) {
  const manifestBytes = fs.readFileSync(manifestPath);
  const m = JSON.parse(manifestBytes);
  assert(m.version === 1 && m.rpc === RPC && m.genesis_hash === GENESIS,
    "Manifest must pin the supported mainnet RPC and full genesis hash");
  for (const [field, value] of Object.entries(PINS))
    assert(m[field] === value, `Unapproved manifest ${field}`);
  assert(m.min_fee_bps === 100 && m.max_fee_bps === 500 && m.paused === false,
    "Manifest must pin the agreed 100-500 bps, unpaused test configuration");
  assert(typeof m.program_id === "string" && ![
    "FKWs2cd5E9Fi8t2Gqbq6SkgekL4MJwZgkRMrGFcPGVvt",
    "29agFEruMu2jedVwnDgKPuq7ejmTiB7sEqzdhufQQS9u",
  ].includes(m.program_id), "Mainnet requires a new program identity");
  const programId = new PublicKey(m.program_id);
  const [config, configBump] = PublicKey.findProgramAddressSync([Buffer.from("config")], programId);
  const [programData] = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER);
  assert(m.config === pk(config) && m.program_data === pk(programData),
    "Manifest Config/ProgramData derivations differ");
  assert(Number.isSafeInteger(m.artifact?.bytes) && m.artifact.bytes > 64 &&
    m.artifact.bytes <= 400000 && m.artifact.allocated_code_bytes === 400000 &&
    /^[a-f0-9]{64}$/.test(m.artifact.sha256), "Invalid artifact pin/allocation");
  assert(/^[a-f0-9]{64}$/.test(m.idl?.sha256), "IDL SHA-256 is required");
  assert(Number.isSafeInteger(m.max_initialization_spend_lamports) &&
    m.max_initialization_spend_lamports > 0 && m.max_initialization_spend_lamports <= 10000000,
    "Initialization budget must be explicitly pinned and at most 0.01 SOL");
  const base = path.dirname(path.resolve(manifestPath));
  for (const value of [m.artifact.path, m.idl.path, m.journal_directory])
    assert(typeof value === "string" && value.length > 0, "Artifact, IDL and journal paths are required");
  const artifact = fs.readFileSync(path.resolve(base, m.artifact.path));
  assert(artifact.length === m.artifact.bytes && sha256(artifact) === m.artifact.sha256,
    "Local artifact does not match the manifest");
  assert(artifact.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
    artifact[4] === 2 && artifact[5] === 1 && artifact.readUInt32LE(48) === 3,
    "Expected little-endian ELF64 sBPF v3 artifact");
  const idlBytes = fs.readFileSync(path.resolve(base, m.idl.path));
  assert(sha256(idlBytes) === m.idl.sha256, "IDL does not match the manifest");
  const idl = JSON.parse(idlBytes);
  assert(idl.address === pk(programId) && idl.instructions.length === 7 &&
    INSTRUCTIONS.every((name) => idl.instructions.some((ix) => ix.name === name)),
    "Expected seven-instruction IDL for this program");
  const keys = Object.fromEntries(Object.entries(PINS).map(([name, value]) => [name, new PublicKey(value)]));
  for (const [address, owner] of [[keys.gacha_usdc_account, keys.gacha_owner], [keys.fee_usdc_account, keys.fee_owner]])
    assert(getAssociatedTokenAddressSync(keys.usdc_mint, owner).equals(address), "Pinned ATA derivation differs");
  const directory = path.resolve(base, m.journal_directory);
  return {
    manifest: m, manifestSha: sha256(manifestBytes), artifact, idl,
    programId, config, configBump, programData, ...keys,
    directory, journalPath: path.join(directory, "initialize-config.transaction.json"),
    snapshotPath: path.join(directory, "config.finalized.json"),
    preflightPath: path.join(directory, "config.preflight.json"),
    lockPath: path.join(directory, "initialize-config.lock"),
  };
}

function verifyProgram(ctx, programInfo, dataInfo) {
  assert(programInfo && programInfo.owner.equals(LOADER) && programInfo.executable &&
    programInfo.data.length === 36 && programInfo.data.readUInt32LE(0) === 2 &&
    new PublicKey(programInfo.data.subarray(4, 36)).equals(ctx.programData),
    "Expected deployed upgradeable Program and canonical ProgramData are absent or differ");
  assert(dataInfo && dataInfo.owner.equals(LOADER) && !dataInfo.executable &&
    dataInfo.data.length === ctx.manifest.artifact.allocated_code_bytes + 45 &&
    dataInfo.data.readUInt32LE(0) === 3 && dataInfo.data[12] === 1 &&
    new PublicKey(dataInfo.data.subarray(13, 45)).equals(ctx.upgrade_authority),
    "ProgramData state, allocation or upgrade authority differs");
  const executable = dataInfo.data.subarray(45);
  assert(executable.subarray(0, ctx.artifact.length).equals(ctx.artifact) &&
    executable.subarray(ctx.artifact.length).every((byte) => byte === 0),
    "On-chain executable or zero tail differs from the selected artifact");
  return {
    address: pk(ctx.programId), program_data: pk(ctx.programData),
    upgrade_authority: pk(ctx.upgrade_authority),
    last_deploy_slot: dataInfo.data.readBigUInt64LE(4).toString(),
    artifact_sha256: ctx.manifest.artifact.sha256, artifact_bytes: ctx.artifact.length,
    allocated_code_bytes: executable.length, trailing_bytes_are_zero: true,
  };
}

function verifyTreasury(ctx, address, owner, info, feeAccount = false) {
  assert(info && info.owner.equals(TOKEN_PROGRAM_ID) && !info.executable && info.data.length === 165,
    `Missing or invalid legacy SPL treasury: ${pk(address)}`);
  const account = unpackAccount(address, info, TOKEN_PROGRAM_ID);
  assert(account.mint.equals(ctx.usdc_mint) && account.owner.equals(owner) &&
    account.isInitialized && !account.isFrozen && !account.isNative &&
    getAssociatedTokenAddressSync(ctx.usdc_mint, owner).equals(address),
    `Treasury mint, owner, state or canonical ATA differs: ${pk(address)}`);
  if (feeAccount)
    assert(account.delegate === null && account.closeAuthority === null,
      "Tangem fee ATA has an unexpected delegate or close authority");
  // CC's receiving treasury has a legitimate buyback delegate; report it.
  return { address: pk(address), mint: pk(account.mint), authority: pk(account.owner),
    amount: account.amount.toString(), delegate: pk(account.delegate),
    close_authority: pk(account.closeAuthority), initialized: true, frozen: false };
}

function verifyConfig(ctx, info, coder) {
  if (!info) return null;
  assert(info.owner.equals(ctx.programId) && !info.executable && info.data.length === 174,
    "Existing Config has the wrong owner or layout; no overwrite is allowed");
  const c = coder.decode("config", info.data);
  for (const [field, expected] of Object.entries({ admin: ctx.admin, usdcMint: ctx.usdc_mint,
    gachaUsdcAccount: ctx.gacha_usdc_account, feeUsdcAccount: ctx.fee_usdc_account }))
    assert(c[field].equals(expected), `Existing Config ${field} differs`);
  assert(c.minFeeBps === 100 && c.maxFeeBps === 500 && c.paused === false &&
    c.bump === ctx.configBump && info.data[140] === 0 && info.data.subarray(142).every((b) => b === 0),
    "Existing Config corridor, pause, bump or reserved bytes differ");
  return { address: pk(ctx.config), admin: pk(c.admin), usdc_mint: pk(c.usdcMint),
    gacha_usdc_account: pk(c.gachaUsdcAccount), fee_usdc_account: pk(c.feeUsdcAccount),
    min_fee_bps: c.minFeeBps, max_fee_bps: c.maxFeeBps, paused: c.paused, bump: c.bump,
    reserved_are_zero: true, data_bytes: info.data.length,
    data_base64: info.data.toString("base64"), lamports: info.lamports };
}

async function inspect(ctx, connection, program, minContextSlot) {
  assert(await connection.getGenesisHash() === GENESIS, "RPC is not the expected mainnet chain");
  const r = await connection.getMultipleAccountsInfoAndContext([
    ctx.programId, ctx.programData, ctx.config, ctx.usdc_mint,
    ctx.gacha_usdc_account, ctx.fee_usdc_account, ctx.admin, ctx.fee_owner,
  ], { commitment: "finalized", ...(minContextSlot ? { minContextSlot } : {}) });
  const [programInfo, dataInfo, configInfo, mintInfo, gachaInfo, feeInfo, adminInfo, feeOwnerInfo] = r.value;
  const deployment = verifyProgram(ctx, programInfo, dataInfo);
  assert(BigInt(r.context.slot) > BigInt(deployment.last_deploy_slot),
    "Wait for a finalized bank after the deployment slot before initialization");
  assert(mintInfo && mintInfo.owner.equals(TOKEN_PROGRAM_ID) && !mintInfo.executable && mintInfo.data.length === 82,
    "Expected native legacy SPL USDC mint is absent");
  const mint = unpackMint(ctx.usdc_mint, mintInfo, TOKEN_PROGRAM_ID);
  assert(mint.isInitialized && mint.decimals === 6, "Unexpected USDC mint state/decimals");
  assert(adminInfo && adminInfo.owner.equals(SystemProgram.programId) && !adminInfo.executable && adminInfo.data.length === 0,
    "Expected payer/admin is not a plain system wallet");
  if (feeOwnerInfo)
    assert(feeOwnerInfo.owner.equals(SystemProgram.programId) && !feeOwnerInfo.executable && feeOwnerInfo.data.length === 0,
      "Tangem wallet is not the expected plain system wallet");
  const config = verifyConfig(ctx, configInfo, program.coder.accounts);
  const fee = feeInfo ? verifyTreasury(ctx, ctx.fee_usdc_account, ctx.fee_owner, feeInfo, true) : null;
  assert(!config || fee, "Config exists but its fee ATA is absent; investigate, no automatic repair");
  return { observed_at: new Date().toISOString(), rpc: ctx.manifest.rpc, genesis: GENESIS,
    commitment: "finalized", read_slot: r.context.slot, manifest_sha256: ctx.manifestSha,
    program: deployment,
    mint: { address: pk(ctx.usdc_mint), program_owner: pk(mintInfo.owner), decimals: mint.decimals,
      mint_authority: pk(mint.mintAuthority), freeze_authority: pk(mint.freezeAuthority) },
    gacha_usdc: verifyTreasury(ctx, ctx.gacha_usdc_account, ctx.gacha_owner, gachaInfo),
    fee_usdc: fee, fee_ata_creation_required: !fee,
    admin: { address: pk(ctx.admin), lamports: adminInfo.lamports }, config };
}

async function instructions(ctx, program) {
  return [createAssociatedTokenAccountIdempotentInstruction(
    ctx.payer, ctx.fee_usdc_account, ctx.fee_owner, ctx.usdc_mint,
    TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  ), await program.methods.initializeConfig(ctx.gacha_usdc_account, ctx.fee_usdc_account, 100, 500)
    .accountsStrict({ config: ctx.config, usdcMint: ctx.usdc_mint, admin: ctx.admin,
      program: ctx.programId, programData: ctx.programData, systemProgram: SystemProgram.programId })
    .instruction()];
}

function verifyJournal(ctx, journal, expectedInstructions) {
  assert(journal.version === 1 && journal.manifest_sha256 === ctx.manifestSha &&
    journal.rpc === ctx.manifest.rpc && journal.program === pk(ctx.programId) &&
    journal.config === pk(ctx.config) && journal.artifact_sha256 === ctx.manifest.artifact.sha256 &&
    Number.isSafeInteger(journal.last_valid_block_height) && journal.last_valid_block_height > 0,
    "Journal does not match the frozen manifest/deployment");
  const raw = Buffer.from(journal.transaction_base64, "base64");
  const tx = Transaction.from(raw);
  assert(tx.feePayer.equals(ctx.payer) && tx.recentBlockhash === journal.blockhash &&
    tx.signatures.length === 1 && tx.verifySignatures() &&
    anchor.utils.bytes.bs58.encode(tx.signature) === journal.signature,
    "Journal signature, payer or lifetime differs");
  const expected = new Transaction({ feePayer: ctx.payer, recentBlockhash: journal.blockhash }).add(...expectedInstructions);
  assert(tx.serializeMessage().equals(expected.serializeMessage()),
    "Journal is not exactly fee-ATA creation plus Config initialization");
  return raw;
}

async function finish(ctx, connection, program, journal, status) {
  const snapshot = await inspect(ctx, connection, program, status.slot);
  assert(snapshot.config && snapshot.fee_usdc, "Finalized initialization is missing Config or fee ATA");
  save(ctx.snapshotPath, { ...snapshot, signature: journal.signature, status: "finalized" });
  save(ctx.journalPath, { ...journal, state: "finalized", finalized_slot: status.slot });
  return { status: "finalized", signature: journal.signature, snapshot: ctx.snapshotPath, journal: ctx.journalPath };
}

async function execute(ctx, connection, program, preflight, payerPath) {
  const expected = await instructions(ctx, program);
  let journal;
  let alreadyLanded = false;
  if (fs.existsSync(ctx.journalPath)) {
    journal = JSON.parse(fs.readFileSync(ctx.journalPath, "utf8"));
    verifyJournal(ctx, journal, expected);
    const { value: [status] } = await connection.getSignatureStatuses([journal.signature], { searchTransactionHistory: true });
    if (status?.err) {
      save(ctx.journalPath, { ...journal, state: "failed_on_chain", error: status.err, observed_slot: status.slot });
      throw new Error(`Prior initialization failed: ${JSON.stringify(status.err)}; investigate the journal`);
    }
    if (status?.confirmationStatus === "finalized")
      return { ...await finish(ctx, connection, program, journal, status), network_writes: false };
    alreadyLanded = !!status;
    assert(!["simulation_failed", "failed_on_chain", "expired_unresolved", "finalized"].includes(journal.state),
      "Prior journal requires reconciliation; no replacement initialization is allowed");
    assert(!preflight.config || alreadyLanded,
      "Config exists but the journal outcome is unresolved; investigate without resending");
    if (!alreadyLanded) {
      const height = await connection.getBlockHeight("confirmed");
      if (height > journal.last_valid_block_height) {
        save(ctx.journalPath, { ...journal, state: "expired_unresolved", observed_block_height: height });
        throw new Error(`Prior initialization expired unresolved: ${journal.signature}; do not delete the journal`);
      }
    }
  } else if (preflight.config) {
    save(ctx.snapshotPath, { ...preflight, status: "existing_config_verified" });
    return { status: "existing_config_verified", network_writes: false, snapshot: ctx.snapshotPath };
  } else {
    assert(payerPath, "A payer key path is required for a new initialization");
    const payer = parseKeypairJson(fs.readFileSync(payerPath, "utf8"));
    assert(payer.publicKey.equals(ctx.payer), "Payer key does not match the pinned mainnet payer");
    const lifetime = await connection.getLatestBlockhashAndContext({ commitment: "confirmed", minContextSlot: preflight.read_slot });
    const tx = new Transaction({ feePayer: ctx.payer, recentBlockhash: lifetime.value.blockhash }).add(...expected);
    const { value: fee } = await connection.getFeeForMessage(tx.compileMessage(), "confirmed");
    const configRent = await connection.getMinimumBalanceForRentExemption(174, "confirmed");
    const ataRent = preflight.fee_ata_creation_required ? await connection.getMinimumBalanceForRentExemption(165, "confirmed") : 0;
    assert(fee !== null && Number.isSafeInteger(fee), "Could not quote the initialization transaction fee");
    const required = configRent + ataRent + fee;
    assert(Number.isSafeInteger(required) && required <= ctx.manifest.max_initialization_spend_lamports &&
      preflight.admin.lamports >= required, "Initialization rent/fee exceeds the budget or payer balance");
    tx.sign(payer);
    journal = { version: 1, state: "signed_before_send", created_at: new Date().toISOString(),
      manifest_sha256: ctx.manifestSha, rpc: ctx.manifest.rpc, program: pk(ctx.programId), config: pk(ctx.config),
      artifact_sha256: ctx.manifest.artifact.sha256, preflight_read_slot: preflight.read_slot,
      blockhash: lifetime.value.blockhash, last_valid_block_height: lifetime.value.lastValidBlockHeight,
      signature: anchor.utils.bytes.bs58.encode(tx.signature), transaction_base64: tx.serialize().toString("base64"),
      estimated_spend_lamports: { config_rent: configRent, fee_ata_rent: ataRent, network_fee: fee, total: required } };
    save(ctx.journalPath, journal);
  }

  const raw = verifyJournal(ctx, journal, expected);
  if (!alreadyLanded) {
    // The same signed bytes and signature are kept on every transport retry.
    // Simulation is read-only; failure leaves a terminal journal for inspection.
    const simulation = await connection.simulateTransaction(VersionedTransaction.deserialize(raw), {
      commitment: "confirmed", sigVerify: true, minContextSlot: preflight.read_slot,
    });
    if (simulation.value.err) {
      save(ctx.journalPath, { ...journal, state: "simulation_failed", simulation: simulation.value });
      throw new Error(`Initialization simulation failed: ${JSON.stringify(simulation.value.err)}`);
    }
    const signature = await connection.sendRawTransaction(raw, {
      skipPreflight: false, preflightCommitment: "confirmed", minContextSlot: preflight.read_slot, maxRetries: 3,
    });
    assert(signature === journal.signature, "RPC returned a different signature");
    journal = { ...journal, state: "submitted", submitted_at: new Date().toISOString() };
    save(ctx.journalPath, journal);
  }
  const confirmation = await connection.confirmTransaction({ signature: journal.signature,
    blockhash: journal.blockhash, lastValidBlockHeight: journal.last_valid_block_height }, "finalized");
  if (confirmation.value.err) {
    save(ctx.journalPath, { ...journal, state: "failed_on_chain", error: confirmation.value.err });
    throw new Error(`Initialization failed: ${JSON.stringify(confirmation.value.err)}`);
  }
  const { value: [status] } = await connection.getSignatureStatuses([journal.signature], { searchTransactionHistory: true });
  assert(status && !status.err && status.confirmationStatus === "finalized", "Could not verify finalized initialization status");
  return { ...await finish(ctx, connection, program, journal, status), network_writes: !alreadyLanded };
}

function parseArgs(args) {
  const result = { execute: false };
  let mode;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (["--check", "--execute"].includes(arg)) {
      assert(!mode, "Specify --check or --execute only once"); mode = arg; result.execute = arg === "--execute";
    } else if (["--manifest", "--payer"].includes(arg)) {
      const name = arg.slice(2); assert(!result[name] && args[i + 1] && !args[i + 1].startsWith("--"), `Missing/duplicate ${arg}`);
      result[name] = args[++i];
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  assert(result.manifest, "Usage: node initialize_config.js --manifest release.json [--check|--execute] [--payer key.json]");
  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const ctx = loadContext(args.manifest);
  const connection = new Connection(ctx.manifest.rpc, { commitment: "finalized", disableRetryOnRateLimit: true });
  // A read-only provider builds instructions without loading any private key.
  const program = new anchor.Program(ctx.idl, { connection, publicKey: ctx.admin });
  let lock;
  try {
    if (args.execute) {
      fs.mkdirSync(ctx.directory, { recursive: true });
      lock = fs.openSync(ctx.lockPath, "wx", 0o600);
      fs.writeFileSync(lock, `${process.pid}\n`); fs.fsyncSync(lock);
    }
    const preflight = await inspect(ctx, connection, program);
    save(ctx.preflightPath, preflight);
    const result = args.execute ? await execute(ctx, connection, program, preflight, args.payer) : {
      status: preflight.config ? "existing_config_verified" : "ready_to_initialize",
      network_writes: false, fee_ata_creation_required: preflight.fee_ata_creation_required,
      preflight: ctx.preflightPath, config: pk(ctx.config),
    };
    console.log(JSON.stringify(result, null, 2));
  } finally {
    if (lock !== undefined) { fs.closeSync(lock); fs.unlinkSync(ctx.lockPath); }
  }
}

module.exports = { GENESIS, RPC, PINS, sha256, save, loadContext, verifyProgram,
  verifyTreasury, verifyConfig, inspect, instructions, verifyJournal, execute, parseArgs };
if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
