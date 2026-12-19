/**
 * P06 model-revision observation record (non-generative, local evidence only).
 *
 * Requested API aliases do not prove a specific model revision. Historical
 * 1017-era records remain unchanged; current OpenCode Go session metadata reports
 * 1214 for the development session; CommandCode's cached catalog has no revision
 * marker and must remain classified unknown rather than assumed updated.
 */
export const P06_MODEL_REVISION_OBSERVATIONS = Object.freeze({
	observedAt: "2026-12-14T18:45:00.000Z",
	nonGenerativeSourcesOnly: true,
	opencodeGoDevelopment: Object.freeze({
		role: "development_subscription_independent",
		provider: "opencode-go",
		subscription: "OpenCode Go",
		subscriptionLabel: "opencode-go-development",
		accountLabel: "opencode-go-session-development",
		observedAt: "2026-12-14T18:42:00.000Z",
		requestedModelAlias: "deepseek-v4.1-flash",
		runtimeReportedModelLabel: "DeepSeek V4.1 Flash 1214",
		announcedVersion: "1214",
		effectiveRevisionClassification: "runtime_declared_1214_provider_effective_revision_not_independently_probed",
		evidence: Object.freeze([
			"Current session runtime model header reports Name=DeepSeek V4.1 Flash 1214, Provider ID=opencode-go, Model ID=deepseek-v4.1-flash.",
			"Local OpenCode models cache entry for opencode-go/deepseek-v4.1-flash has no 1214/1017 revision marker and last_updated=2026-09-10 (stale cache).",
		]),
		catalogLastUpdated: "2026-09-10",
	}),
	commandCodeExperimental: Object.freeze({
		role: "experimental_subscription_independent",
		provider: "commandcode",
		subscription: "CommandCode",
		subscriptionLabel: "commandcode-experimental",
		accountLabel: "commandcode-experimental-catalog-only",
		observedAt: "2026-12-14T18:42:19.037Z",
		requestedModelAlias: "deepseek/deepseek-v4.1-flash",
		runtimeReportedModelLabel: null,
		announcedName: "DeepSeek V4.1 Flash (latest)",
		announcedVersion: null,
		effectiveRevisionClassification: "unknown",
		catalogFetchedAt: "2026-12-14T18:42:19.037Z",
		evidence: Object.freeze([
			"Local CommandCode model catalog entry id=deepseek/deepseek-v4.1-flash name='DeepSeek V4.1 Flash (latest)' has no 1214/1017 revision marker.",
			"No experimental CommandCode inference was executed to identify effective revision; do not assume simultaneous update with OpenCode Go.",
		]),
	}),
	historicalPreservation: Object.freeze({
		historical1017Evidence: "previous P06 development identity label recorded 1017; preserved in historical artifacts without reclassification",
		unknownRevisionExperiences: "historical experiences lacking modelRevision remain null and are never pooled automatically with known 1214 or 1017 buckets",
		predictorRule: "revisions must match explicitly; differing/unknown revisions never treated as automatically equivalent",
	}),
});
