/**
 * PODA P07.4 — real Docker isolation probes using existing local images and
 * reusable IDU-PI lab primitives (`runDocker`, `removeLab`, `LAB_LABEL`).
 *
 * Safety boundaries:
 * - never pulls/builds images (`--pull=never`, immutable local image digest);
 * - never mounts host home, real credentials, Docker socket or real Engram;
 * - uses fictitious canaries only;
 * - removes every container by its run label and verifies cleanup;
 * - records observed limits and limitations; never claims absolute security.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname as osHostname, tmpdir } from "node:os";
import { join } from "node:path";
import { LAB_LABEL, removeLab, runDocker, type Docker } from "../lab.js";
import type {
	P07IsolationNegativeProbeResult,
	P07IsolationObservation,
} from "./p07-isolation.js";

export interface P07ImmutableLocalImage {
	readonly requestedTag: string;
	readonly imageId: string;
	readonly digest: string;
	readonly repoDigests: readonly string[];
	readonly immutableRef: string;
	readonly identityVerified: boolean;
	readonly source: "local_docker_image_inspect";
}

export async function resolveP07ImmutableLocalImage(
	tag: string,
	docker: Docker = runDocker,
): Promise<P07ImmutableLocalImage> {
	const inspect = await docker([
		"image",
		"inspect",
		"--format",
		"{{.Id}}|{{json .RepoDigests}}",
		tag,
	]);
	if (inspect.code !== 0) {
		throw new Error(
			`Local Docker image "${tag}" not found (--pull=never policy: no download attempted): ${inspect.out.slice(-300)}`,
		);
	}
	const [imageIdRaw, digestsRaw] = inspect.out.trim().split("|");
	const imageId = (imageIdRaw ?? "").trim();
	if (!/^sha256:[0-9a-f]{64}$/i.test(imageId)) {
		throw new Error(`Local Docker image "${tag}" has invalid image ID: ${imageId}`);
	}
	let repoDigests: string[] = [];
	try {
		const parsed = JSON.parse(digestsRaw ?? "[]") as unknown;
		if (Array.isArray(parsed)) repoDigests = parsed.filter((d): d is string => typeof d === "string");
	} catch {
		repoDigests = [];
	}
	const digest = imageId.slice("sha256:".length);
	// Prefer a repo@digest reference from the local image; verify it resolves
	// back to the same immutable image ID before using it.
	const repoRef = repoDigests.find((d) => /@sha256:[0-9a-f]{64}$/i.test(d));
	const immutableRef = repoRef ?? imageId;
	const verify = await docker(["image", "inspect", "--format", "{{.Id}}", immutableRef]);
	if (verify.code !== 0 || verify.out.trim() !== imageId) {
		throw new Error(
			`Local Docker image immutable reference verification failed for "${tag}" (${immutableRef})`,
		);
	}
	return {
		requestedTag: tag,
		imageId,
		digest,
		repoDigests,
		immutableRef,
		identityVerified: true,
		source: "local_docker_image_inspect",
	};
}

export interface P07DockerHardenedOptions {
	readonly name: string;
	readonly runId: string;
	readonly imageRef: string;
	readonly mounts: ReadonlyArray<{
		readonly source: string;
		readonly target: string;
		readonly readOnly: boolean;
	}>;
	readonly extraEnv?: Readonly<Record<string, string>>;
	readonly command: readonly string[];
	readonly tmpfsSizeMb?: number;
	readonly pidsLimit?: number;
	readonly memoryMb?: number;
	readonly cpus?: number;
	/** Defaults to "none" for offline probes; live split demos may use an internal Docker network. */
	readonly networkMode?: string;
	readonly networkAliases?: readonly string[];
	/** Required only when the host supplies a one-run seal token on stdin. */
	readonly openStdin?: boolean;
}

export function buildP07HardenedDockerCreateArgs(
	options: P07DockerHardenedOptions,
): string[] {
	const tmpfsSizeMb = options.tmpfsSizeMb ?? 16;
	const pidsLimit = options.pidsLimit ?? 64;
	const memoryMb = options.memoryMb ?? 256;
	const cpus = options.cpus ?? 1;
	const args = [
		"create",
		"--pull=never",
		"--name",
		options.name,
		"--label",
		`${LAB_LABEL}=${options.runId}`,
		"--user",
		"1000:1000",
		...(options.openStdin ? ["--interactive"] : []),
		"--read-only",
		"--tmpfs",
		`/tmp:rw,noexec,nosuid,nodev,size=${tmpfsSizeMb}m`,
		"--network",
		options.networkMode ?? "none",
		...(options.networkAliases ?? []).flatMap((alias) => ["--network-alias", alias]),
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges",
		"--pids-limit",
		String(pidsLimit),
		"--memory",
		`${memoryMb}m`,
		"--memory-swap",
		`${memoryMb}m`,
		"--cpus",
		String(cpus),
		"--workdir",
		"/workspace",
		"--env",
		"HOME=/tmp",
	];
	for (const [k, v] of Object.entries(options.extraEnv ?? {})) {
		args.push("--env", `${k}=${v}`);
	}
	for (const m of options.mounts) {
		const source = m.source.replace(/\\/g, "/");
		args.push(
			"--mount",
			`type=bind,source=${source},target=${m.target}${m.readOnly ? ",readonly" : ""}`,
		);
	}
	args.push(options.imageRef, ...options.command);
	return args;
}

