import { describe, expect, it } from "vitest";

import {
  buildAttestation,
  FIXTURES,
  type OnchainAttestation,
  verifyAttestation,
} from "../src/engine";

describe("intégrité de l'attestation fournie", () => {
  const alterations: [string, (proof: OnchainAttestation) => void][] = [
    ["décision de policy", (proof) => { proof.policyDecision = "ALLOW"; }],
    ["décision de release", (proof) => { proof.releaseDecision = "SAFE"; }],
    ["contrôle", (proof) => { proof.checks[0].status = "FAIL"; }],
    ["motifs", (proof) => { proof.reasonCodes = []; }],
    ["réseau", (proof) => { proof.chainId = 1; }],
  ];

  it.each(alterations)("rejette une altération sans changement de hash — %s", async (_, alter) => {
    const fixture = structuredClone(FIXTURES["blocked-by-policy"]);
    const proof = await buildAttestation(fixture);
    alter(proof);
    const outcome = await verifyAttestation(fixture, proof);
    expect(outcome.recomputedHash).toBe(proof.attestationHash);
    expect(outcome.ok).toBe(false);
    expect(outcome.reasons).toContain("attestation_payload_mismatch");
  });

  it("conserve le bloc de l'attestation si la capture change ensuite", async () => {
    const fixture = structuredClone(FIXTURES["blocked-by-policy"]);
    const proof = await buildAttestation(fixture);
    const originalTag = fixture.referenceBlock.tag;
    fixture.referenceBlock.tag = "0x1";
    expect(proof.referenceBlock.tag).toBe(originalTag);
  });

  it("refuse une capture dont le digest enregistré a été effacé", async () => {
    const fixture = structuredClone(FIXTURES["approved-with-warnings"]);
    const proof = await buildAttestation(fixture);
    fixture.evidenceDigest = "";
    const outcome = await verifyAttestation(fixture, proof);
    expect(outcome.ok).toBe(false);
    expect(outcome.reasons).toContain("fixture_digest_mismatch");
  });

  it("accepte les champs de l'attestation dans un autre ordre", async () => {
    const fixture = FIXTURES["blocked-by-policy"];
    const proof = await buildAttestation(fixture);
    const { policyDecision, ...rest } = proof;
    expect((await verifyAttestation(fixture, { policyDecision, ...rest })).ok).toBe(true);
  });

  it("distingue un hash erroné d'un contenu altéré", async () => {
    const fixture = FIXTURES["approved-with-warnings"];
    const proof = await buildAttestation(fixture);
    proof.attestationHash = "0".repeat(64);
    const outcome = await verifyAttestation(fixture, proof);
    expect(outcome.ok).toBe(false);
    expect(outcome.reasons).toEqual(["attestation_hash_mismatch"]);
  });
});

describe("réseau observé dans les preuves RPC", () => {
  it("détecte une transaction sur un autre réseau en l'absence de chainId dans le reçu", async () => {
    const fixture = structuredClone(FIXTURES["approved-with-warnings"]);
    fixture.rpc.transaction!.chainId = "0x1";
    const proof = await buildAttestation(fixture);
    expect(proof.checks.find((check) => check.id === "C_CHAIN_MATCH")).toMatchObject({
      observed: "1",
      status: "FAIL",
    });
    expect(proof.verdict).toBe("EXECUTION_MISMATCH");
  });

  it("ne déduit pas le réseau de l'intention quand les deux sources sont muettes", async () => {
    const fixture = structuredClone(FIXTURES["approved-with-warnings"]);
    delete fixture.rpc.transaction!.chainId;
    const proof = await buildAttestation(fixture);
    expect(proof.checks.find((check) => check.id === "C_CHAIN_MATCH")).toMatchObject({
      observed: null,
      status: "EVIDENCE_MISSING",
    });
    expect(proof.verdict).toBe("EVIDENCE_INCOMPLETE");
    expect(proof.policyDecision).toBe("DENY");
  });

  it("détecte le désaccord entre le reçu et la transaction", async () => {
    const fixture = structuredClone(FIXTURES["approved-with-warnings"]);
    fixture.rpc.receipt!.chainId = fixture.rpc.transaction!.chainId;
    fixture.rpc.transaction!.chainId = "0x1";
    const proof = await buildAttestation(fixture);
    expect(proof.verdict).toBe("EXECUTION_MISMATCH");
  });

  it("accepte le réseau du reçu seul quand la transaction ne le précise pas", async () => {
    const fixture = structuredClone(FIXTURES["approved-with-warnings"]);
    fixture.rpc.receipt!.chainId = fixture.rpc.transaction!.chainId;
    delete fixture.rpc.transaction!.chainId;
    const proof = await buildAttestation(fixture);
    expect(proof.verdict).toBe("VERIFIED_WITH_WARNINGS");
  });
});

