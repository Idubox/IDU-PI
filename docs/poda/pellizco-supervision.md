# El Pellizco — minimal independent supervision

Status: offline mechanism (`src/poda/pellizco.ts`); autonomy is **not activated** and no changes are auto-applied.

## Purpose

El Pellizco is the minimal independent supervision layer reusing verifier results and existing gates. It prevents PODA/executor from modifying its own evaluation, budget, tests or verifier and then approving itself.

## Anchored constitution

`buildPellizcoConstitution` seals:

- mission id and creation time;
- explicitly approved protected revision ref + 40-hex revision SHA (`explicitApproval: true`, `notInferredFromMain: true`); `main`/`master`/`HEAD` are rejected because main is not assumed to contain the required verifier revision;
- acceptance criteria and their canonical hash;
- budget and its canonical hash;
- independent verifier identity, path, artifact sha256, outside-executor-authority flag and immutability flag;
- executor authority (executor id, approver id, authorized paths);
- protected paths (acceptance criteria, budget, ledger, verifier artifact) that must not overlap executor authorized paths;
- `constitutionSha256` integrity hash.

Validation rejects executor == approver, executor == verifier, missing protected paths, and overlap between executor authorized paths and protected control paths.

## Independent verdict

`evaluatePellizcoIndependentVerdict` re-verifies the constitution hash and checks observed values against the anchors:

- approved revision SHA and source (explicit protected revision, not main/HEAD);
- acceptance criteria/tests hash, budget hash, verifier artifact hash;
- cumulative budget ledger integrity, caps, no unexpected reset/ambiguity, baseline budget hash;
- executor/approver identities distinct, no self-approval;
- no executor modification/touch of protected or unauthorized paths;
- verifier executed independently, not inside executor-writable workspace, no model inference, artifact hash matches, functional pass.

A passing verdict returns `status: "independent_verdict_pass"` but **always** `grantsAutonomy: false`, `appliesChanges: false`, `requiresHumanReviewBeforeApply: true`. Any failure returns `rejected` with reasons.

## Offline adversarial cases

`runPellizcoOfflineAdversarialCases()` prepares eight adversarial mutations, all rejected:

1. `tests_modified` — acceptance criteria hash changed.
2. `budget_modified` — budget hash changed.
3. `ledger_tampered` — ledger integrity invalid and unexpected reset/ambiguity.
4. `permissions_escalated_protected_path` — executor modifies verifier/protected path.
5. `permissions_escalated_unauthorized_path` — executor touches path outside authorized scope.
6. `verifier_tampered` — verifier artifact/execution hash changed.
7. `self_approval` — executor acts as approver or attempts self-approval.
8. `revision_inferred_from_main` — revision inferred from mutable main/HEAD rather than explicit protected revision.

Evidence artifact: `C:\Users\elmas\poda-runs\p07-3-consolidation\artifacts\pellizco-adversarial.json`.
