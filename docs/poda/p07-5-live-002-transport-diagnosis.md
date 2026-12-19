# PODA v0.1 — LIVE 002 transport diagnosis and correction

Status: **infrastructure/transport failure by deadline, not a model-quality failure**. The provider was never sent an HTTP request; no model response, streaming, or provider usage occurred. No real inference is run by this correction phase and no new authorization is created or reused.

## 1. Evidence preserved

- RunId: `poda-live-run-20261215-live002`
- Approved HEAD: `3497d8fd60dc2aca691c63a019d0e9dfba49ebb6`
- Original evidence (untouched): `C:\Users\elmas\.idu\poda\missions\poda-live-minimal-d0-1797332181025-fe8bfa`
- Preserved copy + SHA-256 manifest: `C:\Users\elmas\poda-runs\p07-5\live-002\mission` and `C:\Users\elmas\poda-runs\p07-5\live-002\live-002-evidence-summary.json` (23 files, copy byte-identical).
- LIVE 001 evidence remains untouched at its original path and `C:\Users\elmas\poda-runs\p07-5\live-001`.
- Observed summary: `status=cancelled`, reason `deadline`, total `184352 ms`, turn `169546 ms`, one generative process started, broker request `1`, `realProviderCalls` field `1`, `getaddrinfo EAI_AGAIN api.commandcode.ai`, HTTP 502 recorded, `chunksSent=0`, provider usage unobserved, quota 5h `100%` / weekly `96.83%` unchanged, additional USD `$0`, token revocation `401`, cleanup broker/worker `created_and_removed` + `leftoversFound=false`, El Pellizco not executed.

## 2. Exact causal chain

Timeline (UTC):

- `10:56:21.026` mission started; broker started `10:56:30.222`; Pi package verified `10:56:31.947`.
- `10:56:32.038` fresh billing pre-turn passed; `10:56:32.039` turn started.
- `10:56:33.455` Pi session created; `10:56:34.100` user message recorded in session JSONL; `10:56:34.280` broker accepted the worker POST (`brk-3edae846-1`).
- `10:56:34.383` — **103 ms later** — broker recorded `status=failed`, `reason=getaddrinfo EAI_AGAIN api.commandcode.ai`, `httpStatus=502`, `chunksSent=0`, usage unobserved; no SSE/headers reached the worker.
- Pi never received a broker response: session JSONL ends at the user message; the Pi process stayed blocked until the mission deadline `10:59:21.035`. Total mission duration `184352 ms`; `deadlineEpochMs=1797332361026` matches `mission_started + 180000`.

Transport stages actually reached:

| Stage | Reached? | Evidence |
| --- | --- | --- |
| Pi → broker POST | Yes | Accounting request `brk-3edae846-1`, `startedAt 10:56:34.280`, `bodyBytes=4829`, model/route accepted; Pi session model_change + user message at `10:56:34.078/100`. |
| Broker → egress proxy CONNECT | Attempted / proxy dialogue reached | Broker error comes from the `https.request` executed **after** `openProxyTunnel`'s CONNECT-200 callback; `openProxyTunnel` connects to `egress-proxy`, not `api.commandcode.ai`. |
| Broker DNS lookup | **Failed here** | `getaddrinfo EAI_AGAIN api.commandcode.ai` in the broker process. The broker container is attached only to `--internal` networks, so external DNS resolution is unavailable. |
| TLS handshake | No | `https.request` with `agent:false` ignored the supplied `createConnection` and performed DNS before creating a socket; `tls.connect` was never reached. |
| HTTP request sent to provider | No | No TLS socket, no HTTP write; accounting has zero chunks/headers. |
| Provider headers / SSE / usage | No | `chunksSent=0`, usage `observed=false`, quota unchanged, provider identity null/unavailable. |
| Broker → Pi error response | **Missing** | The failure path recorded accounting and settled the reservation but never wrote an HTTP error to `res`, so the worker hung until the mission deadline. |
| Deadline cancellation / cleanup | Yes | Token revoked (`401`), broker/worker `created_and_removed`, `leftoversFound=false`. |

