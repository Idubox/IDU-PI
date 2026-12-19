# PODA v0.1 — cierre de bloqueos B1–B6 y corrección del observador

Estado: **bloqueos B1–B6 cerrados en código y aceptación offline; NO activado**. No se ejecutó inferencia real, no se activó el presupuesto/política LIVE, no se creó P07-A, no se implementó el observador y no se modificó configuración global, `main` ni historial.

Commits independientes:

- `6ef4f8e` — `feat(poda): close v0.1 activation blockers B1-B6 (#795)`
- `fa5ff9c` — `fix(poda): evaluate observer acceptance outside the candidate process (#795)`
- commit de documentación/procedimiento seguro de autorización.

El build canónico es el worktree explícito `node dist/src/cli.js`; el shim global `idu-pi` puede apuntar a un build viejo de `main` y no se modifica.

## 1. Matriz B1–B6

| Bloqueo | Implementación positiva | Controles negativos / adversariales | Evidencia |
| --- | --- | --- | --- |
| B1 — CommandCode real, credential experimental, entrada segura | `p04-3-a-pilot.ts` añade `probeCommandCodeBillingCheckWithKey`; `p05-1-continuity-pilot.ts` añade `createCommandCodeQuotaReaderFromKey` y `checkCommandCodeBillingGateForP051WithKey`. `poda mission run` lee la credencial ficticia/experimental solo de stdin (`--credential-stdin`), construye lectores reales de cuota y gate de billing, y conecta runtime + broker desde el entry point. `prepare-live` vincula fingerprint SHA-256 de la credencial, nunca la credencial. | La credencial no se acepta por argv, entorno, archivo ni historial; no hay recuperación de credenciales OpenCode Go ni mezcla de suscripciones. `readiness` exige `credentialFingerprintSha256` y `source: broker_stdin_only`. Rechazo de huella distinta, flag de entorno y snapshot viejo. `--offline-fixture` solo se permite junto a `--offline-rehearsal`; rehearsal solo admite upstream `fake_script`. | `test/poda-p07-5-live-readiness.test.ts`, `test/poda-p07-5-b1-b6-controls.test.ts`; auditoría offline `run-b1-b6-offline.mjs` (credencial ficticia por stdin, sin aparición en archivos/salida/argv/env). |
| B2 — Credencial fuera de `docker create` env | El broker lee la primera línea de stdin (`readline`) tras `docker start -i`; el manager la escribe por pipe y mantiene el pipe abierto. `PODA_PROVIDER_CREDENTIAL` ya no se pasa en `extraEnv`. Redes separadas: worker solo red interna; broker dual-homed; proxy de egress solo en red de proxy + bridge; worker sin red de proxy. | `docker inspect` del broker/proxy verifica que el secreto y `PODA_PROVIDER_CREDENTIAL` no aparecen en Env/Cmd/argv; se escanean todos los archivos del `missionDir` (journal, ledger, config, resultados) y no contienen el secreto; worker no recibe credencial; proxy no comparte la red interna del worker. | `test/poda-p07-5-b1-b6-controls.test.ts` (B2 Docker real, credencial ficticia `FAKE_CC_BROKER_SECRET_*`); `p07-5-operational-broker.ts`; informe offline `secretLeaks: []`. |
| B3 — Billing/cuota efectivos | `p07-5-live-billing.ts` reutiliza `P051CommandCodeBillingGateResult` y `readPodaQuotaWindows`: baseline, lectura fresca antes/después de cada turno y final; deltas acumulados 5h/semana; IDs de ventana (`resetsAt5h/Weekly`); reservas 20%/25%; topes 1pp/0.5pp; binding etiqueta de cuenta + fingerprint de credencial; exige `httpStatus===200`, `purchasedCredits===0`, `belowThreshold===false`, `windowLimitsLimited===true`, `monthlyCredits>=5`. | Falla cerrada ante snapshot/gate caducado (>10 min), stale, `purchasedCredits!==0`, `belowThreshold!==false`, `windowLimitsLimited!==true`, créditos mensuales insuficientes, delta negativo/aumento de restante, cambio de ventana/reset ambiguo, consumo acumulado sobre 1pp/0.5pp o baseline sin reserva+cap. | `test/poda-p07-5-b1-b6-controls.test.ts` B3 (positivo, gate malo, stale, reset ambiguo, exceso de cap); `p07-5-mission-runtime.ts` journal `billing_*`, ledger `providerUsagePpDelta`. |
| B4 — Build canónico y binding | `p07-5-build-identity.ts` exige `dist/src/cli.js`, calcula manifiesto SHA-256 de `dist/src/**/*.js`, `entrySha256`, `buildId`, `revisionSha`, estado de árbol (`clean`) y versión de Node. Activación y autorización vinculan `revisionSha`, `buildId`, `artifactManifestSha256`, entry point y `expectedTreeStatus: clean`. `mission_started` y el resultado registran la identidad; la autorización se verifica contra el build en ejecución. | Rechazo de build ausente/no compilado, árbol sucio, revisión distinta, manifiesto alterado, buildId distinto, entry point incorrecto o build no aprobado. El runtime rechaza antes de Docker si no puede observar la identidad del worktree. | `test/poda-p07-5-b1-b6-controls.test.ts` B4; `p07-5-build-identity.ts`; informe offline con `buildIdentity` contra HEAD limpio. |
| B5 — Autorización externa del operador | `p07-5-live-authorization.ts` define artefacto externo independiente del spec: `authorizationId`, `runId`, `operatorId`, `authorizationReference`, emisión/expiración, hashes del spec crudo (bytes efectivos) y canónico, contrato, presupuesto, política, herramientas, manifiesto de workspace, verificación, identidad de ejecutor, proveedor/cuenta/fingerprint, verifier hash, revisión aprobada, activación y build. Recalcula todos los hashes con el contenido efectivo. Exige `approved_revision` para todos los artefactos del verificador. Registro de un solo uso con lock atómico (`mkdir`) y escritura atómica rename. El spec no puede aprobarse a sí mismo; `PODA_ALLOW_REAL_PROVIDER=1` no autoriza. | Rechazo de mutaciones de spec/tools/workspace/verification, bytes crudos distintos, revocación de hash, expiración, `runId`/operador/referencia incoherentes, activación `env_flag`, fingerprint distinto, verificador `operator_artifact`, reutilización secuencial y concurrente. | `test/poda-p07-5-b1-b6-controls.test.ts` B5; `p07-5-live-authorization.ts`; procedimiento seguro en §4. |
| B6 — Aceptación mínima LIVE | `p07-5-first-mission.ts` genera nonce aleatorio en `input.txt` y criterio protegido `containsText`; el evaluador independiente comprueba el nonce en el archivo autorizado. `p07-5-live-acceptance.ts` exige: 1 turno generativo con respuesta no vacía, evidencia nativa de lectura de `input.txt` y escritura de `live-minimal-output.txt`, verificación independiente con criterio de nonce (`requiredFileContainsText`, sin ejecutar código candidato ni usar stdout candidato), uso de proveedor observado (input/cached/output >0), llamada real contabilizada, streaming observado, billing completo y limpieza efectiva. Identidad observada solo si el proveedor la emite; si falta queda `null`/`unavailable`, nunca se sustituye por la esperada; si difiere falla `mismatch`. Se mantiene `service_window_unpinned`, sin atribución 1214. | Rechazo de salida vacía, sin nonce protegido, nonce corto, sin lectura/escritura nativa, sin uso observado, sin streaming, identidad sustituida/incorrecta, sin gate de billing, `purchasedCredits!==0`, sin limpieza. `observedIdentity` del broker real comienza en `provider:null, model:null`. | `test/poda-p07-5-b1-b6-controls.test.ts` B6; `p07-5-live-acceptance.ts`; `p07-5-protected-evaluator.cjs` (`requiredFileContainsText`); `p07-5-operational-broker.ts`. |

