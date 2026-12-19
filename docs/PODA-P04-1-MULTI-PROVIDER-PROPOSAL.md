# PODA P04.1 — Propuesta de Validación Multi-Proveedor (Sin Ejecución Todavía)

> **Estado:** Propuesta experimental offline (**`US$0,00`**, cero llamadas a modelos, cero cuota consumida). Requiere aprobación explícita del operador antes de iniciar cualquier ejecución real.
> **Base del embudo offline observado:** `848` tuplas descubiertas -> `845` disponibles (tras bloquear `3` entradas `local/*` sin verificación de egreso/daemon) -> `711` verificadas -> `657` autorizadas -> `610` compatibles en `S0` / `582` compatibles en `S1` (aislamiento MCP selectivo).

---

## 1. Objetivo de la Comparación

Comprobar empíricamente si el selector predictivo `P04.1` mejora la tasa de **misiones completadas por costo total ajustado por disponibilidad** frente a depender únicamente del endpoint público gratuito de OpenCode (donde el piloto `ac88afb` sufrió HTTP `429 FreeUsageLimitError` tras ~`147,6k` tokens nuevos), **separando estrictamente cambio de proveedor, cambio de arnés y cambio de modelo**.

---

## 2. Brazos Propuestos (Diseño Pareado en Bloques Contrabalanceados)

Manteniendo `S0` / `R0+R1` (`D-L0-RESOLVE` ya corregido en revisión `p03.3.1-f2v2.1`) sobre datos sintéticos `D0` y el verificador externo determinista sin LLM:

| Brazo | Arnés (`harness`) | Proveedor (`provider`) | Modelo (`profileModel`) | Eje que varía vs Línea Base | Estado cápsula y cuota offline observada |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **A (Base)** | `opencode` (`2.5.1`) | `opencode` (Zen free) | `opencode/deepseek-v4.1-flash-free` | Referencia (sujeto a límites HTTP 429) | `certified` · Cuota headless `unknown` · `$0/$0` |
| **B (Solo Proveedor: Suscripción Go)** | `opencode` (`2.5.1`) | `opencode-go` (plan) | `opencode-go/deepseek-v4.1-flash` | **Solo proveedor** (`harness` y `canonicalModel` constantes) | `certified` · Plan OpenCode Go (API eq ref `$0,15/$0,60` 1M) |
| **C (Solo Proveedor: API ultra-económica)** | `opencode` (`2.5.1`) | `openrouter` (API) | `openrouter/deepseek/deepseek-v4.1-flash-1017` | **Solo proveedor** + revisión `1017` (`$0,02/$0,20` 1M) | `certified` · Medición monetaria directa por uso |
| **D1 (Gateway CommandCode en OpenCode)** | `opencode` (`2.5.1`) | `commandcode` | `commandcode/deepseek/deepseek-v4.1-flash` | **Solo proveedor** (`commandcode` API) | `certified` · Créditos plan (`100%` 5h / `96,92%` semanal) |
| **D2 (Arnés CommandCode nativo `S0`)** | `commandcode` (`cmdc`) | `command-code` | `deepseek/deepseek-v4.1-flash` | **Arnés + proveedor** (solo en `S0` sin `S1` MCP) | **`partial` isolation** (bloqueado automáticamente en `S1`) |

> **Nota crítica sobre equivalencia:** Aunque `deepseek-v4.1-flash` figura con nombre comercial compartido entre OpenCode Zen, OpenCode Go, CommandCode y OpenRouter (`1017`), `selectMultiProviderCandidates` emite `commercialNameWarning` y prohíbe asumir identidad de latencia, caché, retención o disponibilidad sin medirlo.

---

## 3. Protocolo de Aislamiento, Controles y Presupuesto Proyectado

1. **Revisión experimental independiente (`P033_F2V2_REVISION_BOUNDARY`):** Identificador nuevo (`p04.1-multiprov-v1`), **nunca mezclado** con `p03.3-f2v2-ac88afb-20261213-223500` ni con `F2-v1`.
2. **Corpus recomendado inicial:** Iniciar completando primero Bloque 3 (`holdout_2_namespace_dyn`) + repetición balanceada en `f2v2_base` y `holdout_1_alias_barrel` (`D0` sintético exclusivamente).
3. **Verificación previa obligatoria de credenciales y tarifa:**
   - En `opencode` `sanitized-home`, solo habilitar la clave explícitamente autorizada para el brazo correspondiente (impidiendo fallback accidental a cuentas no autorizadas).
   - Confirmar cuota activa pre/post turno en `CommandCode` (`api.commandcode.ai/alpha/billing/credits`, piso mínimo de reserva `20%`) y saldo/techo duro en API OpenRouter.
4. **Estimación conservadora de presupuesto (orientativa, no aprobada aún):**
   - `3` bloques × `4` brazos principales (`A`, `B`, `C`, `D1`/`D2` según `S0`/`S1`) = `12` procesos agente máximo.
   - Bajo el consumo típico observado en `ac88afb` (~`20k`–`27k` tokens nuevos / ~`164k`–`198k` brutos por corrida):
     - **Brazo C (OpenRouter `$0,02 / $0,20` por 1M):** `< US$0,05` totales estimados para 3–5 corridas (`ceiling` reactivo duro propuesto: `US$0,25` en cuenta dedicada, con aborto fail-closed inmediato ante cualquier exceso).
     - **Brazo B (OpenCode Go) y D1/D2 (CommandCode):** consumo sobre planes existentes (`meteredCostUsd: null`), con `<= 5 pp` de consumo máximo semanal autorizado y cero fallback a APIs no aprobadas.
5. **Criterios de parada (*fail-closed* sin reintentos):** Cualquier HTTP `429`, error de aislamiento, fuga de credenciales o mismatch entre plan y cápsula detiene el bloque inmediatamente registrando disponibilidad y calidad por separado.
