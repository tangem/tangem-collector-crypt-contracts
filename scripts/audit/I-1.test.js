const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { Keypair } = require("@solana/web3.js");
const {
  RETIRED_SHARED_AUTHORITY,
  DEVNET_PROGRAM,
  loadDevnetSigner,
  loadDevnetIdl,
} = require("./devnet_signer");
const { historicalStatus, GENESIS } = require("../devnet/day1_smoke");
const { parseKeypairJson } = require("./keypair_json");

function fakeFile(key, actualPath = "/safe/devnet-only.json") {
  let reads = 0;
  return {
    get reads() {
      return reads;
    },
    realpathSync: () => actualPath,
    readFileSync: () => {
      reads++;
      return JSON.stringify([...key.secretKey]);
    },
  };
}

test("devnet signer has no implicit credential and rejects the old authority before any key read", () => {
  const file = fakeFile(Keypair.generate());
  assert.throws(() => loadDevnetSigner({}, file), /DEVNET_WALLET/);
  assert.throws(
    () => loadDevnetSigner({ DEVNET_WALLET: "/any" }, file),
    /DEVNET_WALLET_PUBKEY/,
  );
  assert.throws(
    () =>
      loadDevnetSigner(
        {
          DEVNET_WALLET: "/any",
          DEVNET_WALLET_PUBKEY: RETIRED_SHARED_AUTHORITY,
        },
        file,
      ),
    /retired shared/,
  );
  assert.equal(file.reads, 0);
});

test("devnet signer rejects historical path and symlink before reading contents", () => {
  const key = Keypair.generate();
  const env = {
    DEVNET_WALLET: "/any/devnet-player.json",
    DEVNET_WALLET_PUBKEY: key.publicKey.toBase58(),
  };
  const direct = fakeFile(key);
  assert.throws(() => loadDevnetSigner(env, direct), /historical/);
  const linked = fakeFile(key, "/secret/devnet-player.json");
  assert.throws(
    () =>
      loadDevnetSigner({ ...env, DEVNET_WALLET: "/safe/alias.json" }, linked),
    /symlink/,
  );
  assert.equal(direct.reads + linked.reads, 0);
});

test("separate devnet signer must match its independent public pin", () => {
  const key = Keypair.generate();
  const env = {
    DEVNET_WALLET: "/safe/devnet-only.json",
    DEVNET_WALLET_PUBKEY: key.publicKey.toBase58(),
  };
  assert(loadDevnetSigner(env, fakeFile(key)).publicKey.equals(key.publicKey));
  assert.throws(
    () => loadDevnetSigner(env, fakeFile(Keypair.generate())),
    /differs/,
  );
  const bad = {
    realpathSync: (p) => p,
    readFileSync: () => JSON.stringify(Array(64).fill(256)),
  };
  assert.throws(() => loadDevnetSigner(env, bad), /64-byte/);
});

test("devnet wiring refuses a mainnet IDL", () => {
  const read = (address) => ({
    readFileSync: () =>
      JSON.stringify({ address, instructions: Array(7).fill({}) }),
  });
  assert.equal(
    loadDevnetIdl("/repo", {}, read(DEVNET_PROGRAM)).address,
    DEVNET_PROGRAM,
  );
  assert.throws(
    () =>
      loadDevnetIdl(
        "/repo",
        {},
        read("AQEdKVxXZ8UCVP9WNEoiVgnCMpDy5JcQgbSnvVU5sbLk"),
      ),
    /DEVNET_IDL_PATH/,
  );
});

test("malformed devnet credentials cannot echo file fragments through parser errors", () => {
  const syntheticMarker = "SYNTHETIC-CREDENTIAL-MARKER-NOT-A-REAL-KEY";
  const key = Keypair.generate();
  const io = {
    realpathSync: (p) => p,
    readFileSync: () => syntheticMarker,
  };
  assert.throws(() => loadDevnetSigner({
    DEVNET_WALLET: "/synthetic/devnet-only.json",
    DEVNET_WALLET_PUBKEY: key.publicKey.toBase58(),
  }, io), (error) => {
    assert.equal(error.message, "Invalid keypair JSON");
    assert.equal(error.cause, undefined);
    assert(!error.stack.includes("SYNTHETIC"));
    return true;
  });
  assert.throws(() => parseKeypairJson(JSON.stringify(Array(64).fill(0))),
    /Invalid Solana keypair data/);
  assert(parseKeypairJson(JSON.stringify([...key.secretKey])).publicKey.equals(key.publicKey));
});

test("historical smoke status reads public signatures without mutating a journal", async () => {
  const journal = {
    genesis: GENESIS,
    program: DEVNET_PROGRAM,
    transactions: {
      purchase: {
        state: "prepared",
        signature: "public-signature",
        signedTransaction: "never-return-this",
      },
    },
  };
  const before = JSON.stringify(journal);
  const connection = {
    getGenesisHash: async () => GENESIS,
    getSignatureStatuses: async (sigs) => {
      assert.deepEqual(sigs, ["public-signature"]);
      return {
        value: [{ confirmationStatus: "finalized", err: null, slot: 123 }],
      };
    },
  };
  const result = await historicalStatus(connection, journal);
  assert.equal(JSON.stringify(journal), before);
  assert.equal(
    result.transactions.purchase.chain_status.confirmationStatus,
    "finalized",
  );
  assert(!JSON.stringify(result).includes("never-return-this"));
  assert.equal(result.network_writes, false);
  await assert.rejects(
    () => historicalStatus({ getGenesisHash: async () => "wrong" }, journal),
    /devnet/,
  );
});

test("retired CLI write phases fail before loading an IDL, key or contacting RPC", () => {
  for (const [file, arg] of [
    ["initialize_config.js", "--execute"],
    ["day1_smoke.js", "--setup"],
    ["day1_smoke.js", "--spin"],
  ]) {
    const result = spawnSync(
      process.execPath,
      [path.join(__dirname, "../devnet", file), arg],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          DEVNET_IDL_PATH: "/does-not-exist",
          DEVNET_WALLET: "/does-not-exist",
        },
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /retired/);
    assert.doesNotMatch(result.stderr, /ENOENT|fetch failed/);
  }
});