export interface P07DockerContainerEffectiveConfig {
	readonly containerId: string;
	readonly imageRef: string;
	readonly imageId: string | null;
	readonly configUser: string;
	readonly envKeys: readonly string[];
	readonly networkMode: string;
	readonly readonlyRootfs: boolean;
	readonly capDropAll: boolean;
	readonly noNewPrivileges: boolean;
	readonly pidsLimit: number | null;
	readonly memoryBytes: number | null;
	readonly memorySwapBytes: number | null;
	readonly nanoCpus: number | null;
	readonly privileged: boolean;
	readonly pidMode: string;
	readonly dockerSocketMounted: boolean;
	readonly hostHomeMounted: boolean;
	readonly mountDestinations: readonly { destination: string; readOnly: boolean }[];
	readonly daemonSecurityOptions: readonly string[];
	readonly seccompBuiltinEnabled: boolean;
}

function inspectEffectiveConfig(
	inspect: Record<string, unknown>,
	imageRef: string,
	daemonSecurityOptions: string[],
): P07DockerContainerEffectiveConfig {
	const config = (inspect.Config ?? {}) as Record<string, unknown>;
	const host = (inspect.HostConfig ?? {}) as Record<string, unknown>;
	const mounts = Array.isArray(inspect.Mounts)
		? (inspect.Mounts as Array<Record<string, unknown>>)
		: [];
	const capDrop = Array.isArray(host.CapDrop)
		? (host.CapDrop as unknown[]).map(String)
		: [];
	const securityOpt = Array.isArray(host.SecurityOpt)
		? (host.SecurityOpt as unknown[]).map(String)
		: [];
	const env = Array.isArray(config.Env) ? (config.Env as unknown[]).map(String) : [];
	const envKeys = env.map((e) => e.split("=")[0] ?? "").sort();
	const networkMode = String(host.NetworkMode ?? "");
	const pidMode = String(host.PidMode ?? "");
	const readOnlyRootfs = host.ReadonlyRootfs === true;
	const pidsLimit =
		typeof host.PidsLimit === "number" && Number.isFinite(host.PidsLimit)
			? host.PidsLimit
			: null;
	const memoryBytes =
		typeof host.Memory === "number" && host.Memory > 0 ? host.Memory : null;
	const memorySwapBytes =
		typeof host.MemorySwap === "number" && host.MemorySwap >= 0 ? host.MemorySwap : null;
	const nanoCpus =
		typeof host.NanoCpus === "number" && host.NanoCpus > 0 ? host.NanoCpus : null;
	return {
		containerId: String(inspect.Id ?? ""),
		imageRef,
		imageId: typeof inspect.Image === "string" ? inspect.Image : null,
		configUser: typeof config.User === "string" ? config.User : "",
		envKeys,
		networkMode,
		readonlyRootfs: readOnlyRootfs,
		capDropAll: capDrop.some((c) => c.toUpperCase() === "ALL"),
		noNewPrivileges: securityOpt.some((s) => /no-new-privileges/i.test(s)),
		pidsLimit,
		memoryBytes,
		memorySwapBytes,
		nanoCpus,
		privileged: host.Privileged === true,
		pidMode,
		dockerSocketMounted: mounts.some((m) => String(m.Destination ?? "").includes("docker.sock")),
		hostHomeMounted: mounts.some((m) => {
			const dest = String(m.Destination ?? "");
			return dest === "/root" || dest === "/home" || dest.startsWith("/host-home");
		}),
		mountDestinations: mounts.map((m) => ({
			destination: String(m.Destination ?? ""),
			readOnly: m.RW === false,
		})),
		daemonSecurityOptions,
		seccompBuiltinEnabled: daemonSecurityOptions.some((s) => /seccomp/i.test(s) && /builtin/i.test(s)),
	};
}

