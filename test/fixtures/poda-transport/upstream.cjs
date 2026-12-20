'use strict';
/**
 * Controlled local TLS upstream for PODA real-transport offline tests.
 * Never makes outbound calls and never talks to CommandCode.
 */
const fs = require('fs');
const https = require('https');
const path = require('path');

// In a container it reads /app and serves port 443; on the host, a folder and port of its own.
const dir = process.env.PODA_UPSTREAM_DIR || '/app';

const server = https.createServer(
	{
		key: fs.readFileSync(path.join(dir, 'server.key')),
		cert: fs.readFileSync(path.join(dir, 'server.pem')),
	},
	(req, res) => {
		let raw = '';
		req.on('data', (chunk) => {
			raw += chunk;
		});
		req.on('end', () => {
			let body = {};
			try {
				body = JSON.parse(raw || '{}');
			} catch (_) {
				body = {};
			}
			const mode = typeof body.podaTestMode === 'string' ? body.podaTestMode : 'success';
			console.log('REQUEST_MODE ' + mode);
			console.log('SESSION_HEADER ' + (req.headers['commandcode-session-id'] ? 'present ' + req.headers['commandcode-session-id'] : 'missing'));
			if (mode === 'close_after_request') {
				try {
					req.socket.destroy();
				} catch (_) {}
				return;
			}
			if (mode === 'hang_headers') {
				// Deliberately never send headers; broker phase timeouts must fire.
				return;
			}
			if (mode === 'http_error') {
				res.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '7' });
				res.end('PROVIDER_PRIVATE_BODY_MARKER_9f3a');
				return;
			}
			if (mode === 'slow_stream') {
				res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
				res.write(
					'data: ' +
						JSON.stringify({
							id: 'chatcmpl-test-slow',
							provider: 'commandcode',
							model: 'deepseek/deepseek-v4.1-flash',
							choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }],
						}) +
						'\n\n',
				);
				const timer = setInterval(() => {
					try {
						res.write(
							'data: ' +
								JSON.stringify({
									id: 'chatcmpl-test-slow',
									choices: [{ index: 0, delta: { content: '.' }, finish_reason: null }],
								}) +
								'\n\n',
						);
					} catch (_) {}
				}, 120);
				res.on('close', () => clearInterval(timer));
				return;
			}
			if (mode === 'usage_missing') {
				res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
				res.write(
					'data: ' +
						JSON.stringify({
							id: 'chatcmpl-test-nousage',
							choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }],
						}) +
						'\n\n',
				);
				res.write('data: [DONE]\n\n');
				res.end();
				return;
			}
			if (mode === 'usage_then_hold') {
				res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
				for (const event of [
					{
						id: 'chatcmpl-test-cancel-usage',
						provider: 'commandcode',
						model: 'deepseek/deepseek-v4.1-flash',
						choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }],
					},
					{
						id: 'chatcmpl-test-cancel-usage',
						provider: 'commandcode',
						model: 'deepseek/deepseek-v4.1-flash',
						choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
					},
					{
						id: 'chatcmpl-test-cancel-usage',
						provider: 'commandcode',
						model: 'deepseek/deepseek-v4.1-flash',
						choices: [],
						usage: {
							prompt_tokens: 1407,
							completion_tokens: 65,
							total_tokens: 1472,
							prompt_tokens_details: { cached_tokens: 1280 },
						},
					},
				]) {
					res.write('data: ' + JSON.stringify(event) + '\n\n');
				}
				// Keep the upstream response open so the client closes after usage.
				const keepAlive = setInterval(() => {}, 1_000);
				res.on('close', () => clearInterval(keepAlive));
				return;
			}
			res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
			const events = [
				{
					id: 'chatcmpl-test-1',
					provider: 'commandcode',
					model: 'deepseek/deepseek-v4.1-flash',
					choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
				},
				{
					id: 'chatcmpl-test-1',
					provider: 'commandcode',
					model: 'deepseek/deepseek-v4.1-flash',
					choices: [{ index: 0, delta: { content: 'real-test-stream' }, finish_reason: null }],
				},
				{
					id: 'chatcmpl-test-1',
					provider: 'commandcode',
					model: 'deepseek/deepseek-v4.1-flash',
					choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
				},
				{
					id: 'chatcmpl-test-1',
					provider: 'commandcode',
					model: 'deepseek/deepseek-v4.1-flash',
					choices: [],
					usage: {
						prompt_tokens: 123,
						completion_tokens: 45,
						total_tokens: 168,
						prompt_tokens_details: { cached_tokens: 7 },
					},
				},
			];
			for (const event of events) {
				res.write('data: ' + JSON.stringify(event) + '\n\n');
			}
			res.write('data: [DONE]\n\n');
			res.end();
		});
	},
);

server.listen(Number(process.env.PODA_UPSTREAM_PORT || 443), process.env.PODA_UPSTREAM_HOST || '0.0.0.0', () =>
	console.log('UPSTREAM_READY ' + server.address().port),
);
