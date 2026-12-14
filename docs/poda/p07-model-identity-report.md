# PODA P07.2 — CommandCode model identity report (non-generative)

Status: **offline/non-generative identity check completed**. No inference request was sent to any model; no model was asked to identify its version. The result is that **CommandCode's effective revision for `deepseek/deepseek-v4.1-flash` remains unknown and cannot be pinned from available official metadata**. This is the basis for preparing `p07a-policy/v2-proposal` (inactive, see `src/poda/p07-policy-v2-proposal.ts`).

## 1. Official catalog (GET, non-generative)

`GET https://api.commandcode.ai/provider/v1/models` at `2026-12-14T23:30:16.526Z` returned HTTP `200`, `object: "list"`, 116 entries. The requested entry is present:

```json
{
  "id": "deepseek/deepseek-v4.1-flash",
  "object": "model",
  "created": 1797291016,
  "owned_by": "command-code",
  "name": "DeepSeek V4.1 Flash (latest)",
  "context_length": 1000000,
  "supported_endpoints": ["/chat/completions", "/responses", "/messages"]
}
```

- **No revision/version/checkpoint/snapshot field** exists in the entry (`explicitRevisionFieldPaths: []`, `hasExplicitRevisionMetadata: false`).
- `created` is **not a model revision timestamp**: across repeated GETs it changed each time and matched the fetch/refresh time (`1797289925` at 23:12:05Z, `1797290927` at 23:28:47Z, `1797291016` at 23:30:16Z). It is therefore treated as volatile catalog refresh metadata and excluded from the stable identity hash. Stable metadata hash for the entry (excluding volatile `created`) observed: `a44007ff2e2ac3729ae3fffa890bf86563bd05ed1751e134745357359fed3487`.
- The catalog offers three separate performance variants (`-fast`, `-ultrafast`) but no `1017`/`1214` snapshot IDs and no documented revision parameter.

## 2. Local official CLI / catalog metadata (read-only)

- Installed CommandCode package metadata: version `1.96.2` (read from `package.json`; the script intentionally no longer invokes `commandcode --version` because that CLI can self-update on startup).
- Earlier non-generative `commandcode --list-models` (v1.96.1) listed `deepseek/deepseek-v4.1-flash` as `V4.1 hybrid-attention reasoning with vision (default)`; `commandcode.ai/models/deepseek-v4-1-flash` shows display name **DeepSeek V4.1 Flash (latest)**, API id `deepseek/deepseek-v4.1-flash`, context 1M, release date **October 17, 2026**. No 1214 update is advertised on that page.
- Local official CLI catalog cache (`~/.commandcode/cache/model-catalog/v1/catalog-a813c4ec6551f9c3.json`, fetchedAt `2026-12-14T23:29:04.725Z`): entry has `aliases: []`, `behaviorProfile: "standard-v1"`, display/name **DeepSeek V4.1 Flash (latest)**, context 1,000,000, pricing and reasoning efforts, `zdr: true`; **no revision field**.
- Official CommandCode provider docs (`https://commandcode.ai/docs/provider`) document `/models`, `/chat/completions`, `/responses`, `/messages`. Request bodies follow OpenAI/Anthropic schemas and select the model by id; **no revision/checkpoint selector or revision-pinned DeepSeek alias is documented**. The only pinned model example shown is `typesafe/jev-1.14.0`, unrelated to DeepSeek.
- Official available-models docs (`https://commandcode.ai/docs/reference/cli/models`) list only `deepseek/deepseek-v4.1-flash`, `...-fast`, `...-ultrafast`, with the first as `DeepSeek V4.1 Flash (latest)`.
- CommandCode changelog inspected at `https://commandcode.ai/changelog`: latest inspected CLI entry is `v1.96.1` (Dec 8, 2026); **no CommandCode-specific 1214 update announcement was observed**.
- Disclosure: an interactive `commandcode --version` check during this audit triggered CommandCode's own CLI self-update from `1.96.1` to `1.96.2`. No `~/.commandcode/config.json` or provider configuration file was edited by P07.2 tooling, and the audit script was hardened to skip invoking the CLI. This is recorded as an incidental environment observation, not as model evidence.

## 3. Public DeepSeek announcement (not CommandCode-specific proof)

DeepSeek's official API changelog (`https://api-docs.deepseek.com/updates/`, dated 2026-12-14) announces **DeepSeek-V4.1-Flash-1214** and states that the new model is live across DeepSeek Web, App & API using the unchanged `deepseek-flash` alias, with unchanged pricing and benchmark improvements. This is a published DeepSeek announcement for DeepSeek channels; **it is not evidence that CommandCode's `deepseek/deepseek-v4.1-flash` account route is serving 1214**, because CommandCode exposes only the `(latest)` alias and no revision metadata.

## 4. Requesting a specific revision

No official non-generative interface was found to request `1214` or `1017` specifically through CommandCode:

- not in `GET /provider/v1/models` (no revision field/aliases, no revision-qualified ID);
- not in the official Provider API model selection docs (only OpenAI/Anthropic request schemas and model id);
- not in CommandCode CLI model selection docs/list-models;
- `deepseek/deepseek-v4.1-flash-fast` and `-ultrafast` are performance variants, not revision snapshots.

## 5. Response metadata observable in a future authorized live run

A future authorized run can record only observable metadata, never ask the model:

- CommandCode adapter echoes provider/model checks already enforce `provider=commandcode` and model alias match; unexpected provider/model echo triggers the adapter's fallback guard.
- Pi v1.10.0 native assistant session messages may expose `provider`, requested `model`, `responseModel` (only set when the provider stream returns a `chunk.model` different from the requested model), `responseId` (chunk id), `usage`, `stopReason`, `thinkingLevel`, and timestamp. Inspected Pi source: `dist/bundle/chunks/openai-completions-*.js` sets `output.responseId`/`output.responseModel`; `dist/core/session-manager.js` persists assistant messages.
- Absence of `responseModel` is **not proof** of a revision; a non-null `responseModel` is recorded and compared across turns/runs, and a trailing build marker (for example `-1214` or `-1017`) would be treated as an observed clue requiring review—not as automatic certainty.
- No provider response header or field was observed that is documented as a model revision; before/after catalog metadata and Pi response metadata are compared, and any observable identity/config/revision/fallback change stops the block.

## 6. Verdict

- **Effective CommandCode revision: unknown.**
- **Can pin revision: no.**
- **Do not declare revision pinned from the 1214 announcement, catalog `created`, or model self-identification.**
- A bounded exploratory service-identity window is prepared only as inactive **`p07a-policy/v2-proposal`**; it preserves v1 and its block and requires independent review and authorization. Even with pre/post metadata equality, a silent unobservable upstream update may still occur, and these experiences may not be used as evidence of a specific revision or to promote active policies.

Evidence artifact: `C:\Users\elmas\poda-runs\p07-a-live-prep\artifacts\model-identity-evidence.json`.
