// A real sample hash chain for the diagrams. It was computed once with @caisson-sh/kernel's
// `buildChain` (each hash is SHA-256 over [prevHash, canonical(payload)]) and checked with
// `verifyChain`, then written down as static data so the page ships no hashing code.
import type { AuditChainEntry, ChainVerification } from "@caisson-sh/kernel";

export const CHAIN_ENTRIES: readonly AuditChainEntry[] = [
  {
    seq: 0,
    prevHash: null,
    payload: {
      event: "license.issued",
      licenseId: "lic_8a2f",
      actor: "system",
    },
    hash: "9a79093302a495ef273674f9feaf0fc0c6f5db8ab5b91a973f5e87519822e085",
  },
  {
    seq: 1,
    prevHash:
      "9a79093302a495ef273674f9feaf0fc0c6f5db8ab5b91a973f5e87519822e085",
    payload: {
      event: "entitlement.granted",
      module: "audit-worm",
      actor: "admin",
    },
    hash: "84a1913b107ee8dfd15a8b9f47fa483f50a14e01acac81e40919cb3a7a51ebd4",
  },
  {
    seq: 2,
    prevHash:
      "84a1913b107ee8dfd15a8b9f47fa483f50a14e01acac81e40919cb3a7a51ebd4",
    payload: {
      event: "registry.pull",
      package: "@caisson-sh/audit-worm",
      actor: "acme-co",
    },
    hash: "2462835b846566ae467a81aa816e7bc72443df7c21b75b87888422302bb46643",
  },
  {
    seq: 3,
    prevHash:
      "2462835b846566ae467a81aa816e7bc72443df7c21b75b87888422302bb46643",
    payload: {
      event: "evidence.exported",
      pack: "soc2-2026q3",
      actor: "auditor",
    },
    hash: "130a6cbb8810e1b77986044e3f6e4917a1527ce2871c004e0b5192a4480c7b21",
  },
];

export const CHAIN_VERIFICATION: ChainVerification = {
  valid: true,
  brokenAt: null,
};
