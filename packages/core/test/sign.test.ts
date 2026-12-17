import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, hash, Keypair, Networks, nativeToScVal, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { agentSignatureScVal, fromUnits, signAsWallet, toUnits } from "../src/index.js";

const agent = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const wallet = StrKey.encodeContract(Buffer.alloc(32, 1));
const token = StrKey.encodeContract(Buffer.alloc(32, 2));
const merchant = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();

/** An unsigned auth entry for `token.transfer(wallet, merchant, 1)`, as simulation returns it. */
function unsignedTransferEntry() {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(wallet).toScAddress(),
        nonce: xdr.Int64.fromString("42"),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(token).toScAddress(),
          functionName: "transfer",
          args: [
            new Address(wallet).toScVal(),
            new Address(merchant).toScVal(),
            nativeToScVal(10_000_000n, { type: "i128" }),
          ],
        }),
      ),
      subInvocations: [],
    }),
  });
}

test("agent signature has the shape __check_auth expects", () => {
  const sig = agentSignatureScVal(agent, Buffer.alloc(32, 9)) as any;
  assert.equal(sig.type, "scvMap");
  assert.deepEqual(
    sig.map.map((e: any) => String(e.key.sym)),
    ["public_key", "signature"], // contracttype struct fields, sorted
  );
  const native = scValToNative(sig) as { public_key: Buffer; signature: Buffer };
  assert.ok(Buffer.from(native.public_key).equals(Buffer.from(agent.rawPublicKey())));
  assert.equal(native.signature.length, 64);
});

test("signAsWallet signs the wallet's entry with the agent key over the real payload", async () => {
  const signed = await signAsWallet(unsignedTransferEntry(), agent, wallet, 1234, Networks.TESTNET);
  const creds = (signed as any).credentials.address;
  assert.equal(Address.fromScAddress(creds.address).toString(), wallet);
  assert.equal(Number(creds.signatureExpirationLedger), 1234);

  // Rebuild the payload the host hashes and check the signature against it.
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(Networks.TESTNET)),
      nonce: creds.nonce,
      signatureExpirationLedger: 1234,
      invocation: (signed as any).rootInvocation,
    }),
  );
  const payload = hash(preimage.toXDR());
  const { public_key: pk, signature: sig } = scValToNative(creds.signature) as {
    public_key: Buffer;
    signature: Buffer;
  };
  assert.ok(Buffer.from(pk).equals(Buffer.from(agent.rawPublicKey())));
  assert.ok(agent.verify(payload, sig), "signature verifies over the auth payload");
});

test("signAsWallet refuses entries that are not the wallet's", async () => {
  await assert.rejects(
    signAsWallet(unsignedTransferEntry(), agent, token, 1234, Networks.TESTNET),
    /no credential node for address/,
  );
});

test("token unit conversion round-trips", () => {
  assert.equal(toUnits("1"), 10_000_000n);
  assert.equal(toUnits("0.25"), 2_500_000n);
  assert.equal(fromUnits(80_000_000n), "8");
  assert.equal(fromUnits(1n), "0.0000001");
  assert.throws(() => toUnits("0.00000001"));
});