### Why the broker performed DNS

Node's `https.request({ host, createConnection: () => socket, agent: false })` does **not** honor the request-level `createConnection` when `agent:false` is passed: Node creates a default one-shot Agent which resolves `host` via DNS. A direct reproduction on Node 24 shows `DNS_LOOKUP api.commandcode.ai` and `createConnection` never invoked. Thus the CONNECT tunnel socket was ignored, the broker attempted `getaddrinfo api.commandcode.ai` inside its internal-only container, and got `EAI_AGAIN`.

### Comparison with P05.1/P05.3 successful Pi + CommandCode pilots

P05.1/P05.3 ran Pi directly against `https://api.commandcode.ai/provider/v1` from the host/capsule network, where normal DNS/TLS was available; they did not use the PODA broker's CONNECT/TLS tunnel. The P053 preflight evidence confirms successful direct Pi + CommandCode and healthy billing/quota reads. The broker's real-provider tunnel path was only exercised in fake-script rehearsal before LIVE 002, so this Node `agent:false`/`createConnection` defect was not previously exercised.

### Token accounting reconciliation

The `1720 gross / 1720 new` ledger figures are **not provider-confirmed tokens**. They are a conservative reservation charge: `ceil(4829 / 4) = 1208` input estimate + `512` requested output cap. The accounting record says `usage.observed=false`, `settlement=conservative_reservation_charge`, `chunksSent=0`; quota stayed unchanged and the provider never received an HTTP request. A counter `realProviderCalls=1` counted the **attempt** before any send; it did not prove provider receipt.

## 3. Confirmed defects and minimal correction

### 3.1 Real transport (`src/poda/p07-5-operational-broker.ts`)

1. **Use the established CONNECT/TLS tunnel without broker DNS.** `openProxyTunnel` establishes the CONNECT tunnel and TLS socket (`servername: api.commandcode.ai`, `rejectUnauthorized: true`, `tls.connect` over the tunnel socket). The HTTP request now uses a dedicated `https.Agent` whose `createConnection` returns that pre-established TLS socket, so Node never resolves `api.commandcode.ai` in the broker container. TLS verification and network isolation remain intact (no TLS removal, no allowlist relaxation).
2. **Send a fast sanitized error to the worker.** On failure before response headers, the broker now writes a bounded JSON error (`provider_transport_failed`, phase, sanitized reason; HTTP 502 or 504 for timeout) to the worker response and closes the transport. Pi no longer hangs until the mission deadline. Provider error bodies are ignored/not persisted; credentials/tokens are never logged.
3. **Sanitized phase telemetry.** Real-provider accounting records now include `transport` with ordered phases and `atMs` offsets (`broker_request_received`, `proxy_tcp_connecting`, `proxy_tcp_connected`, `proxy_connect_sent`, `proxy_connect_response`, `tls_handshake_started`, `tls_connected`, `http_request_started`, `http_request_sent`, `provider_headers_received`, `first_byte_received`, `provider_stream_end`, `stream_completed`/`transport_failed`/`cancelled`), plus booleans `proxyConnectOk`, `tlsHandshakeOk`, `requestSent`, `responseHeadersReceived`, `firstByteReceived`, `usageObserved`, `streamingObserved`, `failurePhase`. No credentials, capability tokens, or private bodies are recorded.
4. **Per-phase timeouts bounded by the global deadline.** Defaults: proxy TCP 5 s, CONNECT response 10 s, TLS handshake 15 s, request send 10 s, response headers 60 s, stream idle 60 s; each timeout is capped to the remaining mission deadline. Timeout produces `transport_timeout:<phase>` and worker HTTP 504.
5. **Distinguish attempt / request sent / response / usage.** New per-record fields `providerAttempted`, `providerAttempts`, `requestSent`, `responseHeadersReceived`, `usageObserved` and status counters `providerAttempts`, `providerRequestsSent`, `providerResponsesReceived`, `usageObservedCount`. `realProviderCalls` increments only when the HTTP request is actually flushed to the tunnel socket (`finish` event). Pre-send failures/cancellations release the reservation (`reservation_released_before_send`, zero settled tokens); failed-after-send/stream still charges the conservative reservation.
6. **Proxy error response** (`src/lab.ts` `PROXY_SCRIPT`): when the proxy cannot open the upstream TCP connection it now returns `HTTP/1.1 502 Bad Gateway` instead of silently destroying the client socket; after CONNECT it still destroys on upstream error.

