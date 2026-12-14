# PODA P07.2 — skill `skill:p07-checked-workflow` content and exposure audit

Scope: `skill:p07-checked-workflow` for I1 only; I0 remains stock with no optional skill. This audit found and corrected two real P07.1 offline gaps (YAML frontmatter validity and explicit Pi launch exposure) and preserves the earlier P07.1 historical artifacts without modification.

## 1. Content and hash

Corrected skill content (`P07_ASSISTANCE_SKILL_CONTENT` in `src/poda/p07-ablation.ts`):

```markdown
---
name: p07-checked-workflow
description: "Apply the P07 checked workflow: cover boundary cases, integrate task-local fixture changes, and verify before completion."
---

# P07 Checked Workflow

1. Read the complete task instructions before editing.
2. Implement every stated rule and preserve the CLI interface and JSON schema.
3. If a task-local fixture file is added between turns, read it and integrate it explicitly.
4. Run the visible tests and check boundary cases before reporting completion.
```

- Corrected SHA-256: `5aadce859e7c9e5eb6abeafdb9cec56d2100631cf7016c0e2ec93897dc91995b`.
- Historical P07.1 hash `ba3e6b55…` is preserved in the P07.1 artifacts/report as historical evidence; it is superseded for future runs because its unquoted `description` contained `: `, which Pi v1.10.0's YAML frontmatter parser rejected with a warning and loaded **0 skills**. The corrected description is quoted; Pi's loader now loads the skill with no diagnostics.
- Content audit passed:
  - no task-specific answers/rules/values/CLI paths (`hidden-a-*`, `hidden-b-*`, `forceOn`, `forceOff`, `forced-new`, `maxHoursPerWorker`, `overLimitWorkers`, `bin/evaluate.js`, `bin/report.js`, fixture names, task source paths);
  - no hidden verifier/oracle leakage (`verifyP07TaskDetailed`, hidden vectors, verifier id, expected output/oracle terms);
  - no instruction contradictory to base prompts (no modify tests/fixtures, no skip tests, no ignore task, no forced consultation, no disable verifier);
  - optional checklist guidance only; base prompts remain identical across I0/I1 and do not force consulting the skill.

## 2. Materialization and exclusivity

- Existing planner/compiler materialize exactly one skill file only for I1 in the isolated Pi capsule at `PI_CODING_AGENT_DIR/skills/p07-checked-workflow/SKILL.md` with the corrected hash.
- I0 has zero materialized skill files, `settings.json` `skills: []`, zero explicit `--skill` arguments, zero delivered optional capability IDs, zero residual skill references.
- I1 delivered capability set is `[auditor:independent-verifier, skill:p07-checked-workflow]`; I0 is `[auditor:independent-verifier]`.
- Current frozen profile fingerprints after the content correction:
  - I0: `73ec51ed90b9b7277be0d68ea44312bffa7985e431be9aace1af4634159f6cb2` (unchanged; no optional content hash).
  - I1: `6e818bb79a99170dde5bc9884a8a136c30cfb08ef8945d9d3caf1a69cda54e27` (updated for corrected skill hash; historical P07.1 I1 fingerprint remains recorded in P07.1 artifacts).

## 3. Real Pi v1.10.0 discovery mechanism and launch arguments

Inspected installed `@earendil-works/pi-coding-agent` v1.10.0 (read-only, non-generative):

- `dist/main.js`: parsed `--skill` values are resolved and passed as `additionalSkillPaths`.
- `dist/core/resource-loader.js`: `skillPaths = noSkills ? merge(cliEnabledSkills, additionalSkillPaths) : merge(cliEnabledSkills, enabledSkills, additionalSkillPaths)`; when `noSkills && skillPaths.length === 0`, skills are empty; otherwise `loadSkills({skillPaths, includeDefaults:false})` runs. Thus **`--no-skills` suppresses host/project auto-discovery while explicit `--skill` paths still load**.
- `dist/core/skills.js`: `loadSkills` parses `SKILL.md` frontmatter and returns name/file path; malformed frontmatter is not loaded.
- `dist/core/system-prompt.js`/`agent-session.js`: Pi advertises skill name, description and location in the system prompt; it does **not** auto-read/apply the skill instructions—the model may choose to consult via a tool call. `/skill:name` would force it, but P07 prompts do not use that command.

P07 launch handling fix (`src/poda/real-executor.ts`):

- `worker-capsule` always passes `--no-skills` for Pi to prevent leakage of host/user skills such as `~/.agents/skills`.
- New opt-in `piExposeCompiledBackpackSkills: true` (used by P07 offline/prepared live paths) injects explicit `--skill <capsule skill file>` arguments before `-p` while **keeping `--no-skills`**. I0 has no compiled skill files, so no `--skill` is added.
- Audit artifact `piSkillExposure` records source (`compiled_backpack`/`none`), explicit skill files, `--no-skills` presence, auto-discovery disabled flag, and materialized skill hashes. P07 offline readiness now asserts both launch arguments and materialized hash per profile.

Non-generative loader probe (real Pi `DefaultResourceLoader`, `noSkills:true`, `additionalSkillPaths:[skillFile]`, temporary isolated agentDir/workspace): loaded **exactly 1** skill `p07-checked-workflow`, no diagnostics, and did not load the 32 host user skills. Recorded in `skill-exposure-audit.json`.

## 4. Distinct lifecycle states

- **Materialized:** isolated capsule skill file exists with expected SHA-256 (I1 only).
- **Exposed:** explicit `--skill` path in actual launch arguments; auto-discovery disabled; I0 has zero explicit skill args.
- **Consulted:** observed only if a Pi assistant `toolCall` block's serialized arguments reference the selected skill file path. Mere prose mention or system-prompt advertisement is not consultation. If session entries are unavailable, status is `unknown` (not false). Consultation is never forced; P07 does not send `/skill:name`.
- **Applied:** not inferred from consultation; reading the skill does not prove behavior followed it.
- **Benefit observed:** not inferred from a single turn; only paired independent verification outcomes can be reported descriptively, with exploratory limitations.

Evidence artifact: `C:\Users\elmas\poda-runs\p07-a-live-prep\artifacts\skill-exposure-audit.json`.
