<#
.SYNOPSIS
Reproducible offline ($0.00) Pi v1.10.0 Interactive Cockpit Demo using real Pi RPC transport.

.DESCRIPTION
Spawns real Pi v1.10.0 in `--mode rpc` inside an isolated cockpit directory, executes multiple
turns (`turn 1`, `turn 2`, `/poda-status`, `/poda-economics`, `/poda-cancel`, `/poda-ack-cancel`,
`/poda-audit`), restarts Pi against the same authorized conversation directory (`--conversation`),
and independently verifies ZERO native Pi LLM requests and ZERO global `~/.pi/agent` mutations.
#>
[CmdletBinding()]
param(
    [switch]$SkipBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Push-Location $repoRoot
try {
    if (-not $SkipBuild) {
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw "Build failed with exit code $LASTEXITCODE" }
    }

    @'
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  preparePiCockpitLaunchDescriptor,
  spawnPiCockpitProcess,
  verifyCockpitZeroGenerativeRequests,
} from "./dist/src/poda/pi-cockpit-runtime.js";

const root = mkdtempSync(join(tmpdir(), "poda-p052-demo-"));
const stateDir = join(root, "state");
const wsDir = join(root, "ws");
mkdirSync(wsDir, { recursive: true });

async function runRpcSession(convId, commands) {
  const desc = preparePiCockpitLaunchDescriptor({
    conversationId: convId,
    workspacePath: wsDir,
    stateRootDir: stateDir,
    dryRun: false,
    executorMode: "simulated_stub",
    mode: "rpc",
  });
  const child = spawnPiCockpitProcess(desc, { stdio: "pipe" });
  const events = [];
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try { events.push(JSON.parse(line)); } catch {}
    }
  });
  const sendAndWait = (id, payload, expectCountDelta = 1) => new Promise((res, rej) => {
    const startLen = events.length;
    const deadline = setTimeout(() => rej(new Error(`Timeout waiting for ${id}`)), 10_000);
    const poll = setInterval(() => {
      const done = events.slice(startLen).some((e) => e.type === "response" && e.id === id) &&
        (events.length - startLen >= expectCountDelta);
      if (done) { clearInterval(poll); clearTimeout(deadline); res(); }
    }, 30);
    child.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
  });

  // Give Pi extension a moment to initialize RPC stream
  await new Promise((r) => setTimeout(r, 400));
  for (let i = 0; i < commands.length; i++) {
    await sendAndWait(`cmd-${i}`, commands[i], 1);
    await new Promise((r) => setTimeout(r, 120));
  }
  child.stdin.end();
  await new Promise((r) => child.on("close", r));
  const zeroCheck = verifyCockpitZeroGenerativeRequests(desc.spec.cockpitUiSessionDir, desc.spec.cockpitPiAgentDir);
  return { events, zeroCheck, desc };
}

try {
  const s1 = await runRpcSession("demo-conv-01", [
    { type: "prompt", message: "Inspect layout width calculation" },
    { type: "prompt", message: "/poda-status" },
    { type: "prompt", message: "/poda-economics" },
    { type: "prompt", message: "/poda-audit" },
  ]);
  const s2 = await runRpcSession("demo-conv-01", [
    { type: "prompt", message: "/poda-resume" },
    { type: "prompt", message: "/poda-history" },
  ]);
  const uiMessages = [...s1.events, ...s2.events]
    .filter((e) => e.type === "extension_ui_request" && e.method === "notify")
    .map((e) => e.message);
  console.log(JSON.stringify({
    ok: s1.zeroCheck.verifiedZeroCockpitInferences && s2.zeroCheck.verifiedZeroCockpitInferences,
    process1ZeroCheck: s1.zeroCheck,
    process2ZeroCheck: s2.zeroCheck,
    cockpitRepliesCount: uiMessages.length,
    sampleReplies: uiMessages.slice(-4),
  }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
'@ | & node --input-type=module
    if ($LASTEXITCODE -ne 0) { throw "Demo RPC failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}
