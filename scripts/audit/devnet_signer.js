// Devnet tooling must never default to the key that also controlled mainnet.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { PublicKey } = require("@solana/web3.js");
const { parseKeypairJson } = require("./keypair_json");

const RETIRED_SHARED_AUTHORITY = "CfzgiAsor8k46oAr1zLybapCbAK44892DYxBJUerNX31";
const DEVNET_PROGRAM = "FKWs2cd5E9Fi8t2Gqbq6SkgekL4MJwZgkRMrGFcPGVvt";

function loadDevnetSigner(env = process.env, io = fs) {
  assert(
    env.DEVNET_WALLET,
    "Set DEVNET_WALLET to an explicit, separate devnet-only keypair file",
  );
  assert(
    env.DEVNET_WALLET_PUBKEY,
    "Set DEVNET_WALLET_PUBKEY to the independently verified devnet signer address",
  );
  const expected = new PublicKey(env.DEVNET_WALLET_PUBKEY);
  assert.notEqual(
    expected.toBase58(),
    RETIRED_SHARED_AUTHORITY,
    "The retired shared mainnet/devnet authority must not be used by devnet tooling",
  );
  const requested = path.resolve(env.DEVNET_WALLET);
  assert.notEqual(
    path.basename(requested),
    "devnet-player.json",
    "The historical devnet-player.json file is a mainnet authority credential, not a disposable test key",
  );
  const actual = io.realpathSync(requested);
  assert.notEqual(
    path.basename(actual),
    "devnet-player.json",
    "Refusing a symlink to the historical mainnet authority credential",
  );
  const key = parseKeypairJson(io.readFileSync(actual, "utf8"));
  assert.notEqual(
    key.publicKey.toBase58(),
    RETIRED_SHARED_AUTHORITY,
    "Refusing the retired mainnet authority even when its file has been renamed",
  );
  assert(
    key.publicKey.equals(expected),
    "Devnet signer differs from DEVNET_WALLET_PUBKEY",
  );
  return key;
}

function loadDevnetIdl(repo, env = process.env, io = fs) {
  const file =
    env.DEVNET_IDL_PATH || path.join(repo, "idl", "tangem_gacha_vault.json");
  const idl = JSON.parse(io.readFileSync(file, "utf8"));
  assert.equal(
    idl.address,
    DEVNET_PROGRAM,
    "Set DEVNET_IDL_PATH to the reviewed devnet release IDL; this checkout may contain a mainnet IDL",
  );
  assert.equal(
    idl.instructions.length,
    7,
    "Expected the reviewed seven-instruction devnet IDL",
  );
  return idl;
}

module.exports = {
  RETIRED_SHARED_AUTHORITY,
  DEVNET_PROGRAM,
  loadDevnetSigner,
  loadDevnetIdl,
};