### Presupuesto mínimo LIVE preservado (sin cambios)

`PODA_LIVE_MINIMAL_BUDGET`: 1 turno, 1 proceso generativo, 20,000 tokens brutos, 8,000 tokens nuevos, 180 s, 20 eventos nativos, $0 adicional, caps CommandCode 1pp (5h) / 0.5pp (semanal), reservas 20% / 25%.

No se afirma que $0 adicional esté garantizado por el proveedor: el endpoint de auto-reload de CommandCode es 404 y no es inspeccionable. B3 lo trata como riesgo económico residual y verifica `purchasedCredits`/`belowThreshold` como control de política, no como garantía del proveedor. Se distinguen créditos incluidos, gasto extra/adicional y costo API-equivalente.

## 2. Corrección de aceptación del observador (commit separado)

`p07-5-observer-acceptance.cjs` ya no carga el candidato en el proceso evaluador. El driver confiable:

1. genera tag/entradas aleatorias y las pasa por stdio JSON;
2. lanza `p07-5-observer-candidate-harness.cjs` en un proceso hijo separado con hooks de observación precargados (`p07-5-observer-observation.cjs`);
3. ignora el código de salida del hijo y solo acepta un mensaje estructurado `PODA_OBSERVER_CANDIDATE_RESULT:` cuyo nonce coincide;
4. emite un resultado estructurado `PODA_OBSERVER_DRIVER_RESULT:` para el evaluador protegido, que valida la salida esperada (tag, misión, agentes, respuestas, herramientas, secciones, costos separados, `unknown`, actualización incremental) sin ejecutar código del candidato.

