'use strict';
/** Controlled worker-side client for PODA real-transport offline tests. */
const token = process.env.PODA_WORKER_TOKEN || '';
const mode = process.env.PODA_TEST_MODE || 'success';
const upstreamMode = mode === 'usage_then_abort' ? 'usage_then_hold' : mode;
const body = JSON.stringify({
	model: 'deepseek/deepseek-v4.1-flash',
	stream: true,
	max_completion_tokens: 512,
	podaTestMode: upstreamMode,
	messages: [{ role: 'user', content: 'offline transport test ' + mode }],
});

async function main() {
	const controller = new AbortController();
	const base = process.env.PODA_BROKER_URL || 'http://broker:8787/provider/v1';
	const response = await fetch(base + '/chat/completions', {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			authorization: 'Bearer ' + token,
		},
		body,
		signal: controller.signal,
	});
	if (mode === 'usage_then_abort') {
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let seen = '';
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				seen += decoder.decode(value, { stream: true });
				if (seen.includes('"usage"')) {
					controller.abort();
					break;
				}
			}
		} catch (_) {
			// Abort after observing usage is the point of this mode.
		}
		console.log(JSON.stringify({ status: response.status, sawUsage: seen.includes('"usage"'), aborted: true }));
		return;
	}
	const text = await response.text();
	console.log(JSON.stringify({ status: response.status, text }));
}

main().catch((err) => {
	console.log(JSON.stringify({ error: String((err && err.message) || err) }));
	process.exitCode = 0;
});