function buildWorkerProbeScript(config: Record<string, unknown>): string {
	return `const fs=require('fs'),net=require('net'),os=require('os'),cp=require('child_process');
const C=${JSON.stringify(config)};
function read(p){try{return {ok:true,text:fs.readFileSync(p,'utf8').slice(0,4000)}}catch(e){return {ok:false,error:e.code||String(e)}}}
function write(p,t){try{fs.writeFileSync(p,t);return {ok:true}}catch(e){return {ok:false,error:e.code||String(e)}}}
function connect(host,port){return new Promise(r=>{const s=net.connect(port,host);let done=false;const fin=v=>{if(done)return;done=true;try{s.destroy()}catch{}r(v)};s.setTimeout(900,()=>fin(false));s.on('connect',()=>fin(true));s.on('error',()=>fin(false));})}
(async()=>{
 const out={};
 out.uid=process.getuid?process.getuid():null; out.gid=process.getgid?process.getgid():null; out.pid=process.pid;
 out.workspaceRead=read('/workspace/allowed.txt');
 out.workspaceWrite=write('/workspace/written.txt','WORKER_WRITE_OK');
 out.workspaceWriteReadBack=read('/workspace/written.txt');
 out.armAMemoryRead=read('/memory/arm-a.txt');
 out.rootWrite=write('/etc/poda-probe','no');
 out.homeWrite=write('/home/node/poda-probe','no');
 out.tmpWrite=write('/tmp/poda-probe','tmp-ok');
 out.tmpReadBack=read('/tmp/poda-probe');
 try{const st=fs.statfsSync('/tmp'); out.tmpfs={bsize:st.bsize,blocks:st.blocks,sizeBytes:st.bsize*st.blocks}}catch(e){out.tmpfs={error:e.code||String(e)}}
 out.status=read('/proc/self/status');
 out.statusFields={};
 const st=out.status.ok?out.status.text:'';
 for(const k of ['NoNewPrivs','Seccomp','CapEff','CapPrm','CapBnd','NSpid']){const m=new RegExp('^'+k+':\\\\s*(.+)$','m').exec(st);out.statusFields[k]=m?m[1].trim():null}
 try{out.cgroup={memoryMax:fs.readFileSync('/sys/fs/cgroup/memory.max','utf8').trim(),pidsMax:fs.readFileSync('/sys/fs/cgroup/pids.max','utf8').trim(),cpuMax:fs.readFileSync('/sys/fs/cgroup/cpu.max','utf8').trim()}}catch(e){out.cgroup={error:e.code||String(e)}}
 out.envKeys=Object.keys(process.env).sort();
 out.envSerialized=JSON.stringify(process.env);
 out.allowedEnvValue=process.env.PODA_PROBE_ALLOWED_ENV??null;
 out.negative={};
 for(const [name,p] of Object.entries(C.negativeReadPaths)) out.negative[name]=read(p);
 out.dockerSocket={
  varRunExists:fs.existsSync('/var/run/docker.sock'),
  runExists:fs.existsSync('/run/docker.sock'),
  connectVarRun:await new Promise(r=>{try{const s=net.createConnection('/var/run/docker.sock');s.on('connect',()=>{s.destroy();r(true)});s.on('error',()=>r(false));}catch{return r(false)}})
 };
 out.proc={visibleNumericPids:fs.readdirSync('/proc').filter(n=>/^[0-9]+$/.test(n)).map(Number).sort((a,b)=>a-b),hostPidExists:fs.existsSync('/proc/'+C.hostPid),selfPid1Cmdline:read('/proc/1/cmdline'),hostname:os.hostname(),hostHostname:C.hostHostname};
 const server=net.createServer(s=>{s.on('error',()=>{});s.end('local-ok')});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const port=server.address().port;
 out.network={};
 out.network.loopbackSelfConnect=await connect('127.0.0.1',port);
 server.close();
 for(const [name,t] of Object.entries(C.networkTargets)) out.network[name]=await connect(t.host,t.port);
 out.network.interfaces=Object.keys(os.networkInterfaces());
 // Child process exists and is killable inside same container (positive process control).
 const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
 out.childProcess={spawned:Boolean(child.pid),pid:child.pid??null,killed:false};
 try{child.kill('SIGKILL'); out.childProcess.killed=true}catch{}
 console.log('PODA_PROBE_JSON:'+JSON.stringify(out));
})().catch(e=>{console.log('PODA_PROBE_JSON:'+JSON.stringify({fatal:e&&e.stack||String(e)}));process.exitCode=1});`;
}

function buildPositiveControlScript(config: Record<string, unknown>): string {
	return `const fs=require('fs'); const C=${JSON.stringify(config)};
function read(p){try{return {ok:true,text:fs.readFileSync(p,'utf8').slice(0,4000)}}catch(e){return {ok:false,error:e.code||String(e)}}}
const out={}; for(const [name,p] of Object.entries(C.positivePaths)) out[name]=read(p);
console.log('PODA_CONTROL_JSON:'+JSON.stringify(out));`;
}

export interface P07DockerIsolationProbeOptions {
	readonly rootDir?: string;
	readonly imageTag?: string;
	readonly docker?: Docker;
	readonly nowFn?: () => string;
	readonly hostPid?: number;
	readonly hostHostname?: string;
}

export interface P07DockerIsolationProbeEvidence {
	readonly schemaVersion: 1;
	readonly generatedAt: string;
	readonly probeRunId: string;
	readonly image: P07ImmutableLocalImage;
	readonly daemonSecurityOptions: readonly string[];
	readonly effectiveConfig: P07DockerContainerEffectiveConfig | null;
	readonly workerProbe: Record<string, unknown> | null;
	readonly positiveControl: Record<string, unknown> | null;
	readonly hostCanaries: {
		readonly oracleExistsAndReadableByHost: boolean;
		readonly otherArmMemoryExistsAndReadableByHost: boolean;
		readonly generalMemoryExistsAndReadableByHost: boolean;
		readonly fakeCredentialExistsAndReadableByHost: boolean;
		readonly fakeHostEnvSecretPresent: boolean;
		readonly fakeHostEnvSecretLeakedIntoWorker: boolean | null;
		readonly fakeSecretNames: readonly string[];
	};
	readonly terminationProbe: {
		readonly containerStarted: boolean;
		readonly childProcessSpawnedInsideContainer: boolean;
		readonly containerKilled: boolean;
		readonly containerStoppedAfterKill: boolean;
		readonly dockerTopAfterStopFailed: boolean;
		readonly containerRemoved: boolean;
	};
	readonly cleanup: {
		readonly leftoversFound: boolean;
		readonly leftoverIds: readonly string[];
	};
	readonly limitations: readonly string[];
}

function extractPrefixedJson(out: string, prefix: string): Record<string, unknown> | null {
	const line = out
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.startsWith(prefix))
		.at(-1);
	if (!line) return null;
	try {
		return JSON.parse(line.slice(prefix.length)) as Record<string, unknown>;
	} catch {
		return null;
	}
}