describe("rejeu historique du refus", () => {
  it.each(["blockTag", "number"] as const)("détecte un bloc incohérent — %s", async (field) => {
    const fixture = structuredClone(FIXTURES["blocked-by-policy"]);
    if (field === "blockTag") fixture.rpc.ethCall!.blockTag = "0x1";
    else fixture.referenceBlock.number++;
    const proof = await buildAttestation(fixture);
    expect(proof.verdict).toBe("EXECUTION_MISMATCH");
    expect(proof.reasonCodes).not.toContain("HISTORICAL_REVERT_REPRODUCED");
    expect(proof.reasonCodes).not.toContain("POLICY_LIMIT_EXCEEDED");
  });

  it.each([
    { code: -32000, message: "timeout" },
    { code: 3, data: "0x" },
    { code: 3, data: "invalid" },
  ])("la preuve reste incomplète sans données de revert utilisables — %j", async (error) => {
    const fixture = structuredClone(FIXTURES["blocked-by-policy"]);
    fixture.rpc.ethCall!.response.error = error;
    const proof = await buildAttestation(fixture);
    expect(proof.verdict).toBe("EVIDENCE_INCOMPLETE");
    expect(proof.reasonCodes).not.toContain("HISTORICAL_REVERT_REPRODUCED");
    expect(proof.reasonCodes).not.toContain("POLICY_LIMIT_EXCEEDED");
  });

  it("un eth_call réussi contredit le refus annoncé", async () => {
    const fixture = structuredClone(FIXTURES["blocked-by-policy"]);
    fixture.rpc.ethCall!.response = { result: "0x" };
    const proof = await buildAttestation(fixture);
    expect(proof.verdict).toBe("EXECUTION_MISMATCH");
    expect(proof.reasonCodes).not.toContain("HISTORICAL_REVERT_REPRODUCED");
    expect(proof.reasonCodes).not.toContain("POLICY_LIMIT_EXCEEDED");
  });

  it("rejette un autre code d'erreur brut malgré le décodage inchangé", async () => {
    const fixture = structuredClone(FIXTURES["blocked-by-policy"]);
    fixture.rpc.ethCall!.response.error = { code: 3, data: "0xdeadbeef" };
    const proof = await buildAttestation(fixture);
    expect(proof.verdict).toBe("EXECUTION_MISMATCH");
    expect(proof.reasonCodes).not.toContain("POLICY_LIMIT_EXCEEDED");
  });

  it.each([
    { statusIndex: 0 },
    { statusName: "EtherAllowanceExceeded" },
    { selector: "0x00000000" },
    { info: "0x" + "0".repeat(64) },
  ])("distingue le revert prouvé de sa cause mal décodée — %j", async (fields) => {
    const fixture = structuredClone(FIXTURES["blocked-by-policy"]);
    Object.assign(fixture.decoded.revert!, fields);
    const proof = await buildAttestation(fixture);
    expect(proof.verdict).toBe("EXECUTION_MISMATCH");
    expect(proof.reasonCodes).toContain("HISTORICAL_REVERT_REPRODUCED");
    expect(proof.reasonCodes).not.toContain("POLICY_LIMIT_EXCEEDED");
  });
});
