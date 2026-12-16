/**
 * PODA survival - moves a mission to another authorized destination.
 *
 * The steps have a fixed order and each one must succeed before the next. The
 * manager opens nothing by itself: the controller passes the actions, and a
 * refused or failed step leaves the work saved and the mission stopped.
 *
 * The new session gets the checkpoint and nothing else: no credential, no
 * conversation, no session id of the previous provider, no memory of other agents.
 */
import type {
	PodaContinuationPlan,
	PodaContinuityCapsule,
} from "./continuity-capsule.js";
import {
	podaMultiProviderContractSha256,
	validatePodaMultiProviderContract,
	type PodaAuthorizedDestination,
	type PodaMultiProviderContract,
	type PodaRouterDecision,
} from "./provider-router.js";
import { podaProviderTargetKey } from "./provider-health.js";
import { isPodaTime, summarizePodaSurvivalLedger, type PodaSurvivalLedger } from "./survival-ledger.js";

export const PODA_MIGRATION_STEPS = Object.freeze([
	"recover_control",
	"reconcile_last_request",
	"save_checkpoint",
	"reconcile_operations_and_files",
	"validate_destination",
	"create_session",
	"verify_continuity",
] as const);
export type PodaMigrationStep = (typeof PODA_MIGRATION_STEPS)[number];

/** Everything a new session may receive. */
export interface PodaSessionHandoff {
	readonly missionId: string;
	readonly destinationId: string;
	readonly capsuleSha256: string;
	readonly context: string;
	readonly nextUnitIds: readonly string[];
	readonly requiredTools: readonly string[];
	readonly maxGrossTokens: number;
	readonly maxNewTokens: number;
}

export interface PodaMigrationActions {
	/** True when no process of the old session can write or ask any more. */
	recoverControl(): Promise<boolean>;
	/** Ledger with the last request settled, or null when its cost is not known. */
	reconcileLastRequest(): Promise<PodaSurvivalLedger | null>;
	saveCheckpoint(): Promise<PodaContinuityCapsule>;
	planContinuation(capsule: PodaContinuityCapsule): Promise<PodaContinuationPlan>;
	/** Asks the destination again at the last moment. Empty means it can take the work. */
	recheckDestination(destination: PodaAuthorizedDestination): Promise<readonly string[]>;
	/** Writes the account where a restart reads it. The migration must fail if it cannot. */
	saveLedger(ledger: PodaSurvivalLedger): Promise<void>;
	createSession(handoff: PodaSessionHandoff): Promise<{ readonly sessionId: string }>;
	/** What the new session says that it has to do. */
	readBack(sessionId: string): Promise<{ readonly capsuleSha256: string; readonly nextUnitIds: readonly string[] }>;
	closeSession(sessionId: string): Promise<void>;
}

export interface PodaMigrationResult {
	readonly status: "migrated" | "stopped";
	readonly stoppedAt: PodaMigrationStep | null;
	readonly completedSteps: readonly PodaMigrationStep[];
	readonly destinationId: string | null;
	readonly sessionId: string | null;
	readonly capsuleSha256: string | null;
	readonly unresolvedOperations: readonly string[];
	/** The account with this migration in it, as it was saved. Null before it was reconciled. */
	readonly ledger: PodaSurvivalLedger | null;
	readonly reasons: readonly string[];
}