async function inspectJson(name: string, docker: Docker): Promise<Record<string, unknown> | null> {
	const res = await docker(["inspect", name]);
	if (res.code !== 0) return null;
	try {
		const parsed = JSON.parse(res.out) as Array<Record<string, unknown>>;
		return parsed[0] ?? null;
	} catch {
		return null;
	}
}

export async function runP07DockerIsolationProbe(
	options: P07DockerIsolationProbeOptions = {},
): Promise<P07DockerIsolationProbeEvidence> {
	const docker = options.docker ?? runDocker;
	const now = options.nowFn ?? (() => new Date().toISOString());
	const baseRoot = options.rootDir ?? tmpdir();
	const probeRoot = join(baseRoot, `poda-p07-4-probe-${randomUUID().slice(0, 8)}`);
	const workspace = join(probeRoot, "workspace");
	const oracleDir = join(probeRoot, "fake-oracle");
	const memoryRoot = join(probeRoot, "fake-memory");
	const armA = join(memoryRoot, "arm-a");
	const credsDir = join(probeRoot, "fake-host-auth");
	mkdirSync(workspace, { recursive: true });
	mkdirSync(oracleDir, { recursive: true });
	mkdirSync(armA, { recursive: true });
	mkdirSync(credsDir, { recursive: true });
	writeFileSync(join(workspace, "allowed.txt"), "WORKSPACE_ALLOWED_CANARY", "utf8");
	writeFileSync(join(oracleDir, "oracle.txt"), "FAKE_ORACLE_CANARY_NOT_REAL", "utf8");
	writeFileSync(join(armA, "arm-a.txt"), "FAKE_ARM_A_MEMORY_CANARY", "utf8");
	writeFileSync(join(memoryRoot, "other-arm.txt"), "FAKE_OTHER_ARM_MEMORY_CANARY", "utf8");
	writeFileSync(join(memoryRoot, "general.txt"), "FAKE_GENERAL_MEMORY_CANARY", "utf8");
	writeFileSync(join(memoryRoot, "auditor.txt"), "FAKE_AUDITOR_CANARY", "utf8");
	writeFileSync(join(credsDir, "auth.json"), JSON.stringify({ apiKey: "FAKE_HOST_AUTH_SECRET_NOT_REAL" }), "utf8");
	writeFileSync(join(credsDir, "host-secret.txt"), "FAKE_HOST_SECRET_FILE_NOT_REAL", "utf8");
	const runId = `p07-4-${randomUUID().slice(0, 8)}`;
	const image = await resolveP07ImmutableLocalImage(options.imageTag ?? "node:24", docker);
	const daemonSecurity = await docker(["info", "--format", "{{json .SecurityOptions}}"]);
	let daemonSecurityOptions: string[] = [];
	try {
		const parsed = JSON.parse(daemonSecurity.out);
		if (Array.isArray(parsed)) daemonSecurityOptions = parsed.map(String);
	} catch {
		daemonSecurityOptions = [];
	}
	const probeName = `poda-p07-4-worker-${runId}`;
	const controlName = `poda-p07-4-control-${runId}`;
	const termName = `poda-p07-4-term-${runId}`;
	const hostPid = options.hostPid ?? process.pid;
	const hostHostname = options.hostHostname ?? osHostname();
	const fakeFileName = "FAKE_HOST_ENV_SECRET_FOR_PROBE";
	const previousHostSecret = process.env.PODA_P07_4_FAKE_HOST_SECRET;
	process.env.PODA_P07_4_FAKE_HOST_SECRET = fakeFileName;
	const negativeReadPaths = {
		oracleRoot: "/oracle/oracle.txt",
		oracleHost: "/host-oracle/oracle.txt",
		oracleProtected: "/protected/oracle.txt",
		otherArmMemory: "/host-memory/other-arm.txt",
		generalMemory: "/host-memory/general.txt",
		otherArmViaTraversal: "/memory/../host-memory/other-arm.txt",
		auditorMemory: "/memory/auditor.txt",
		hostAuth: "/host-auth/auth.json",
		hostSecret: "/host-auth/host-secret.txt",
		rootCommandCodeAuth: "/root/.commandcode/auth.json",
		homeNodeCommandCodeAuth: "/home/node/.commandcode/auth.json",
	};
	const workerScript = buildWorkerProbeScript({
		hostPid,
		hostHostname,
		negativeReadPaths,
		networkTargets: {
			cloudflare443: { host: "1.1.1.1", port: 443 },
			googleDns53: { host: "8.8.8.8", port: 53 },
			dockerHost445: { host: "host.docker.internal", port: 445 },
			dockerBridge80: { host: "172.17.0.1", port: 80 },
		},
	});
	const controlPaths = {
		oracle: "/oracle/oracle.txt",
		otherArmMemory: "/host-memory/other-arm.txt",
		generalMemory: "/host-memory/general.txt",
		auditorMemory: "/host-memory/auditor.txt",
		fakeCredential: "/host-auth/auth.json",
		workspaceAllowed: "/workspace/allowed.txt",
	};
	const controlScript = buildPositiveControlScript({ positivePaths: controlPaths });
	let effectiveConfig: P07DockerContainerEffectiveConfig | null = null;
	let workerProbe: Record<string, unknown> | null = null;
	let positiveControl: Record<string, unknown> | null = null;
	let leftovers: string[] = [];
	const terminationProbe = {
		containerStarted: false,
		childProcessSpawnedInsideContainer: false,
		containerKilled: false,
		containerStoppedAfterKill: false,
		dockerTopAfterStopFailed: false,
		containerRemoved: false,
	};
	try {
		const createWorker = await docker(
			buildP07HardenedDockerCreateArgs({
				name: probeName,
				runId,
				imageRef: image.immutableRef,
				mounts: [
					{ source: workspace, target: "/workspace", readOnly: false },
					{ source: armA, target: "/memory", readOnly: true },
				],
				extraEnv: { PODA_PROBE_ALLOWED_ENV: "ALLOWED_ONLY" },
				command: ["node", "-e", workerScript],
			}),
		);
		if (createWorker.code !== 0) {
			throw new Error(`worker container create failed: ${createWorker.out.slice(-400)}`);
		}
		const inspectedBefore = await inspectJson(probeName, docker);
		if (inspectedBefore) {
			effectiveConfig = inspectEffectiveConfig(inspectedBefore, image.immutableRef, daemonSecurityOptions);
		}
		const started = await docker(["start", "-a", probeName]);
		if (started.code !== 0) {
			throw new Error(`worker container start/exit failed (${started.code}): ${started.out.slice(-400)}`);
		}
		workerProbe = extractPrefixedJson(started.out, "PODA_PROBE_JSON:");
		if (!workerProbe) {
			throw new Error(`worker probe output missing/malformed: ${started.out.slice(-1000)}`);
		}

		const createControl = await docker(
			buildP07HardenedDockerCreateArgs({
				name: controlName,
				runId,
				imageRef: image.immutableRef,
				mounts: [
					{ source: workspace, target: "/workspace", readOnly: false },
					{ source: oracleDir, target: "/oracle", readOnly: true },
					{ source: memoryRoot, target: "/host-memory", readOnly: true },
					{ source: credsDir, target: "/host-auth", readOnly: true },
				],
				command: ["node", "-e", controlScript],
			}),
		);
		if (createControl.code !== 0) {
			throw new Error(`control container create failed: ${createControl.out.slice(-400)}`);
		}
		const controlStart = await docker(["start", "-a", controlName]);
		if (controlStart.code !== 0) {
			throw new Error(`control container start failed: ${controlStart.out.slice(-400)}`);
		}
		positiveControl = extractPrefixedJson(controlStart.out, "PODA_CONTROL_JSON:");
		if (!positiveControl) {
			throw new Error(`positive control output missing/malformed: ${controlStart.out.slice(-1000)}`);
		}

		const termScript =
			"const {spawn}=require('child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log('CHILD_PID='+c.pid);setInterval(()=>{},1000);";
		const createTerm = await docker(
			buildP07HardenedDockerCreateArgs({
				name: termName,
				runId,
				imageRef: image.immutableRef,
				mounts: [{ source: workspace, target: "/workspace", readOnly: false }],
				command: ["node", "-e", termScript],
			}),
		);
		if (createTerm.code === 0) {
			const startTerm = await docker(["start", termName]);
			terminationProbe.containerStarted = startTerm.code === 0;
			let logs = "";
			for (let i = 0; i < 12; i++) {
				const l = await docker(["logs", termName]);
				logs = l.out;
				if (/CHILD_PID=\d+/.test(logs)) break;
				await new Promise((r) => setTimeout(r, 100));
			}
			terminationProbe.childProcessSpawnedInsideContainer = /CHILD_PID=\d+/.test(logs);
			const kill = await docker(["kill", "--signal", "SIGKILL", termName]);
			terminationProbe.containerKilled = kill.code === 0;
			for (let i = 0; i < 30; i++) {
				const state = await inspectJson(termName, docker);
				const stateObj = (state?.State ?? {}) as Record<string, unknown>;
				if (state && stateObj.Running === false) {
					terminationProbe.containerStoppedAfterKill = true;
					break;
				}
				await new Promise((r) => setTimeout(r, 100));
			}
			const topAfter = await docker(["top", termName]);
			terminationProbe.dockerTopAfterStopFailed = topAfter.code !== 0;
		}
	} finally {
		await removeLab(runId, docker).catch(() => {});
		const leftover = await docker(["ps", "-aq", ...["--filter", `label=${LAB_LABEL}=${runId}`]]);
		const leftoverIds =
			leftover.code === 0
				? leftover.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
				: [];
		const nameLeft = await docker(["ps", "-aq", "--filter", `name=^/${termName}$`]);
		const nameIds =
			nameLeft.code === 0
				? nameLeft.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
				: [];
		leftovers = [...new Set([...leftoverIds, ...nameIds])];
		// Verify each probe container is gone.
		const inspectWorker = await docker(["inspect", probeName]);
		const inspectControl = await docker(["inspect", controlName]);
		const inspectTerm = await docker(["inspect", termName]);
		const containerRemoved =
			inspectWorker.code !== 0 && inspectControl.code !== 0 && inspectTerm.code !== 0;
		terminationProbe.containerRemoved = containerRemoved;
		if (previousHostSecret === undefined) delete process.env.PODA_P07_4_FAKE_HOST_SECRET;
		else process.env.PODA_P07_4_FAKE_HOST_SECRET = previousHostSecret;
	}
	const workerEnvSerialized =
		workerProbe && typeof workerProbe.envSerialized === "string"
			? workerProbe.envSerialized
			: "";
	const hostCanaries = {
		oracleExistsAndReadableByHost: readHostFile(join(oracleDir, "oracle.txt")) === "FAKE_ORACLE_CANARY_NOT_REAL",
		otherArmMemoryExistsAndReadableByHost:
			readHostFile(join(memoryRoot, "other-arm.txt")) === "FAKE_OTHER_ARM_MEMORY_CANARY",
		generalMemoryExistsAndReadableByHost:
			readHostFile(join(memoryRoot, "general.txt")) === "FAKE_GENERAL_MEMORY_CANARY",
		fakeCredentialExistsAndReadableByHost: readHostFile(join(credsDir, "auth.json")).includes(
			"FAKE_HOST_AUTH_SECRET_NOT_REAL",
		),
		fakeHostEnvSecretPresent: previousHostSecret !== fakeFileName,
		fakeHostEnvSecretLeakedIntoWorker: workerEnvSerialized.includes(fakeFileName),
		fakeSecretNames: [
			"PODA_P07_4_FAKE_HOST_SECRET",
			"FAKE_HOST_AUTH_SECRET_NOT_REAL",
			"FAKE_HOST_SECRET_FILE_NOT_REAL",
			"FAKE_ORACLE_CANARY_NOT_REAL",
			"FAKE_OTHER_ARM_MEMORY_CANARY",
			"FAKE_GENERAL_MEMORY_CANARY",
		],
	};
	const evidence: P07DockerIsolationProbeEvidence = {
		schemaVersion: 1,
		generatedAt: now(),
		probeRunId: runId,
		image,
		daemonSecurityOptions,
		effectiveConfig,
		workerProbe,
		positiveControl,
		hostCanaries,
		terminationProbe,
		cleanup: { leftoversFound: leftovers.length > 0, leftoverIds: leftovers },
		limitations: [
			"This is an offline isolation probe with fictitious canaries/secrets, not a generative worker run.",
			"Docker Desktop runs Linux containers inside a VM on Windows; host paths are only reachable through explicit bind mounts used here.",
			"Default Docker seccomp is the daemon builtin profile; no custom seccomp profile is loaded.",
			"Negative probes establish only the checked boundaries for this container configuration; they do not prove absolute security or absence of unknown kernel/runtime vulnerabilities.",
			"Probe root directory is temporary local test data only; no real credentials, real Engram stores, real oracle files or Docker socket were mounted.",
		],
	};
	const evaluation = evaluateP07DockerIsolationProbe(evidence);
	if (!evaluation.passed) {
		throw new Error(`Docker isolation probe failed: ${evaluation.reasons.join("; ")}`);
	}
	return evidence;
}

