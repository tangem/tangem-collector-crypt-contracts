const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { Keypair, PublicKey } = require("@solana/web3.js");
const {
  idlAddress: anchorIdlAddress,
} = require("@coral-xyz/anchor/dist/cjs/idl");
const {
  CLUSTERS,
  DISCRIMINATOR,
  MAX_IDL_BYTES,
  idlAddress,
  readRelease,
  inspectIdl,
  inspect,
  parseArgs,
} = require("./idl_status");
const program = Keypair.generate().publicKey;
const authority = Keypair.generate().publicKey;
const release = {
  address: program.toBase58(),
  instructions: [{ name: "purchase_pack", args: [] }],
  metadata: { name: "example" },
};
const bytes = Buffer.from(JSON.stringify(release, null, 2));
const hash = crypto.createHash("sha256").update(bytes).digest("hex");

function account(content = release, signer = authority) {
  const compressed = zlib.deflateSync(Buffer.from(JSON.stringify(content)));
  const data = Buffer.alloc(44 + compressed.length + 64);
  DISCRIMINATOR.copy(data);
  signer.toBuffer().copy(data, 8);
  data.writeUInt32LE(compressed.length, 40);
  compressed.copy(data, 44);
  return { owner: program, executable: false, data };
}

test("canonical IDL address agrees with the installed Anchor SDK", async () => {
  assert((await idlAddress(program)).equals(await anchorIdlAddress(program)));
  assert(!(await idlAddress(program)).equals(await idlAddress(authority)));
});

test("release pin rejects changed content and another program before RPC", () => {
  assert.deepEqual(readRelease(bytes, hash, program), release);
  assert.throws(
    () => readRelease(Buffer.concat([bytes, Buffer.from(" ")]), hash, program),
    /hash pin/,
  );
  assert.throws(() => readRelease(bytes, hash, authority), /address mismatch/);
  assert.throws(() => readRelease(bytes, "wrong", program), /SHA-256 pin/);
});

test("matching authority and complete IDL content verify despite JSON key order", () => {
  const reordered = {
    metadata: release.metadata,
    instructions: release.instructions,
    address: release.address,
  };
  assert.equal(
    inspectIdl(account(reordered), program, authority, release).verified,
    true,
  );
  const erased = inspectIdl(
    account(release, PublicKey.default),
    program,
    PublicKey.default,
    release,
  );
  assert.equal(erased.verified, true);
  assert.equal(erased.immutable, true);
});

test("absent, unexpected authority and tampered content remain untrusted", () => {
  assert.equal(inspectIdl(null, program, authority, release).status, "absent");
  assert.equal(
    inspectIdl(account(release, PublicKey.default), program, authority, release)
      .status,
    "unexpected_authority",
  );
  const changed = {
    ...release,
    instructions: [{ name: "withdraw_everything", args: [] }],
  };
  const result = inspectIdl(account(changed), program, authority, release);
  assert.equal(result.status, "content_mismatch");
  assert.equal(result.verified, false);
});

test("wrong owner, executable, discriminator, lengths and compressed payload fail closed", () => {
  for (const mutate of [
    (info) => {
      info.owner = authority;
    },
    (info) => {
      info.executable = true;
    },
    (info) => {
      info.data[0] ^= 1;
    },
    (info) => {
      info.data = Buffer.alloc(43);
    },
    (info) => {
      info.data.writeUInt32LE(0xffffffff, 40);
    },
    (info) => {
      info.data.writeUInt32LE(0, 40);
    },
    (info) => {
      info.data.fill(255, 44);
    },
  ]) {
    const info = account();
    mutate(info);
    assert.throws(() => inspectIdl(info, program, authority, release));
  }
});

test("compressed oversized IDL cannot allocate unbounded memory", () => {
  const oversized = account({
    ...release,
    docs: "A".repeat(MAX_IDL_BYTES + 1),
  });
  assert.throws(() => inspectIdl(oversized, program, authority, release));
});

test("inspection checks genesis and finalized accounts without a signer or send API", async () => {
  let accountReads = 0;
  const programData = Buffer.alloc(36);
  programData.writeUInt32LE(2);
  const connection = {
    getGenesisHash: async () => CLUSTERS.mainnet.genesis,
    getMultipleAccountsInfoAndContext: async (addresses, opts) => {
      accountReads++;
      assert(addresses[0].equals(program));
      assert(addresses[1].equals(await idlAddress(program)));
      assert.deepEqual(opts, { commitment: "finalized" });
      return {
        context: { slot: 123 },
        value: [
          {
            executable: true,
            owner: new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
            data: programData,
          },
          account(),
        ],
      };
    },
  };
  const options = {
    cluster: "mainnet",
    program,
    expectedAuthority: authority,
    release,
  };
  const result = await inspect(connection, options);
  assert.equal(result.network_writes, false);
  assert.equal(result.verified, true);
  connection.getGenesisHash = async () => CLUSTERS.devnet.genesis;
  await assert.rejects(() => inspect(connection, options), /genesis/);
  assert.equal(accountReads, 1);
});

test("CLI has no implicit cluster, duplicate flags or execution option", () => {
  const args = [
    "--cluster",
    "mainnet",
    "--program",
    program.toBase58(),
    "--idl",
    "release.json",
    "--idl-sha256",
    hash,
    "--expected-authority",
    authority.toBase58(),
  ];
  assert.equal(parseArgs(args)["--cluster"], "mainnet");
  assert.throws(
    () => parseArgs(args.concat(["--execute", "yes"])),
    /no write mode/,
  );
  assert.throws(
    () => parseArgs(args.concat(["--cluster", "devnet"])),
    /no write mode/,
  );
  assert.throws(() => parseArgs(args.slice(2)), /Missing --cluster/);
});
