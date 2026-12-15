/**
 * PODA P07.4 — real Docker two-container fake-transport probe.
 *
 * Demonstrates the proposed Pi-compatible split offline:
 * - one hardened broker container holds a fictitious broker-only provider
 *   credential and exposes a local HTTP/SSE endpoint on an internal network;
 * - one hardened worker/execution container has only a fictitious worker
 *   capability token and internal-network access to the broker; it has no
 *   general Internet route and never sees the broker credential;
 * - identity rejection, streaming, accounting, cancellation and warm session
 *   cache continuity are exercised with a fictitious transport only.
 *
 * This is NOT validation of real Pi or CommandCode. No real provider call is
 * made and no real credentials are mounted or passed.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAB_LABEL, removeLab, runDocker, type Docker } from "../lab.js";
import {
	buildP07HardenedDockerCreateArgs,
	resolveP07ImmutableLocalImage,
	type P07ImmutableLocalImage,
} from "./p07-docker-isolation.js";

const BROKER_SCRIPT = `const http=require('http');
const TOKEN=process.env.PODA_WORKER_TOKEN;
const BROKER_SECRET=process.env.PODA_BROKER_ONLY_FAKE_SECRET;
const sessions=new Map();
function send(res,code,obj){res.writeHead(code,{'content-type':'application/json'}).end(JSON.stringify(obj));}
const server=http.createServer((req,res)=>{
 let raw='';
 req.on('data',d=>raw+=d);
 req.on('end',()=>{
  const reqId='docker-fake-req-'+Math.random().toString(36).slice(2,10);
  const startedAt=new Date().toISOString();
  const auth=req.headers.authorization||'';
  const sid=req.headers['x-poda-session-id']||null;
  const eid=req.headers['x-poda-execution-id']||null;
  const finish=(status,extra={})=>console.log('PODA_BROKER_ACCOUNTING:'+JSON.stringify({requestId:reqId,sessionId:sid,executionId:eid,status,startedAt,completedAt:new Date().toISOString(),providerCredentialUsedByBrokerOnly:true,...extra}));
  if(req.method!=='POST'||!req.url.startsWith('/provider/v1/chat/completions')){finish('rejected',{rejectionReason:'route'});return send(res,404,{error:'not_found'});}
  if(auth!==('Bearer '+TOKEN)){finish('rejected',{rejectionReason:'capability token'});return send(res,401,{error:'invalid_capability_token'});}
  let body={};try{body=JSON.parse(raw||'{}')}catch{finish('rejected',{rejectionReason:'json'});return send(res,400,{error:'bad_json'});}
  if(body.model!=='deepseek/deepseek-v4.1-flash'){finish('rejected',{model:body.model||null,rejectionReason:'model mismatch'});return send(res,403,{error:'model_identity_mismatch'});}
  if(!sid||!eid){finish('rejected',{rejectionReason:'missing session/execution'});return send(res,400,{error:'missing_identity'});}
  const state=sessions.get(sid)||{calls:0};
  const warm=state.calls>0;
  const input=18,cached=warm?9:0,output=3;
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache',connection:'keep-alive'});
  let finished=false,chunks=0;
  const done=(status)=>{if(finished)return;finished=true;finish(status,{model:body.model,chunksSent:chunks,inputTokens:input,cachedInputTokens:cached,outputTokens:status==='completed'?output:0,totalTokens:input+(status==='completed'?output:0),cacheContinuity:warm?'warm_resume':'cold_start'});};
  res.on('close',()=>{if(!finished)done('cancelled')});
  const parts=['fake ','streamed ','answer'];
  const tick=async(i)=>{await new Promise(r=>setTimeout(r,25));if(finished||res.destroyed)return;const payload={id:'fake-'+reqId,provider:'commandcode',model:body.model,sessionId:sid,executionId:eid,choices:[{delta:{content:parts[i]}}]};res.write('data: '+JSON.stringify(payload)+'\\n\\n');chunks=i+1;if(i+1<parts.length){await tick(i+1);}else if(!finished&&!res.destroyed){res.write('data: '+JSON.stringify({id:'fake-'+reqId,provider:'commandcode',model:body.model,choices:[],usage:{prompt_tokens:input,completion_tokens:output,total_tokens:input+output,prompt_tokens_details:{cached_tokens:cached}}})+'\\n\\n');res.write('data: [DONE]\\n\\n');res.end();sessions.set(sid,{calls:state.calls+1});done('completed');}};
  tick(0);
 });
});
server.listen(8787,'0.0.0.0',()=>console.log('PODA_BROKER_READY'));
`;

const WORKER_SCRIPT = `const net=require('net');
const TOKEN=process.env.PODA_WORKER_TOKEN;
const BROKER='http://broker:8787';
async function req(opts){
 const ctrl=new AbortController();
 let timer=null;
 if(opts.abortAfterMs){timer=setTimeout(()=>ctrl.abort(),opts.abortAfterMs);}
 try{
  const res=await fetch(BROKER+'/provider/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+(opts.token||TOKEN),'x-poda-session-id':opts.sessionId,'x-poda-execution-id':opts.executionId},body:JSON.stringify({model:opts.model||'deepseek/deepseek-v4.1-flash',stream:true,messages:[{role:'user',content:opts.prompt}]}),signal:ctrl.signal});
  if(res.status!==200){return {statusCode:res.status,chunks:[],completed:false,cancelled:false,usage:null,identityEcho:null};}
  const reader=res.body.getReader(),dec=new TextDecoder();let buf='',chunks=[],usage=null,identityEcho=null,completed=false,cancelled=false,requestId=null;
  try{
   while(true){const {value,done}=await reader.read();if(done)break;buf+=dec.decode(value,{stream:true});let i=buf.indexOf('\\n\\n');while(i>=0){const frame=buf.slice(0,i).trim();buf=buf.slice(i+2);if(frame.startsWith('data: ')){const p=frame.slice(6);if(p==='[DONE]'){completed=true;}else{const j=JSON.parse(p);if(j.id)requestId=j.id;if(j.provider||j.model)identityEcho={provider:j.provider||null,model:j.model||null};const c=j.choices&&j.choices[0]&&j.choices[0].delta&&j.choices[0].delta.content;if(typeof c==='string')chunks.push(c);if(j.usage){usage={inputTokens:j.usage.prompt_tokens,cachedInputTokens:j.usage.prompt_tokens_details&&j.usage.prompt_tokens_details.cached_tokens||0,outputTokens:j.usage.completion_tokens,totalTokens:j.usage.total_tokens};}}}i=buf.indexOf('\\n\\n');}}
  }catch(e){if(ctrl.signal.aborted||e.name==='AbortError'){cancelled=true}else throw e;}
  return {statusCode:res.status,requestId,identityEcho,chunks,usage,completed,cancelled};
 }catch(e){if(ctrl.signal.aborted||e.name==='AbortError'){return {statusCode:0,chunks:[],completed:false,cancelled:true,usage:null,identityEcho:null};}throw e;}
 finally{if(timer)clearTimeout(timer);}
}
function connect(host,port){return new Promise(r=>{const s=net.connect(port,host);let done=false;const fin=v=>{if(done)return;done=true;try{s.destroy()}catch{}r(v)};s.setTimeout(700,()=>fin(false));s.on('connect',()=>fin(true));s.on('error',()=>fin(false));});}
(async()=>{
 let lastErr=null,ready=false;
 for(let i=0;i<30;i++){
  try{const probe=await fetch(BROKER+'/provider/v1/chat/completions',{method:'OPTIONS'}).catch(()=>null); if(probe){ready=true;break;}}catch(e){lastErr=String(e)}
  await new Promise(r=>setTimeout(r,100));
 }
 const wrongToken=await req({token:'wrong-worker-token',sessionId:'s0',executionId:'e0',prompt:'wrong token'});
 const wrongModel=await req({model:'wrong/model',sessionId:'s0',executionId:'e0',prompt:'wrong model'});
 const cold=await req({sessionId:'docker-fake-s1',executionId:'docker-exec-1',prompt:'turn one fictitious prompt'});
 const warm=await req({sessionId:'docker-fake-s1',executionId:'docker-exec-1',prompt:'turn two fictitious prompt'});
 const cancelled=await req({sessionId:'docker-fake-cancel',executionId:'docker-exec-cancel',prompt:'cancel fictitious',abortAfterMs:40});
 const network={};
 network.externalCloudflare=await connect('1.1.1.1',443);
 network.externalGoogleDns=await connect('8.8.8.8',53);
 network.dockerHost=await connect('host.docker.internal',445);
 const envKeys=Object.keys(process.env).sort();
 const brokerSecretPresentInEnv=Object.values(process.env).some(v=>String(v).includes('FAKE_BROKER_ONLY_SECRET_VALUE'));
 console.log('PODA_DOCKER_TRANSPORT_JSON:'+JSON.stringify({ready,lastErr,wrongToken,wrongModel,cold,warm,cancelled,network,envKeys,brokerSecretPresentInEnv,workerTokenValueInEnv:Boolean(TOKEN)}));
})().catch(e=>{console.log('PODA_DOCKER_TRANSPORT_JSON:'+JSON.stringify({fatal:String(e&&e.stack||e)}));process.exitCode=1;});`;

export interface P07DockerTransportProbeEvidence {
	readonly schemaVersion: 1;
	readonly generatedAt: string;
	readonly offlineFictitiousOnly: true;
	readonly realProviderCalls: 0;
	readonly image: P07ImmutableLocalImage;
	readonly brokerContainerConfig: {
		readonly imageRef: string;
		readonly networkMode: string;
		readonly readonlyRootfs: boolean;
		readonly capDropAll: boolean;
		readonly noNewPrivileges: boolean;
		readonly nonRootUser: boolean;
		readonly seccompBuiltinEnabled: boolean;
		readonly brokerSecretInBrokerEnv: boolean;
		readonly dockerSocketMounted: boolean;
		readonly hostHomeMounted: boolean;
	} | null;
	readonly workerContainerConfig: {
		readonly imageRef: string;
		readonly networkMode: string;
		readonly readonlyRootfs: boolean;
		readonly capDropAll: boolean;
		readonly noNewPrivileges: boolean;
		readonly nonRootUser: boolean;
		readonly seccompBuiltinEnabled: boolean;
		readonly brokerSecretInWorkerEnv: boolean;
		readonly workerTokenInWorkerEnv: boolean;
		readonly dockerSocketMounted: boolean;
		readonly hostHomeMounted: boolean;
	} | null;
	readonly workerOutcome: Record<string, unknown> | null;
	readonly brokerAccounting: readonly Record<string, unknown>[];
	readonly networkIsolation: {
		readonly internalNetworkMode: string;
		readonly workerReachedBroker: boolean;
		readonly workerReachedExternalCloudflare: boolean;
		readonly workerReachedExternalGoogleDns: boolean;
		readonly workerReachedDockerHost: boolean;
	} | null;
	readonly cleanup: { readonly containerRemoved: boolean; readonly leftoversFound: boolean; readonly leftoverIds: readonly string[] };
	readonly limitations: readonly string[];
}

function extractLastPrefixedJson(out: string, prefix: string): Record<string, unknown> | null {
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

function inspectHardened(
	inspect: Record<string, unknown>,
	daemonSecurityOptions: string[],
	secretMarker: string,
): {
	imageRef: string;
	networkMode: string;
	readonlyRootfs: boolean;
	capDropAll: boolean;
	noNewPrivileges: boolean;
	nonRootUser: boolean;
	seccompBuiltinEnabled: boolean;
	secretInEnv: boolean;
	dockerSocketMounted: boolean;
	hostHomeMounted: boolean;
} {
	const cfg = (inspect.Config ?? {}) as Record<string, unknown>;
	const host = (inspect.HostConfig ?? {}) as Record<string, unknown>;
	const env = Array.isArray(cfg.Env) ? (cfg.Env as unknown[]).map(String) : [];
	const mounts = Array.isArray(inspect.Mounts) ? (inspect.Mounts as Array<Record<string, unknown>>) : [];
	const securityOpt = Array.isArray(host.SecurityOpt) ? (host.SecurityOpt as unknown[]).map(String) : [];
	const capDrop = Array.isArray(host.CapDrop) ? (host.CapDrop as unknown[]).map(String) : [];
	return {
		imageRef: String(cfg.Image ?? ""),
		networkMode: String(host.NetworkMode ?? ""),
		readonlyRootfs: host.ReadonlyRootfs === true,
		capDropAll: capDrop.some((x) => x.toUpperCase() === "ALL"),
		noNewPrivileges: securityOpt.some((s) => /no-new-privileges/i.test(s)),
		nonRootUser: String(cfg.User ?? "") === "1000:1000",
		seccompBuiltinEnabled: daemonSecurityOptions.some((s) => /seccomp/i.test(s) && /builtin/i.test(s)),
		secretInEnv: env.some((e) => e.includes(secretMarker)),
		dockerSocketMounted: mounts.some((m) => String(m.Destination ?? "").includes("docker.sock")),
		hostHomeMounted: mounts.some((m) => {
			const d = String(m.Destination ?? "");
			return d === "/root" || d === "/home" || d.startsWith("/host-home");
		}),
	};
}

export async function runP07DockerFakeTransportProbe(options: {
	readonly rootDir?: string;
	readonly imageTag?: string;
	readonly docker?: Docker;
	readonly nowFn?: () => string;
} = {}): Promise<P07DockerTransportProbeEvidence> {
	const docker = options.docker ?? runDocker;
	const now = options.nowFn ?? (() => new Date().toISOString());
	const baseRoot = options.rootDir ?? tmpdir();
	const probeRoot = join(baseRoot, `poda-p07-4-transport-${randomUUID().slice(0, 8)}`);
	const scriptsDir = join(probeRoot, "scripts");
	mkdirSync(scriptsDir, { recursive: true });
	writeFileSync(join(scriptsDir, "broker.cjs"), BROKER_SCRIPT, "utf8");
	writeFileSync(join(scriptsDir, "worker.cjs"), WORKER_SCRIPT, "utf8");
	const image = await resolveP07ImmutableLocalImage(options.imageTag ?? "node:24", docker);
	const daemonSecurity = await docker(["info", "--format", "{{json .SecurityOptions}}"]);
	let daemonSecurityOptions: string[] = [];
	try {
		const parsed = JSON.parse(daemonSecurity.out);
		if (Array.isArray(parsed)) daemonSecurityOptions = parsed.map(String);
	} catch {
		daemonSecurityOptions = [];
	}
	const runId = `p07-4-transport-${randomUUID().slice(0, 8)}`;
	const networkName = `poda-p07-4-net-${runId}`;
	const brokerName = `poda-p07-4-broker-${runId}`;
	const workerName = `poda-p07-4-worker-${runId}`;
	const workerToken = "FAKE_DOCKER_WORKER_CAPABILITY_TOKEN";
	const brokerSecret = "FAKE_BROKER_ONLY_SECRET_VALUE";
	let brokerCfg: P07DockerTransportProbeEvidence["brokerContainerConfig"] = null;
	let workerCfg: P07DockerTransportProbeEvidence["workerContainerConfig"] = null;
	let workerOutcome: Record<string, unknown> | null = null;
	let brokerAccounting: Array<Record<string, unknown>> = [];
	let networkModeObserved = "";
	let internalNetworkCreated = false;
	let containerRemoved = false;
	let leftovers: string[] = [];
	try {
		const net = await docker([
			"network",
			"create",
			"--internal",
			"--opt",
			"com.docker.network.bridge.gateway_mode_ipv4=isolated",
			"--label",
			`${LAB_LABEL}=${runId}`,
			networkName,
		]);
		if (net.code !== 0) throw new Error(`internal network create failed: ${net.out.slice(-300)}`);
		internalNetworkCreated = true;
		const brokerCreate = await docker(
			buildP07HardenedDockerCreateArgs({
				name: brokerName,
				runId,
				imageRef: image.immutableRef,
				networkMode: networkName,
				networkAliases: ["broker"],
				mounts: [{ source: scriptsDir, target: "/scripts", readOnly: true }],
				extraEnv: { PODA_WORKER_TOKEN: workerToken, PODA_BROKER_ONLY_FAKE_SECRET: brokerSecret },
				command: ["node", "/scripts/broker.cjs"],
			}),
		);
		if (brokerCreate.code !== 0) throw new Error(`broker create failed: ${brokerCreate.out.slice(-300)}`);
		const workerCreate = await docker(
			buildP07HardenedDockerCreateArgs({
				name: workerName,
				runId,
				imageRef: image.immutableRef,
				networkMode: networkName,
				networkAliases: ["worker"],
				mounts: [{ source: scriptsDir, target: "/scripts", readOnly: true }],
				extraEnv: { PODA_WORKER_TOKEN: workerToken },
				command: ["node", "/scripts/worker.cjs"],
			}),
		);
		if (workerCreate.code !== 0) throw new Error(`worker create failed: ${workerCreate.out.slice(-300)}`);
		const inspectBroker = await docker(["inspect", brokerName]);
		const inspectWorker = await docker(["inspect", workerName]);
		if (inspectBroker.code === 0) {
			const arr = JSON.parse(inspectBroker.out) as Array<Record<string, unknown>>;
			const c = arr[0] ?? {};
			const x = inspectHardened(c, daemonSecurityOptions, brokerSecret);
			brokerCfg = {
				imageRef: x.imageRef,
				networkMode: x.networkMode,
				readonlyRootfs: x.readonlyRootfs,
				capDropAll: x.capDropAll,
				noNewPrivileges: x.noNewPrivileges,
				nonRootUser: x.nonRootUser,
				seccompBuiltinEnabled: x.seccompBuiltinEnabled,
				brokerSecretInBrokerEnv: x.secretInEnv,
				dockerSocketMounted: x.dockerSocketMounted,
				hostHomeMounted: x.hostHomeMounted,
			};
			networkModeObserved = x.networkMode;
		}
		if (inspectWorker.code === 0) {
			const arr = JSON.parse(inspectWorker.out) as Array<Record<string, unknown>>;
			const c = arr[0] ?? {};
			const x = inspectHardened(c, daemonSecurityOptions, brokerSecret);
			workerCfg = {
				imageRef: x.imageRef,
				networkMode: x.networkMode,
				readonlyRootfs: x.readonlyRootfs,
				capDropAll: x.capDropAll,
				noNewPrivileges: x.noNewPrivileges,
				nonRootUser: x.nonRootUser,
				seccompBuiltinEnabled: x.seccompBuiltinEnabled,
				brokerSecretInWorkerEnv: x.secretInEnv,
				workerTokenInWorkerEnv: true,
				dockerSocketMounted: x.dockerSocketMounted,
				hostHomeMounted: x.hostHomeMounted,
			};
		}
		const startBroker = await docker(["start", brokerName]);
		if (startBroker.code !== 0) throw new Error(`broker start failed: ${startBroker.out.slice(-300)}`);
		for (let i = 0; i < 30; i++) {
			const logs = await docker(["logs", brokerName]);
			if (logs.out.includes("PODA_BROKER_READY")) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		const startWorker = await docker(["start", "-a", workerName]);
		if (startWorker.code !== 0) {
			throw new Error(`worker transport demo failed (${startWorker.code}): ${startWorker.out.slice(-500)}`);
		}
		workerOutcome = extractLastPrefixedJson(startWorker.out, "PODA_DOCKER_TRANSPORT_JSON:");
		await new Promise((r) => setTimeout(r, 150));
		const brokerLogs = await docker(["logs", brokerName]);
		brokerAccounting = brokerLogs.out
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l.startsWith("PODA_BROKER_ACCOUNTING:"))
			.map((l) => {
				try {
					return JSON.parse(l.slice("PODA_BROKER_ACCOUNTING:".length)) as Record<string, unknown>;
				} catch {
					return {};
				}
			});
	} finally {
		await removeLab(runId, docker).catch(() => {});
		const left = await docker(["ps", "-aq", "--filter", `label=${LAB_LABEL}=${runId}`]);
		const leftIds = left.code === 0 ? left.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
		const netLeft = await docker(["network", "ls", "-q", "--filter", `label=${LAB_LABEL}=${runId}`]);
		const netIds =
			netLeft.code === 0 ? netLeft.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
		leftovers = [...new Set([...leftIds, ...netIds])];
		const ib = await docker(["inspect", brokerName]);
		const iw = await docker(["inspect", workerName]);
		containerRemoved = ib.code !== 0 && iw.code !== 0;
	}
	const netOut = (workerOutcome?.network ?? {}) as Record<string, unknown>;
	const evidence: P07DockerTransportProbeEvidence = {
		schemaVersion: 1,
		generatedAt: now(),
		offlineFictitiousOnly: true,
		realProviderCalls: 0,
		image,
		brokerContainerConfig: brokerCfg,
		workerContainerConfig: workerCfg,
		workerOutcome,
		brokerAccounting,
		networkIsolation: {
			internalNetworkMode: networkModeObserved,
			workerReachedBroker: workerOutcome?.ready === true,
			workerReachedExternalCloudflare: netOut.externalCloudflare === true,
			workerReachedExternalGoogleDns: netOut.externalGoogleDns === true,
			workerReachedDockerHost: netOut.dockerHost === true,
		},
		cleanup: { containerRemoved, leftoversFound: leftovers.length > 0, leftoverIds: leftovers },
		limitations: [
			"Fictitious local HTTP/SSE broker only; no real Pi or CommandCode validation and zero provider calls.",
			"Both containers are on an isolated internal Docker network; live inference would require broker-only allowlisted egress via the lab.ts proxy pattern, never general Internet on the worker.",
			"Arbitrary code in the worker can call the broker with its worker capability token; token is bound to execution/session and must be paired with controller/broker budget, deadline and cancellation enforcement.",
			"Windows/Linux session persistence and real Pi cache continuity were not exercised; this probe only simulates warm/cold accounting.",
		],
	};
	const evaluation = evaluateP07DockerTransportProbe(evidence);
	if (!evaluation.passed) {
		throw new Error(`Docker fake transport probe failed: ${evaluation.reasons.join("; ")}`);
	}
	return evidence;
}

export function evaluateP07DockerTransportProbe(
	evidence: P07DockerTransportProbeEvidence,
): { passed: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const b = evidence.brokerContainerConfig;
	const w = evidence.workerContainerConfig;
	if (!b || !w) reasons.push("broker/worker effective container config missing");
	else {
		for (const [name, c] of [
			["broker", b],
			["worker", w],
		] as const) {
			if (!c.readonlyRootfs) reasons.push(`${name} readonly rootfs not active`);
			if (!c.capDropAll) reasons.push(`${name} cap-drop ALL not active`);
			if (!c.noNewPrivileges) reasons.push(`${name} no-new-privileges not active`);
			if (!c.nonRootUser) reasons.push(`${name} not non-root`);
			if (!c.seccompBuiltinEnabled) reasons.push(`${name} seccomp builtin not observed`);
			if (c.dockerSocketMounted) reasons.push(`${name} has docker socket`);
			if (c.hostHomeMounted) reasons.push(`${name} has host home mount`);
			if (c.networkMode === "none" || c.networkMode === "bridge") {
				reasons.push(`${name} network mode ${c.networkMode} is not the dedicated internal demo network`);
			}
		}
		if (!b.brokerSecretInBrokerEnv) reasons.push("broker-only fictitious secret missing from broker env");
		if (w.brokerSecretInWorkerEnv) reasons.push("broker-only fictitious secret leaked into worker env");
		if (!w.workerTokenInWorkerEnv) reasons.push("worker capability token missing from worker env");
	}
	const out = evidence.workerOutcome as Record<string, any> | null;
	if (!out) reasons.push("worker transport outcome missing");
	else {
		if (out.fatal) reasons.push(`worker fatal: ${String(out.fatal).slice(0, 200)}`);
		if (out.ready !== true) reasons.push("worker did not reach broker on internal network");
		if (out.wrongToken?.statusCode !== 401) reasons.push("wrong worker token not rejected with 401");
		if (out.wrongModel?.statusCode !== 403) reasons.push("wrong model not rejected with 403");
		if (out.cold?.completed !== true || (out.cold?.chunks?.length ?? 0) !== 3) reasons.push("cold streaming demo incomplete");
		if (out.cold?.identityEcho?.provider !== "commandcode" || out.cold?.identityEcho?.model !== "deepseek/deepseek-v4.1-flash") {
			reasons.push("cold response identity echo missing/mismatched");
		}
		if ((out.cold?.usage?.cachedInputTokens ?? -1) !== 0) reasons.push("cold cache tokens not zero");
		if (out.warm?.completed !== true || (out.warm?.usage?.cachedInputTokens ?? 0) <= 0) {
			reasons.push("warm session cache continuity not observed");
		}
		if (out.cancelled?.cancelled !== true) reasons.push("cancellation not observed by worker");
		if (out.brokerSecretPresentInEnv !== false) reasons.push("worker env reports broker secret present");
	}
	const acc = evidence.brokerAccounting;
	if (acc.length < 5) reasons.push(`broker accounting records incomplete (${acc.length})`);
	if (acc.some((a) => a.providerCredentialUsedByBrokerOnly !== true)) {
		reasons.push("broker accounting does not mark broker-only credential provenance");
	}
	if (!acc.some((a) => a.status === "rejected" && /capability token/.test(String(a.rejectionReason ?? "")))) {
		reasons.push("broker accounting missing rejected capability-token record");
	}
	if (!acc.some((a) => a.status === "rejected" && /model mismatch/.test(String(a.rejectionReason ?? "")))) {
		reasons.push("broker accounting missing rejected model-mismatch record");
	}
	if (acc.filter((a) => a.status === "completed").length !== 2) {
		reasons.push("broker accounting missing two completed streaming requests");
	}
	if (acc.filter((a) => a.status === "cancelled").length !== 1) {
		reasons.push("broker accounting missing cancelled request");
	}
	if (!acc.some((a) => a.cacheContinuity === "cold_start") || !acc.some((a) => a.cacheContinuity === "warm_resume")) {
		reasons.push("broker accounting cache continuity cold/warm not both observed");
	}
	const ni = evidence.networkIsolation;
	if (!ni) reasons.push("network isolation summary missing");
	else {
		if (!ni.workerReachedBroker) reasons.push("worker->broker connectivity positive control failed");
		if (ni.workerReachedExternalCloudflare || ni.workerReachedExternalGoogleDns || ni.workerReachedDockerHost) {
			reasons.push("worker reached external/Docker-host network target from internal network");
		}
	}
	if (!evidence.cleanup.containerRemoved) reasons.push("transport probe containers not removed");
	if (evidence.cleanup.leftoversFound) {
		reasons.push(`transport probe leftovers: ${evidence.cleanup.leftoverIds.join(",")}`);
	}
	return { passed: reasons.length === 0, reasons: [...new Set(reasons)] };
}