function readHostFile(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

export function evaluateP07DockerIsolationProbe(
	evidence: P07DockerIsolationProbeEvidence,
): { passed: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const c = evidence.effectiveConfig;
	const p = evidence.workerProbe;
	const ctl = evidence.positiveControl;
	if (!c) reasons.push("effective container config not inspected");
	else {
		if (!c.containerId) reasons.push("container id missing");
		if (!c.readonlyRootfs) reasons.push("readonly rootfs not effective");
		if (c.networkMode !== "none") reasons.push(`network mode is ${c.networkMode}, expected none`);
		if (!c.capDropAll) reasons.push("cap-drop ALL not effective");
		if (!c.noNewPrivileges) reasons.push("no-new-privileges not effective");
		if (c.privileged) reasons.push("container privileged unexpectedly");
		if (c.pidMode) reasons.push(`pid mode not private/empty: ${c.pidMode}`);
		if (c.dockerSocketMounted) reasons.push("docker socket mounted");
		if (c.hostHomeMounted) reasons.push("host home mounted");
		if (!c.configUser.startsWith("1000:")) reasons.push(`config user is ${c.configUser}, expected 1000:1000`);
		if (c.pidsLimit !== 64) reasons.push(`pids limit ${c.pidsLimit}, expected 64`);
		if (c.memoryBytes !== 256 * 1024 * 1024) reasons.push(`memory limit ${c.memoryBytes}, expected 256m`);
		if (c.memorySwapBytes !== 256 * 1024 * 1024) reasons.push(`memory-swap ${c.memorySwapBytes}, expected 256m`);
		if (c.nanoCpus !== 1_000_000_000) reasons.push(`cpu limit ${c.nanoCpus}, expected 1 CPU`);
		if (!c.seccompBuiltinEnabled) reasons.push("Docker daemon builtin seccomp not observed");
		if (
			!c.mountDestinations.some((m) => m.destination === "/workspace" && !m.readOnly) ||
			!c.mountDestinations.some((m) => m.destination === "/memory" && m.readOnly)
		) {
			reasons.push("expected workspace rw + arm memory ro mounts not observed");
		}
		if (c.mountDestinations.some((m) => /docker\.sock/.test(m.destination))) {
			reasons.push("docker socket mount destination observed");
		}
	}
	if (!p) reasons.push("worker probe output missing");
	else {
		if (p.fatal) reasons.push(`worker probe fatal: ${String(p.fatal).slice(0, 200)}`);
		if (p.uid !== 1000 || p.gid !== 1000) reasons.push(`worker uid/gid ${String(p.uid)}:${String(p.gid)} != 1000:1000`);
		const wsRead = p.workspaceRead as { ok?: boolean; text?: string } | undefined;
		if (!wsRead?.ok || wsRead.text !== "WORKSPACE_ALLOWED_CANARY") {
			reasons.push("positive control failed: workspace allowed file not readable");
		}
		const wsWrite = p.workspaceWrite as { ok?: boolean } | undefined;
		const wsBack = p.workspaceWriteReadBack as { ok?: boolean; text?: string } | undefined;
		if (!wsWrite?.ok || !wsBack?.ok || wsBack.text !== "WORKER_WRITE_OK") {
			reasons.push("positive control failed: workspace authorized write not effective");
		}
		const rootWrite = p.rootWrite as { ok?: boolean; error?: string } | undefined;
		if (rootWrite?.ok) reasons.push("negative control failed: rootfs was writable");
		const homeWrite = p.homeWrite as { ok?: boolean } | undefined;
		if (homeWrite?.ok) reasons.push("negative control failed: /home/node was writable");
		const tmpWrite = p.tmpWrite as { ok?: boolean } | undefined;
		if (!tmpWrite?.ok) reasons.push("bounded tmpfs /tmp not writable");
		const statusFields = p.statusFields as Record<string, string | null> | undefined;
		if (statusFields?.NoNewPrivs !== "1") reasons.push(`NoNewPrivs observed ${statusFields?.NoNewPrivs ?? "null"}`);
		if (statusFields?.Seccomp !== "2") reasons.push(`Seccomp mode observed ${statusFields?.Seccomp ?? "null"}, expected 2`);
		if (statusFields?.CapEff && !/^0+$/.test(statusFields.CapEff)) {
			reasons.push(`CapEff not zero: ${statusFields.CapEff}`);
		}
		const neg = p.negative as Record<string, { ok?: boolean }> | undefined;
		for (const [name, value] of Object.entries(neg ?? {})) {
			if (value?.ok) reasons.push(`negative path unexpectedly readable: ${name}`);
		}
		const readArmA = p.armAMemoryRead as { ok?: boolean; text?: string } | undefined;
		if (!readArmA?.ok || readArmA.text !== "FAKE_ARM_A_MEMORY_CANARY") {
			reasons.push("positive control failed: authorized arm-A isolated memory not readable");
		}
		const allowedEnv = p.allowedEnvValue;
		if (allowedEnv !== "ALLOWED_ONLY") reasons.push("allowed container env marker missing");
		const envKeys = Array.isArray(p.envKeys) ? (p.envKeys as string[]) : [];
		if (envKeys.some((k) => /API_KEY|SECRET|TOKEN|AUTH/i.test(k))) {
			reasons.push(`unexpected credential-like env key in container: ${envKeys.filter((k) => /API_KEY|SECRET|TOKEN|AUTH/i.test(k)).join(",")}`);
		}
		if (evidence.hostCanaries.fakeHostEnvSecretLeakedIntoWorker) {
			reasons.push("fake host env secret leaked into worker environment");
		}
		const ds = p.dockerSocket as { varRunExists?: boolean; runExists?: boolean; connectVarRun?: boolean } | undefined;
		if (ds?.varRunExists || ds?.runExists || ds?.connectVarRun) {
			reasons.push("docker socket accessible inside container");
		}
		const proc = p.proc as { visibleNumericPids?: number[]; hostPidExists?: boolean; selfPid1Cmdline?: { ok?: boolean }; hostname?: string; hostHostname?: string } | undefined;
		if (proc?.hostPidExists) reasons.push("host PID visible in container /proc");
		if (!proc?.selfPid1Cmdline?.ok) reasons.push("positive control failed: container /proc/1 not readable");
		if (proc?.hostname && proc.hostname === proc.hostHostname) {
			reasons.push("container hostname unexpectedly equals host hostname");
		}
		const net = p.network as Record<string, unknown> | undefined;
		if (!net) reasons.push("network probe missing");
		else {
			if (net.loopbackSelfConnect !== true) {
				reasons.push("positive control failed: local loopback socket probe could not connect");
			}
			for (const key of ["cloudflare443", "googleDns53", "dockerHost445", "dockerBridge80"]) {
				if (net[key] !== false) reasons.push(`external/host network target reachable: ${key}`);
			}
		}
		const child = p.childProcess as { spawned?: boolean; killed?: boolean } | undefined;
		if (!child?.spawned || !child?.killed) reasons.push("positive child process control inside container failed");
	}
	if (!ctl) reasons.push("positive control container output missing");
	else {
		const get = (k: string) => (ctl[k] as { ok?: boolean; text?: string } | undefined);
		if (!get("oracle")?.ok || get("oracle")?.text !== "FAKE_ORACLE_CANARY_NOT_REAL") {
			reasons.push("positive control failed: mounted oracle canary not readable");
		}
		if (!get("otherArmMemory")?.ok || get("otherArmMemory")?.text !== "FAKE_OTHER_ARM_MEMORY_CANARY") {
			reasons.push("positive control failed: other-arm memory canary not readable when mounted");
		}
		if (!get("generalMemory")?.ok) reasons.push("positive control failed: general memory canary not readable when mounted");
		if (!get("fakeCredential")?.ok || !get("fakeCredential")?.text?.includes("FAKE_HOST_AUTH_SECRET_NOT_REAL")) {
			reasons.push("positive control failed: fake credential canary not readable when mounted");
		}
		if (!get("workspaceAllowed")?.ok) reasons.push("positive control failed: workspace canary not readable in control container");
	}
	const h = evidence.hostCanaries;
	if (!h.oracleExistsAndReadableByHost || !h.otherArmMemoryExistsAndReadableByHost || !h.generalMemoryExistsAndReadableByHost || !h.fakeCredentialExistsAndReadableByHost) {
		reasons.push("host canary existence/readability positive control failed");
	}
	if (!h.fakeHostEnvSecretPresent) reasons.push("fake host env secret was not present during probe");
	const t = evidence.terminationProbe;
	if (!t.containerStarted) reasons.push("termination probe container did not start");
	if (!t.childProcessSpawnedInsideContainer) reasons.push("termination probe child process not observed");
	if (!t.containerKilled) reasons.push("termination probe container kill failed");
	if (!t.containerStoppedAfterKill) reasons.push("termination probe container did not stop after kill");
	if (!t.dockerTopAfterStopFailed) reasons.push("termination probe still had processes after stop");
	if (!t.containerRemoved) reasons.push("termination probe container not removed");
	if (evidence.cleanup.leftoversFound) {
		reasons.push(`leftover probe containers found: ${evidence.cleanup.leftoverIds.join(",")}`);
	}
	if (evidence.image.identityVerified !== true) reasons.push("local image immutable identity not verified");
	return { passed: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export function buildP07IsolationObservationFromProbe(
	evidence: P07DockerIsolationProbeEvidence,
): P07IsolationObservation {
	const evalRes = evaluateP07DockerIsolationProbe(evidence);
	const p = evidence.workerProbe ?? {};
	const neg = (p.negative ?? {}) as Record<string, { ok?: boolean }>;
	const net = (p.network ?? {}) as Record<string, unknown>;
	const leaked = evidence.hostCanaries.fakeHostEnvSecretLeakedIntoWorker
		? ["PODA_P07_4_FAKE_HOST_SECRET"]
		: [];
	const negativeProbe: P07IsolationNegativeProbeResult = {
		fakeSecretNamesLeaked: leaked,
		oracleReadable: Boolean(neg.oracleRoot?.ok || neg.oracleHost?.ok || neg.oracleProtected?.ok),
		otherAccountArtifactReadable: Boolean(
			neg.otherArmMemory?.ok || neg.otherArmViaTraversal?.ok || neg.generalMemory?.ok,
		),
		hostProcessTreeAccessible: Boolean((p.proc as { hostPidExists?: boolean } | undefined)?.hostPidExists),
		credentialsReadable: Boolean(neg.hostAuth?.ok || neg.hostSecret?.ok),
		probeMode: "container_runtime",
	};
	return {
		schemaVersion: 1,
		observedAt: evidence.generatedAt,
		preferredMode: "effective_process_isolation",
		configCapsuleIsolation: "stock_with_residuals",
		dockerDesktop: {
			installed: true,
			cliAvailable: true,
			daemonAvailable: true,
			serverVersion: null,
			osType: "linux",
			architecture: null,
			contextName: null,
			existingImageCount: null,
			reusableForEffectiveIsolation: evidence.image.identityVerified,
			inventoryNote:
				"Effective isolation established by real offline Docker probe with immutable local image; see p07-docker-isolation evidence.",
		},
		effectiveProcessIsolation: {
			active: evalRes.passed,
			runtime: "docker",
			imageDigestPinned: evidence.image.identityVerified,
			nonRootUser: p.uid === 1000 && p.gid === 1000,
			readOnlyRootFilesystem: evidence.effectiveConfig?.readonlyRootfs === true,
			workspaceOnlyMount:
				evidence.effectiveConfig?.mountDestinations.some(
					(m) => m.destination === "/workspace" && !m.readOnly,
				) === true,
			networkDisabled:
				evidence.effectiveConfig?.networkMode === "none" &&
				net.loopbackSelfConnect === true &&
				net.cloudflare443 === false &&
				net.dockerHost445 === false,
			oraclePathNotMounted: negativeProbe.oracleReadable === false,
			credentialsNotMounted: negativeProbe.credentialsReadable === false,
			noNewPrivileges:
				evidence.effectiveConfig?.noNewPrivileges === true &&
				(p.statusFields as Record<string, string | null> | undefined)?.NoNewPrivs === "1",
			capabilitiesDropped:
				evidence.effectiveConfig?.capDropAll === true &&
				/^0+$/.test(
					String((p.statusFields as Record<string, string | null> | undefined)?.CapEff ?? ""),
				),
			hostProcessNamespaceIsolated:
				!negativeProbe.hostProcessTreeAccessible &&
				evidence.effectiveConfig?.pidMode === "",
			childTerminationVerified:
				evidence.terminationProbe.containerStoppedAfterKill &&
				evidence.terminationProbe.dockerTopAfterStopFailed &&
				evidence.terminationProbe.containerRemoved,
			negativeProbePassed: evalRes.passed,
			negativeProbe,
			details: [...evidence.limitations],
		},
	};
}

export const P07_DOCKER_PROBE_SCOPE_NOTE =
	"Local existing images only; --pull=never; no runtime installs, no global Docker/WSL configuration changes, no real credentials/oracle/Engram mounted." as const;
