// Read-only Anchor 0.31.1 IDL inspection. No wallet, signer or send path.
const fs = require("node:fs");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const assert = require("node:assert/strict");
const { Connection, PublicKey } = require("@solana/web3.js");

const CLUSTERS = {
  mainnet: {
    rpc: "https://api.mainnet-beta.solana.com",
    genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  },
  devnet: {
    rpc: "https://api.devnet.solana.com",
    genesis: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  },
};
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const DISCRIMINATOR = crypto
  .createHash("sha256")
  .update("internal:IdlAccount")
  .digest()
  .subarray(0, 8);
const MAX_IDL_BYTES = 1024 * 1024;
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalJson(value[key])]),
    );
  return value;
}
const canonicalBytes = (value) =>
  Buffer.from(JSON.stringify(canonicalJson(value)));

async function idlAddress(program) {
  const [base] = PublicKey.findProgramAddressSync([], program);
  return PublicKey.createWithSeed(base, "anchor:idl", program);
}

function readRelease(bytes, expectedHash, program) {
  assert(
    /^[a-f0-9]{64}$/.test(expectedHash),
    "Expected a lowercase release IDL SHA-256 pin",
  );
  assert(bytes.length <= MAX_IDL_BYTES, "Release IDL exceeds size limit");
  assert.equal(
    sha256(bytes),
    expectedHash,
    "Release IDL file differs from its independent hash pin",
  );
  const release = JSON.parse(bytes.toString("utf8"));
  assert.equal(
    release.address,
    program.toBase58(),
    "Release IDL program address mismatch",
  );
  assert(
    Array.isArray(release.instructions) && release.instructions.length > 0,
    "Missing release instructions",
  );
  return release;
}

function inspectIdl(info, program, expectedAuthority, release) {
  if (!info) return { status: "absent", verified: false };
  assert(
    info.owner.equals(program) && !info.executable,
    "IDL account has wrong owner or executable flag",
  );
  const bytes = info.data;
  assert(
    bytes.length >= 44 && bytes.length <= MAX_IDL_BYTES + 44,
    "Invalid IDL account size",
  );
  assert(
    bytes.subarray(0, 8).equals(DISCRIMINATOR),
    "Invalid Anchor internal IDL discriminator",
  );
  const authority = new PublicKey(bytes.subarray(8, 40));
  const compressedLength = bytes.readUInt32LE(40);
  assert(
    compressedLength > 0 && compressedLength <= bytes.length - 44,
    "Invalid compressed IDL length",
  );
  const decoded = zlib.inflateSync(bytes.subarray(44, 44 + compressedLength), {
    maxOutputLength: MAX_IDL_BYTES,
  });
  const idl = JSON.parse(decoded.toString("utf8"));
  const authorityMatches = authority.equals(expectedAuthority);
  const contentMatches = canonicalBytes(idl).equals(canonicalBytes(release));
  return {
    status: !authorityMatches
      ? "unexpected_authority"
      : !contentMatches
        ? "content_mismatch"
        : "verified",
    verified: authorityMatches && contentMatches,
    authority: authority.toBase58(),
    immutable: authority.equals(PublicKey.default),
    authority_matches: authorityMatches,
    content_matches: contentMatches,
    canonical_content_sha256: sha256(canonicalBytes(idl)),
  };
}

async function inspect(connection, options) {
  const { cluster, program, expectedAuthority, release } = options;
  assert(CLUSTERS[cluster], "Cluster must be mainnet or devnet");
  assert.equal(
    await connection.getGenesisHash(),
    CLUSTERS[cluster].genesis,
    "RPC genesis differs from selected cluster",
  );
  const address = await idlAddress(program);
  const response = await connection.getMultipleAccountsInfoAndContext(
    [program, address],
    { commitment: "finalized" },
  );
  assert.equal(response.value.length, 2, "Unexpected RPC account count");
  const [programInfo, info] = response.value;
  assert(
    programInfo &&
      programInfo.executable &&
      programInfo.owner.equals(LOADER) &&
      programInfo.data.length === 36 &&
      programInfo.data.readUInt32LE(0) === 2,
    "Expected executable loader-v3 program is absent",
  );
  return {
    cluster,
    program: program.toBase58(),
    idl_account: address.toBase58(),
    read_slot: response.context.slot,
    commitment: "finalized",
    network_writes: false,
    ...inspectIdl(info, program, expectedAuthority, release),
  };
}

function parseArgs(args) {
  const values = {};
  const allowed = new Set([
    "--cluster",
    "--program",
    "--idl",
    "--idl-sha256",
    "--expected-authority",
  ]);
  for (let i = 0; i < args.length; i += 2) {
    assert(
      allowed.has(args[i]) &&
        args[i + 1] &&
        !args[i + 1].startsWith("--") &&
        values[args[i]] === undefined,
      "Use --cluster mainnet|devnet --program ADDRESS --idl FILE --idl-sha256 HASH --expected-authority ADDRESS; no write mode exists",
    );
    values[args[i]] = args[i + 1];
  }
  for (const arg of allowed) assert(values[arg], `Missing ${arg}`);
  assert(CLUSTERS[values["--cluster"]], "Cluster must be mainnet or devnet");
  return values;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const program = new PublicKey(args["--program"]);
  const expectedAuthority = new PublicKey(args["--expected-authority"]);
  const release = readRelease(
    fs.readFileSync(args["--idl"]),
    args["--idl-sha256"],
    program,
  );
  const cluster = args["--cluster"];
  const result = await inspect(
    new Connection(CLUSTERS[cluster].rpc, "finalized"),
    {
      cluster,
      program,
      expectedAuthority,
      release,
    },
  );
  console.log(JSON.stringify(result, null, 2));
  if (!result.verified) process.exitCode = 2;
}

module.exports = {
  CLUSTERS,
  DISCRIMINATOR,
  MAX_IDL_BYTES,
  idlAddress,
  readRelease,
  inspectIdl,
  inspect,
  parseArgs,
};
if (require.main === module)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
