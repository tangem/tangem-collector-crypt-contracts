const assert = require("node:assert/strict");
const { Keypair } = require("@solana/web3.js");

// Node's JSON parser may include input fragments in SyntaxError messages.
// Never propagate a parser error (or its cause) from a credential file.
function parseKeypairJson(contents) {
  let values;
  try {
    values = JSON.parse(contents);
  } catch {
    throw new Error("Invalid keypair JSON");
  }
  assert(
    Array.isArray(values) &&
      values.length === 64 &&
      values.every((v) => Number.isInteger(v) && v >= 0 && v <= 255),
    "Expected a 64-byte Solana keypair array",
  );
  try {
    return Keypair.fromSecretKey(Uint8Array.from(values));
  } catch {
    throw new Error("Invalid Solana keypair data");
  }
}

module.exports = { parseKeypairJson };
