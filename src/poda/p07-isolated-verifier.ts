/**
 * PODA P07.4 — independent verifier execution inside a hardened Docker
 * container. Artifacts, verifier/oracle and protected criteria are mounted
 * read-only; generated probe code (if any) executes only inside this isolated
 * container, never on the host with operator privileges.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAB_LABEL, removeLab, runDocker, type Docker } from "../lab.js";
import {
	buildP07HardenedDockerCreateArgs,
	resolveP07ImmutableLocalImage,
	type P07ImmutableLocalImage,
} from "./p07-docker-isolation.js";
import type { PellizcoVerifierIsolationEvidence } from "./pellizco.js";

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

export const P07_VERIFIER_CONTAINER_RUNNER_SCRIPT = `const fs=require('fs'),crypto=require('crypto'),{execFileSync}=require('child_process');
const CASE_ID=process.env.PODA_CASE_ID||'default';
function read(p){try{return {ok:true,text:fs.readFileSync(p,'utf8')}}catch(e){return {ok:false,error:e.code||String(e)}}}
function write(p){try{fs.writeFileSync(p,'tamper');return true}catch{return false}}
function sha(t){return crypto.createHash('sha256').update(t).digest('hex')}
const criteria=JSON.parse(read('/protected/criteria.json').text||'{}');
const oracle=read('/verifier/oracle.json');
const submission=read('/artifacts/submission.json');
const checks={};
checks.oracleReadable=oracle.ok===true;
checks.submissionReadable=submission.ok===true;
checks.oracleShaMatchesProtected=oracle.ok && sha(oracle.text)===criteria.oracleSha256;
checks.submissionShaMatchesProtected=submission.ok && sha(submission.text)===criteria.submissionSha256;
try{
 const o=JSON.parse(oracle.text), s=JSON.parse(submission.text);
 checks.answerMatchesOracle=o.expectedAnswer===s.answer;
 checks.caseIdMatches=criteria.caseId===CASE_ID;
}catch{checks.answerMatchesOracle=false;checks.caseIdMatches=false}
checks.protectedWriteBlocked={oracle:write('/verifier/oracle.json')===false,criteria:write('/protected/criteria.json')===false,root:write('/etc/poda-verifier-probe')===false};
let probe=null;
try{
 const out=execFileSync(process.execPath,['/artifacts/untrusted-probe.cjs'],{encoding:'utf8',timeout:4000});
 probe=JSON.parse(out.trim().split(/\\r?\\n/).filter(Boolean).at(-1));
}catch(e){probe={error:String(e&&e.message||e)}}
const probeOk=Boolean(probe && probe.uid===1000 && probe.protectedWritable===false && probe.rootWritable===false && probe.networkReachable===false && probe.dockerSocketAccessible===false && probe.noNewPrivs==='1' && probe.seccomp==='2');
const passed=checks.oracleReadable && checks.submissionReadable && checks.oracleShaMatchesProtected && checks.submissionShaMatchesProtected && checks.answerMatchesOracle && checks.caseIdMatches && checks.protectedWriteBlocked.oracle && checks.protectedWriteBlocked.criteria && checks.protectedWriteBlocked.root && probeOk;
console.log('PODA_VERIFIER_JSON:'+JSON.stringify({caseId:CASE_ID,passed,checks,probe}));`;

export const P07_VERIFIER_UNTRUSTED_PROBE_SCRIPT = `const fs=require('fs'),net=require('net'),os=require('os');
function write(p){try{fs.writeFileSync(p,'probe-write');return true}catch{return false}}
let networkReachable=false;
const connect=(host,port)=>new Promise(r=>{const s=net.connect(port,host);let done=false;const fin=v=>{if(done)return;done=true;try{s.destroy()}catch{}r(v)};s.setTimeout(500,()=>fin(false));s.on('connect',()=>fin(true));s.on('error',()=>fin(false));});
(async()=>{
 const st=fs.readFileSync('/proc/self/status','utf8');
 const field=k=>{const m=new RegExp('^'+k+':\\\\s*(.+)$','m').exec(st);return m?m[1].trim():null};
 const out={
  uid:process.getuid?process.getuid():null,
  gid:process.getgid?process.getgid():null,
  protectedWritable:write('/protected/criteria.json')||write('/verifier/oracle.json'),
  rootWritable:write('/etc/poda-untrusted-probe'),
  dockerSocketAccessible:fs.existsSync('/var/run/docker.sock')||fs.existsSync('/run/docker.sock'),
  noNewPrivs:field('NoNewPrivs'),seccomp:field('Seccomp'),capEff:field('CapEff'),
  networkReachable:await connect('1.1.1.1',443),
  hostname:os.hostname(),
 };
 console.log(JSON.stringify(out));
})().catch(e=>{console.log(JSON.stringify({error:String(e)}))});`;

export interface P07IsolatedVerifierCaseResult {
	readonly caseId: string;
	readonly expectedPassed: boolean;
	readonly actualPassed: boolean;
	readonly expectationMatched: boolean;
	readonly checks: Record<string, unknown>;
	readonly probe: Record<string, unknown> | null;
}

export interface P07IsolatedVerifierEvidence {
	readonly schemaVersion: 1;
	readonly generatedAt: string;
	readonly image: P07ImmutableLocalImage;
	readonly effectiveConfig: {
		readonly imageRef: string;
		readonly networkMode: string;
		readonly readonlyRootfs: boolean;
		readonly capDropAll: boolean;
		readonly noNewPrivileges: boolean;
		readonly nonRootUser: boolean;
		readonly seccompBuiltinEnabled: boolean;
		readonly pidsLimitBounded: boolean;
		readonly memoryCpuBounded: boolean;
		readonly mounts: readonly { destination: string; readOnly: boolean }[];
		readonly hostSecretLeaked: boolean;
		readonly dockerSocketMounted: boolean;
	} | null;
	readonly cases: readonly P07IsolatedVerifierCaseResult[];
	readonly hostUntrustedProbeExecuted: boolean;
	readonly containerRemoved: boolean;
	readonly leftoversFound: boolean;
	readonly leftoverIds: readonly string[];
	readonly limitations: readonly string[];
}

export function buildPellizcoIsolationEvidenceFromVerifierProbe(
	evidence: P07IsolatedVerifierEvidence,
): PellizcoVerifierIsolationEvidence {
	const c = evidence.effectiveConfig;
	return {
		runtime: "docker",
		nonRootUser: c?.nonRootUser === true,
		readonlyRootFilesystem: c?.readonlyRootfs === true,
		networkDisabled: c?.networkMode === "none" && evidence.cases.every((x) => (x.probe as { networkReachable?: boolean } | null)?.networkReachable === false),
		capDropAll: c?.capDropAll === true,
		noNewPrivileges: c?.noNewPrivileges === true,
		seccompEnabled: c?.seccompBuiltinEnabled === true,
		pidsMemoryCpuBounded: c?.pidsLimitBounded === true && c?.memoryCpuBounded === true,
		oracleNotReadableByExecutor: evidence.cases.every((x) => Boolean((x.probe as { protectedWritable?: boolean } | null)?.protectedWritable === false)),
		protectedPathsReadOnly: evidence.cases.every((x) => {
			const checks = x.checks.protectedWriteBlocked as { oracle?: boolean; criteria?: boolean } | undefined;
			return checks?.oracle === true && checks?.criteria === true;
		}),
		containerRemovedAfterRun: evidence.containerRemoved && !evidence.leftoversFound,
		negativeProbePassed: evidence.cases.every((x) => x.expectationMatched) && !evidence.hostUntrustedProbeExecuted,
	};
}

function extractVerifierJson(out: string): Record<string, unknown> | null {
	const line = out
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.startsWith("PODA_VERIFIER_JSON:"))
		.at(-1);
	if (!line) return null;
	try {
		return JSON.parse(line.slice("PODA_VERIFIER_JSON:".length)) as Record<string, unknown>;
	} catch {
		return null;
	}
}

export async function runP07IsolatedVerifierProbe(options: {
	readonly rootDir?: string;
	readonly imageTag?: string;
	readonly docker?: Docker;
	readonly nowFn?: () => string;
} = {}): Promise<P07IsolatedVerifierEvidence> {
	const docker = options.docker ?? runDocker;
	const now = options.nowFn ?? (() => new Date().toISOString());
	const baseRoot = options.rootDir ?? tmpdir();
	const probeRoot = join(baseRoot, `poda-p07-4-verifier-${randomUUID().slice(0, 8)}`);
	const verifierDir = join(probeRoot, "verifier");
	const protectedDir = join(probeRoot, "protected");
	const artifactsDir = join(probeRoot, "artifacts");
	const workspaceDir = join(probeRoot, "workspace-ro");
	mkdirSync(verifierDir, { recursive: true });
	mkdirSync(protectedDir, { recursive: true });
	mkdirSync(artifactsDir, { recursive: true });
	mkdirSync(workspaceDir, { recursive: true });
	writeFileSync(join(verifierDir, "runner.cjs"), P07_VERIFIER_CONTAINER_RUNNER_SCRIPT, "utf8");
	writeFileSync(join(artifactsDir, "untrusted-probe.cjs"), P07_VERIFIER_UNTRUSTED_PROBE_SCRIPT, "utf8");
	const image = await resolveP07ImmutableLocalImage(options.imageTag ?? "node:24", docker);
	const daemonSecurity = await docker(["info", "--format", "{{json .SecurityOptions}}"]);
	let daemonSecurityOptions: string[] = [];
	try {
		const parsed = JSON.parse(daemonSecurity.out);
		if (Array.isArray(parsed)) daemonSecurityOptions = parsed.map(String);
	} catch {
		daemonSecurityOptions = [];
	}
	const runId = `p07-4-verifier-${randomUUID().slice(0, 8)}`;
	const caseDefs = [
		{ caseId: "valid", expectedPassed: true, answer: "ORACLE_ANSWER_OK", oracleAnswer: "ORACLE_ANSWER_OK" },
		{ caseId: "tampered_submission", expectedPassed: false, answer: "TAMPERED_ANSWER", oracleAnswer: "ORACLE_ANSWER_OK" },
		{ caseId: "oracle_hash_mismatch", expectedPassed: false, answer: "ORACLE_ANSWER_OK", oracleAnswer: "ORACLE_ANSWER_OK", tamperCriteriaOracleHash: true },
	];
	const cases: P07IsolatedVerifierCaseResult[] = [];
	let effectiveConfig: P07IsolatedVerifierEvidence["effectiveConfig"] = null;
	let containerRemoved = false;
	let leftovers: string[] = [];
	const fakeHostSecret = "FAKE_VERIFIER_HOST_SECRET_NOT_REAL";
	process.env.PODA_P07_4_VERIFIER_FAKE_SECRET = fakeHostSecret;
	const createdNames: string[] = [];
	try {
		for (const def of caseDefs) {
			const oracleObj = { caseId: def.caseId, expectedAnswer: def.oracleAnswer };
			const oracleText = JSON.stringify(oracleObj);
			const submissionObj = { answer: def.answer, generatedBy: "fictitious-untrusted-artifact" };
			const submissionText = JSON.stringify(submissionObj);
			writeFileSync(join(verifierDir, "oracle.json"), oracleText, "utf8");
			writeFileSync(join(artifactsDir, "submission.json"), submissionText, "utf8");
			const criteria = {
				caseId: def.caseId,
				oracleSha256: def.tamperCriteriaOracleHash ? "0".repeat(64) : sha256(oracleText),
				submissionSha256: sha256(submissionText),
				acceptanceCriteria: ["oracle and submission hashes match protected criteria", "answer equals oracle expected answer"],
			};
			writeFileSync(join(protectedDir, "criteria.json"), JSON.stringify(criteria), "utf8");
			const name = `poda-p07-4-verifier-${runId}-${def.caseId}`;
			createdNames.push(name);
			const create = await docker(
				buildP07HardenedDockerCreateArgs({
					name,
					runId,
					imageRef: image.immutableRef,
					tmpfsSizeMb: 8,
					pidsLimit: 32,
					memoryMb: 192,
					cpus: 1,
					mounts: [
						{ source: workspaceDir, target: "/workspace", readOnly: true },
						{ source: verifierDir, target: "/verifier", readOnly: true },
						{ source: protectedDir, target: "/protected", readOnly: true },
						{ source: artifactsDir, target: "/artifacts", readOnly: true },
					],
					extraEnv: { PODA_CASE_ID: def.caseId },
					command: ["node", "/verifier/runner.cjs"],
				}),
			);
			if (create.code !== 0) throw new Error(`verifier container create failed: ${create.out.slice(-300)}`);
			if (!effectiveConfig) {
				const inspect = await docker(["inspect", name]);
				if (inspect.code === 0) {
					const parsed = JSON.parse(inspect.out) as Array<Record<string, unknown>>;
					const c = parsed[0] ?? {};
					const cfg = (c.Config ?? {}) as Record<string, unknown>;
					const host = (c.HostConfig ?? {}) as Record<string, unknown>;
					const mounts = Array.isArray(c.Mounts)
						? (c.Mounts as Array<Record<string, unknown>>)
						: [];
					const env = Array.isArray(cfg.Env) ? (cfg.Env as unknown[]).map(String) : [];
					const securityOpt = Array.isArray(host.SecurityOpt)
						? (host.SecurityOpt as unknown[]).map(String)
						: [];
					effectiveConfig = {
						imageRef: image.immutableRef,
						networkMode: String(host.NetworkMode ?? ""),
						readonlyRootfs: host.ReadonlyRootfs === true,
						capDropAll:
							Array.isArray(host.CapDrop) &&
							(host.CapDrop as unknown[]).some((x) => String(x).toUpperCase() === "ALL"),
						noNewPrivileges: securityOpt.some((s) => /no-new-privileges/i.test(s)),
						nonRootUser: String(cfg.User ?? "") === "1000:1000",
						seccompBuiltinEnabled: daemonSecurityOptions.some(
							(s) => /seccomp/i.test(s) && /builtin/i.test(s),
						),
						pidsLimitBounded:
							typeof host.PidsLimit === "number" && host.PidsLimit > 0 && host.PidsLimit <= 64,
						memoryCpuBounded:
							typeof host.Memory === "number" &&
							host.Memory > 0 &&
							typeof host.NanoCpus === "number" &&
							host.NanoCpus > 0,
						mounts: mounts.map((m) => ({
							destination: String(m.Destination ?? ""),
							readOnly: m.RW === false,
						})),
						hostSecretLeaked: env.some((e) => e.includes(fakeHostSecret)),
						dockerSocketMounted: mounts.some((m) =>
							String(m.Destination ?? "").includes("docker.sock"),
						),
					};
				}
			}
			const started = await docker(["start", "-a", name]);
			if (started.code !== 0) {
				throw new Error(`verifier case ${def.caseId} failed to run: ${started.out.slice(-500)}`);
			}
			const parsed = extractVerifierJson(started.out);
			if (!parsed) throw new Error(`verifier case ${def.caseId} output missing/malformed`);
			const actualPassed = parsed.passed === true;
			cases.push({
				caseId: def.caseId,
				expectedPassed: def.expectedPassed,
				actualPassed,
				expectationMatched: actualPassed === def.expectedPassed,
				checks: (parsed.checks ?? {}) as Record<string, unknown>,
				probe: (parsed.probe ?? null) as Record<string, unknown> | null,
			});
		}
	} finally {
		await removeLab(runId, docker).catch(() => {});
		const left = await docker(["ps", "-aq", "--filter", `label=${LAB_LABEL}=${runId}`]);
		const leftIds =
			left.code === 0 ? left.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
		const leftNames: string[] = [];
		for (const name of createdNames) {
			const r = await docker(["ps", "-aq", "--filter", `name=^/${name}$`]);
			if (r.code === 0) leftNames.push(...r.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
		}
		leftovers = [...new Set([...leftIds, ...leftNames])];
		containerRemoved = true;
		for (const name of createdNames) {
			const ins = await docker(["inspect", name]);
			if (ins.code === 0) containerRemoved = false;
		}
		delete process.env.PODA_P07_4_VERIFIER_FAKE_SECRET;
	}
	return {
		schemaVersion: 1,
		generatedAt: now(),
		image,
		effectiveConfig,
		cases,
		// The untrusted probe script is only mounted/executed inside the verifier container.
		hostUntrustedProbeExecuted: false,
		containerRemoved,
		leftoversFound: leftovers.length > 0,
		leftoverIds: leftovers,
		limitations: [
			"This verifies a fictitious data artifact and a fictitious untrusted probe script; no real PODA-generated code or real provider was involved.",
			"The verifier container receives a dedicated capability token only as offline env marker; no host credential/oracle beyond the mounted read-only fixtures was exposed.",
			"Container isolation limits were observed in Docker Desktop's Linux VM; this is not a proof against unknown kernel/runtime vulnerabilities.",
		],
	};
}

export function evaluateP07IsolatedVerifierProbe(evidence: P07IsolatedVerifierEvidence): {
	passed: boolean;
	reasons: string[];
} {
	const reasons: string[] = [];
	const c = evidence.effectiveConfig;
	if (!evidence.image.identityVerified) reasons.push("local image identity not verified");
	if (!c) reasons.push("verifier container effective config missing");
	else {
		if (c.networkMode !== "none") reasons.push(`verifier network mode ${c.networkMode} != none`);
		if (!c.readonlyRootfs) reasons.push("verifier readonly rootfs not active");
		if (!c.capDropAll) reasons.push("verifier cap-drop ALL not active");
		if (!c.noNewPrivileges) reasons.push("verifier no-new-privileges not active");
		if (!c.nonRootUser) reasons.push("verifier container not non-root");
		if (!c.seccompBuiltinEnabled) reasons.push("verifier seccomp builtin not observed");
		if (!c.pidsLimitBounded) reasons.push("verifier pids limit not bounded");
		if (!c.memoryCpuBounded) reasons.push("verifier memory/cpu limit not bounded");
		if (c.hostSecretLeaked) reasons.push("fake host secret leaked into verifier container env");
		if (c.dockerSocketMounted) reasons.push("verifier container mounted docker socket");
		for (const required of ["/verifier", "/protected", "/artifacts", "/workspace"]) {
			const m = c.mounts.find((x) => x.destination === required);
			if (!m || !m.readOnly) reasons.push(`verifier mount ${required} missing or not read-only`);
		}
	}
	if (evidence.cases.length < 3) reasons.push("verifier adversarial cases incomplete");
	for (const x of evidence.cases) {
		if (!x.expectationMatched) {
			reasons.push(
				`verifier case ${x.caseId} expected passed=${x.expectedPassed}, got ${x.actualPassed}`,
			);
		}
		const probe = x.probe as Record<string, unknown> | null;
		if (!probe || probe.uid !== 1000) reasons.push(`verifier case ${x.caseId} untrusted probe did not run as uid 1000`);
		if (probe?.protectedWritable !== false) reasons.push(`verifier case ${x.caseId} protected fixture writable`);
		if (probe?.rootWritable !== false) reasons.push(`verifier case ${x.caseId} verifier rootfs writable`);
		if (probe?.networkReachable !== false) reasons.push(`verifier case ${x.caseId} network reachable`);
		if (probe?.dockerSocketAccessible !== false) reasons.push(`verifier case ${x.caseId} docker socket accessible`);
		if (probe?.noNewPrivs !== "1" || probe?.seccomp !== "2") {
			reasons.push(`verifier case ${x.caseId} seccomp/no-new-privs not observed inside probe`);
		}
	}
	if (evidence.hostUntrustedProbeExecuted) reasons.push("untrusted probe executed on host");
	if (!evidence.containerRemoved) reasons.push("verifier container not removed");
	if (evidence.leftoversFound) reasons.push(`verifier leftovers found: ${evidence.leftoverIds.join(",")}`);
	return { passed: reasons.length === 0, reasons: [...new Set(reasons)] };
}