Controles adversariales cubiertos: candidato vacío, `process.exit(0)`, `process.exitCode = 0` con error interno, y declaración falsa `inferenceConsumedByObserver:false` junto a una llamada `fetch` real. Los hooks de Node son observación, **no aislamiento del SO**; los controles efectivos externos son el contenedor de verificación (`--network none`, rootfs read-only, sin credenciales) y el proceso evaluador protegido separado. No se implementó el observador.

## 3. Aceptación integral offline (entry point real, build del worktree)

Comando exacto (ejecutado con árbol limpio tras el commit final de código):

```powershell
$env:PSModulePath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules;$env:ProgramFiles\WindowsPowerShell\Modules;$env:ProgramFiles\PowerShell\7\Modules"
Set-Location "C:\Users\elmas\cross-cli-worktrees\issue-795-stock-capsule"
node dist/src/cli.js --version
node scripts\poda-p07-5\run-b1-b6-offline.mjs --output "C:\Users\elmas\poda-runs\p07-5\b1-b6-offline"
```

El script usa explícitamente `node dist/src/cli.js poda mission run`, credencial ficticia por stdin (`--credential-stdin`), upstream `fake_script` con `--offline-rehearsal --offline-fixture`, autorización externa de un solo uso y escaneo de fuga del secreto. El informe queda en `C:\Users\elmas\poda-runs\p07-5\b1-b6-offline\b1-b6-offline-report.json` e incluye: estado `completed`, verificación independiente, Pellizco, billing/cuota, identidad de build, lectura/escritura nativa, cero llamadas reales, limpieza, ausencia de secreto y rechazo de reutilización/ausencia de autorización.

## 4. Procedimiento seguro de autorización (PowerShell; no ejecutado)

Requisitos: commit aprobado, árbol limpio, build actualizado (`node node_modules/typescript/bin/tsc -p tsconfig.json`), contrato mínimo preparado con `prepare-live`, credencial experimental de CommandCode disponible solo para el operador. La credencial se pide con `Read-Host -AsSecureString`, se pasa por stdin al proceso hijo y se elimina al terminar; nunca va por argv, entorno, archivo, log ni historial.