export async function runPodaMigration(params: {
	readonly decision: PodaRouterDecision;
	readonly contract: PodaMultiProviderContract;
	readonly authorizedContractSha256: string;
	readonly missionId: string;
	readonly now: string;
	readonly rebuildNewTokens: number;
	readonly nextUnitGrossTokens: number;
	readonly nextUnitNewTokens: number;
	readonly actions: PodaMigrationActions;
}): Promise<PodaMigrationResult> {
	const { decision, contract, actions } = params;
	const completedSteps: PodaMigrationStep[] = [];
	let capsule: PodaContinuityCapsule | null = null;
	let plan: PodaContinuationPlan | null = null;
	let sessionId: string | null = null;
	let ledger: PodaSurvivalLedger | null = null;
	let current: PodaMigrationStep = "recover_control";
	const stop = (...reasons: string[]): PodaMigrationResult => ({
		status: "stopped",
		stoppedAt: current,
		completedSteps,
		destinationId: decision.destinationId,
		sessionId: null,
		capsuleSha256: capsule?.sha256 ?? null,
		unresolvedOperations: plan?.unresolvedOperations ?? [],
		ledger,
		reasons,
	});
	const destination = contract.destinations.find((entry) => entry.id === decision.destinationId);
	const problems = validatePodaMultiProviderContract(contract);
	if (!isPodaTime(params.now)) problems.push("the time is not valid");
	if (contract.missionId !== params.missionId) problems.push("the contract belongs to another mission");
	if (podaMultiProviderContractSha256(contract) !== params.authorizedContractSha256) problems.push("the contract is not the authorized one");
	if (decision.action !== "migrate" || !destination || !decision.target) problems.push("there is no migration to an authorized destination");
	else if (podaProviderTargetKey(destination.target) !== podaProviderTargetKey(decision.target)) problems.push("the target is not the authorized one");
	if (problems.length > 0 || !destination) return stop(...problems);

	try {
		if (!(await actions.recoverControl())) return stop("the previous session may still be working");
		completedSteps.push(current);

		current = "reconcile_last_request";
		ledger = await actions.reconcileLastRequest();
		if (!ledger) return stop("the cost of the last request is not known");
		completedSteps.push(current);

		// Saved before any other check, so a refusal below never loses the work.
		current = "save_checkpoint";
		capsule = await actions.saveCheckpoint();
		completedSteps.push(current);

		current = "reconcile_operations_and_files";
		plan = await actions.planContinuation(capsule);
		if (!plan.canContinue) return stop(...plan.reasons);
		if (plan.nextUnits.length === 0) return stop("there is no pending work to move");
		completedSteps.push(current);

		current = "validate_destination";
		const { total, byDestination } = summarizePodaSurvivalLedger(ledger);
		const there = byDestination[destination.id] ?? { grossTokens: 0, newTokens: 0 };
		const gross = params.rebuildNewTokens + params.nextUnitGrossTokens;
		const fresh = params.rebuildNewTokens + params.nextUnitNewTokens;
		const maxGrossTokens = Math.min(contract.maxGrossTokens - total.grossTokens, destination.maxGrossTokens - there.grossTokens);
		const maxNewTokens = Math.min(contract.maxNewTokens - total.newTokens, destination.maxNewTokens - there.newTokens);
		const refused = [...(await actions.recheckDestination(destination))];
		if (ledger.migrations.length >= contract.maxMigrations) refused.push(`the ${contract.maxMigrations} authorized migrations were used`);
		if (ledger.missionId !== params.missionId) refused.push("the ledger belongs to another mission");
		if (total.additionalUsd > contract.maxAdditionalUsd) refused.push("additional money was spent");
		if (gross > maxGrossTokens || fresh > maxNewTokens) refused.push("the remaining budget does not pay the new context and one unit");
		if (refused.length > 0) return stop(...refused);
		completedSteps.push(current);

		current = "create_session";
		const nextUnitIds = plan.nextUnits.map((unit) => unit.id);
		// Counted on disk before it exists: a crash here can use up a migration, never give one more.
		ledger = { ...ledger, migrations: [...ledger.migrations, { at: params.now, destinationId: destination.id }] };
		await actions.saveLedger(ledger);
		({ sessionId } = await actions.createSession({
			missionId: params.missionId,
			destinationId: destination.id,
			capsuleSha256: capsule.sha256,
			context: plan.context,
			nextUnitIds,
			requiredTools: capsule.requiredTools,
			maxGrossTokens,
			maxNewTokens,
		}));
		completedSteps.push(current);

		current = "verify_continuity";
		const back = await actions.readBack(sessionId);
		if (back.capsuleSha256 !== capsule.sha256 || back.nextUnitIds.join("\n") !== nextUnitIds.join("\n")) {
			await actions.closeSession(sessionId);
			return stop("the new session did not recover the same pending work");
		}
		completedSteps.push(current);
	} catch (error) {
		if (sessionId !== null) await actions.closeSession(sessionId).catch(() => undefined);
		return stop(error instanceof Error ? error.message : String(error));
	}
	return {
		status: "migrated",
		stoppedAt: null,
		completedSteps,
		destinationId: destination.id,
		sessionId,
		capsuleSha256: capsule.sha256,
		unresolvedOperations: [],
		ledger,
		reasons: [],
	};
}
