'use strict';
/** Controlled worker-side client for PODA real-transport offline tests. */
const token = process.env.PODA_WORKER_TOKEN || '';
const mode = process.env.PODA_TEST_MODE || 'success';

fetch('http://broker:8787/provider/v1/chat/completions', {
	method: 'POST',
	headers: {
		'content-type': 'application/json',
		authorization: 'Bearer ' + token,
	},
	body: JSON.stringify({
		model: 'deepseek/deepseek-v4.1-flash',
		stream: true,
		max_completion_tokens: 512,
		podaTestMode: mode,
		messages: [{ role: 'user', content: 'offline transport test ' + mode }],
	}),
})
	.then(async (response) => {
		const text = await response.text();
		console.log(JSON.stringify({ status: response.status, text }));
		process.exitCode = 0;
	})
	.catch((err) => {
		console.log(JSON.stringify({ error: String((err && err.message) || err) }));
		process.exitCode = 0;
	});