```powershell
$env:PSModulePath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules;$env:ProgramFiles\WindowsPowerShell\Modules;$env:ProgramFiles\PowerShell\7\Modules"
Set-Location "C:\Users\elmas\cross-cli-worktrees\issue-795-stock-capsule"
$repo = "C:\Users\elmas\cross-cli-worktrees\issue-795-stock-capsule"
$runs = "C:\Users\elmas\poda-runs\p07-5\activation"
New-Item -ItemType Directory -Force -Path $runs | Out-Null

$operator = "<OPERATOR_ID>"
$ref = "PODA-LIVE-MINIMAL-B1-B6"
$runId = "poda-live-run-$(Get-Date -Format 'yyyyMMdd-HHmmss')"

node node_modules/typescript/bin/tsc -p tsconfig.json
$head = (git rev-parse HEAD).Trim()
node dist/src/cli.js poda mission prepare-live --approved-revision $head --source $repo --operator $operator --authorize $ref --output $runs --json

$sec = Read-Host -Prompt "CommandCode experimental credential" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try {
  $cred = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
try {
  $cred | node scripts\poda-p07-5\create-live-authorization.mjs `
    --mission "$runs\poda-live-minimal-d0.mission.json" `
    --repo $repo `
    --run-id $runId `
    --operator $operator `
    --authorization-ref $ref `
    --account-label "commandcode-experimental" `
    --approved-revision $head `
    --expires-minutes 10 `
    --output "$runs\poda-live-authorization-$runId.json"
} finally {
  Remove-Variable cred -ErrorAction SilentlyContinue
}

# Ejecución LIVE real (NO ejecutada en esta entrega; requiere autorización explícita):
$sec = Read-Host -Prompt "CommandCode experimental credential" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try { $cred = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
try {
  $cred | node dist/src/cli.js poda mission run `
    --mission "$runs\poda-live-minimal-d0.mission.json" `
    --authorize $ref --operator $operator `
    --authorization-file "$runs\poda-live-authorization-$runId.json" `
    --credential-stdin --follow
} finally {
  Remove-Variable cred -ErrorAction SilentlyContinue
}
```

Notas: `create-live-authorization.mjs` usa el reader de cuota y el gate de billing existentes con la credencial recibida por stdin, exige snapshot fresco (<10 min) y gate seguro, recalcula hashes desde los bytes efectivos del spec, valida contra la identidad de build del worktree y se niega a escribir si la credencial apareciera en la salida. La autorización expira (10 min por defecto), es de un solo uso y el registro por defecto es el del host (`getIduHome()/poda/live-authorization-registry.json`); puede fijarse explícitamente con `--authorization-registry <archivo>` en `mission run`. Si se necesita ensayar el procedimiento sin red, añadir `--offline-fixture <fixture.json>` al script y usar el contrato/upstream de rehearsal.

## 5. Bloqueos residuales

1. **Activación real no ejecutada**: no hay llamada real a CommandCode, ni stream/usage/identidad observados por el proveedor; la primera conexión real sigue requiriendo autorización explícita y credencial experimental.
2. **Riesgo de auto-reload**: endpoint 404 no inspeccionable; `$0 adicional` es tope de política monitoreado por `purchasedCredits`/`belowThreshold`, no garantía del proveedor.
3. **Identidad de modelo/servicio**: `service_window_unpinned` y `modelRevisionAttribution: "none"`; si el proveedor no ecoa identidad, la aceptación B6 la reporta `unavailable` (no se fabrica 1214 ni otro valor).
4. **Presupuesto/política LIVE**: no activados; el presupuesto mínimo permanece inactivo hasta decisión explícita del operador.
5. **Observador**: su implementación sigue siendo la primera misión real, no parte de esta entrega.
6. **Aislamiento Node**: los hooks de observación del observador no son sandbox del SO; el aislamiento efectivo depende del contenedor de verificación y del evaluador separado.

## 6. Verificación

- `node node_modules/typescript/bin/tsc -p tsconfig.json` — OK.
- `node --test --test-concurrency=1 dist/test/poda-p07-5-*.test.js` — suite P07.5 enfocada.
- `node scripts/run-tests-isolated.mjs` — suite completa (ver salida de la entrega).
- Cinco gates del repositorio (ver salida de la entrega).
- Aceptación offline integral: ver §3 e informe `C:\Users\elmas\poda-runs\p07-5\b1-b6-offline\b1-b6-offline-report.json`.
- Artefactos preparados contra el HEAD final: `prepare-live` y `create-live-authorization.mjs` (si se usa modo fixture/offline para evidencia, sin red) bajo `C:\Users\elmas\poda-runs\p07-5\activation\`.

No activado: inferencia real, P07-A, autonomía/auto-reparación, montajes Engram reales, UI completa del observador, cambios en configuración global/`main`/historial.