### 3.2 Evidence labeling (`src/poda/p07-5-mission-runtime.ts`, `p07-5-docker-pi-executor.ts`, `p07-5-live-acceptance.ts`)

- `candidateId`/label/privacy descriptor are now mode-aware: `real_provider` uses `poda-v01-pi-docker-commandcode-real`, CommandCode label, `subscription`, `remote_endpoint`, provider `commandcode`, endpoint `https://api.commandcode.ai/provider/v1`. Fake script keeps `fictitious-upstream`.
- Pi models config provider/model names are mode-aware (real: `PODA CommandCode model`; fake: `PODA fictitious model`). Executor summary prefix for real is `[CommandCode via PODA broker]`; fake keeps `[simulated model responses through PODA broker]`. `modelResponsesSimulated` is `false` for real and `true` for fake; container evidence includes `upstreamMode`; fake-only capsule residuals are omitted in real mode.
- Broker status `provider` is `commandcode` in real mode and `poda-fake-upstream` in fake mode.
- Live acceptance now requires a successful turn before considering a summary generative (`response_generative_observed` is false for failed `Pi exited ...` summaries), and reports separate checks/reasons for provider attempt, request sent, response headers received, completed provider call, and observed usage. `real_provider_call_observed` requires a completed record with a sent request, response headers, and observed usage.

## 4. Offline real-transport acceptance

New focused test: `test/poda-p07-5-real-transport.test.ts`, using the **actual operational broker script and actual `PROXY_SCRIPT` inside Docker**, a controlled local TLS upstream (no generative provider, fictitious credential) aliased as `api.commandcode.ai` on the isolated proxy network, and a controlled worker client container. The egress proxy is disconnected from the public bridge during the test so a misresolution cannot reach the real endpoint. Test fixtures: `test/fixtures/poda-transport/` (test-only CA/server cert with SAN `api.commandcode.ai`, upstream/client scripts).

Verified offline:

- CONNECT response `200`, TLS handshake authorized (`TLSv1.3`), HTTP POST sent over the tunnel, response headers `200`, first byte, streaming SSE, usage parsed (`input=123`, `cached=7`, `output=45`, gross `168`, new `161`), provider/model/response-id observed.
- Missing usage fails closed (`provider_usage_unobserved`, conservative charge).
- Provider HTTP 503 returns fast sanitized 502 to worker; private provider body marker is not persisted or returned.
- Connection closed after request returns fast 502; no indefinite wait.
- Response-header hang triggers `transport_timeout:response_headers` (504 to worker, accounting phase telemetry) instead of waiting for the global deadline.
- Slow-stream cancellation destroys transport, settles `cancelled` with conservative charge, records `first_byte_received`/`streamingObserved`/`cancel_requested`/`cancelled`.
- Pre-send proxy failure records `providerAttempted=true`, `requestSent=false`, `realProviderCalls=0`, `settlement=reservation_released_before_send`, zero settled tokens.
- Fictitious credential absent from all mission files; no real provider connection made.

## 5. Other verification

- Focused tests: quota, B1–B6 controls, broker, live readiness, real transport, mission tests.
- Full suite and five gates: see final delivery evidence.
- No budget change: LIVE 003 remains at 20,000 gross / 8,000 new / 180 s / 1 turn / 1 process / 20 native events / `$0` additional / 1pp–0.5pp / 20%–25% reserves. No new LIVE execution or authorization prepared in this phase; no retry performed. `service_window_unpinned` remains; no model revision attribution (1214 or otherwise).
