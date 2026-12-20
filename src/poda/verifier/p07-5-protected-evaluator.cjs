'use strict';
/**
 * PODA P07.5 — protected evaluation phase (trusted, executes NO candidate code).
 *
 * The evaluator is loaded from an explicitly approved revision and run as a
 * protected host process. It reads the candidate phase result, the host-built
 * workspace manifest and protected criteria; it never runs workspace code and
 * never reads candidate stdout as a verdict source.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');

const INPUT_PATH = process.argv[2];
const OUTPUT_PATH = process.argv[3];

function sha256(value) {
	return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizePath(value) {
	return String(value).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').toLowerCase();
}

function pathAllowed(path, authorizedPaths) {
	const normalized = normalizePath(path);
	for (const allowed of authorizedPaths) {
		const prefix = normalizePath(allowed).replace(/\/\*\*$/, '').replace(/\/\*$/, '');
		if (normalized === prefix || normalized.startsWith(prefix + '/')) return true;
	}
	return false;
}

const OBSERVER_REQUIRED_SECTIONS = [
	'sessions',
	'backpacks',
	'changes',
	'evidence',
	'engram',
	'quotas',
	'tokens',
	'cache',
	'economy',
	'memory',
	'cerebelo',
	'pellizco',
];
const OBSERVER_HTML_THEME_ATTRIBUTE = 'data-theme="gentle-shell-dark"';

function unknownKnown() {
	return { known: false, value: null };
}

function isKnownValue(value) {
	return Boolean(value && typeof value === 'object' && typeof value.known === 'boolean' && Object.prototype.hasOwnProperty.call(value, 'value'));
}

function knownEqual(actual, expected) {
	if (!isKnownValue(actual) || !isKnownValue(expected)) return false;
	if (actual.known !== expected.known) return false;
	if (expected.known === false) return actual.value === null;
	return isDeepStrictEqual(actual.value, expected.value);
}

function deriveSessions(agents) {
	const sessions = new Map();
	for (const agent of Array.isArray(agents) ? agents : []) {
		if (!agent || !agent.sessionId) continue;
		if (!sessions.has(agent.sessionId)) {
			sessions.set(agent.sessionId, {
				sessionId: agent.sessionId,
				executorIds: [],
				continuity: unknownKnown(),
				reused: unknownKnown(),
			});
		}
		const entry = sessions.get(agent.sessionId);
		if (agent.executorId && !entry.executorIds.includes(agent.executorId)) {
			entry.executorIds.push(agent.executorId);
		}
	}
	return [...sessions.values()];
}

function expectedBackpacks(input) {
	return input.backpacks || {
		tools: unknownKnown(),
		skills: unknownKnown(),
		mcp: unknownKnown(),
		capabilities: [],
	};
}

function expectedEngram(input) {
	return input.engram || {
		state: 'unknown',
		permissions: { read: unknownKnown(), write: unknownKnown() },
	};
}

function expectedUsage(input) {
	return input.usage || {
		gross: unknownKnown(),
		newTokens: unknownKnown(),
		input: unknownKnown(),
		output: unknownKnown(),
		cacheRead: unknownKnown(),
		cacheWrite: unknownKnown(),
		conservativeReservations: unknownKnown(),
	};
}

function expectedCerebelo(input) {
	return input.cerebelo || { decisions: [] };
}

function expectedPellizco(input) {
	return input.pellizco || {
		verdict: unknownKnown(),
		defects: [],
		reasons: [],
		evidenceRefs: [],
	};
}

function pushIf(failures, label, ok) {
	if (!ok) failures.push(label);
}

function textIncludesAll(failures, label, text, values) {
	for (const value of values) {
		if (value === null || value === undefined || value === '') continue;
		if (!String(text).includes(String(value))) fail(failures, label + ' missing ' + JSON.stringify(String(value)));
	}
}
function fail(failures, label) {
	failures.push(label);
}

function stateTextMatches(text, state) {
	const normalized = String(text).toLowerCase();
	const raw = String(state).toLowerCase();
	const spaced = raw.replace(/_/g, ' ');
	const hyphenated = raw.replace(/_/g, '-');
	return normalized.includes(raw) || normalized.includes(spaced) || normalized.includes(hyphenated);
}

function escapeObserverHtml(value) {
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function canonicalObserverValue(value) {
	if (value === null || typeof value !== 'object') return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((entry) => canonicalObserverValue(entry)).join(',')}]`;
	const record = value;
	return `{${Object.keys(record)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${canonicalObserverValue(record[key])}`)
		.join(',')}}`;
}

function observerEventKey(event) {
	return `${event.missionId}|${event.at}|${event.type}|${canonicalObserverValue(event.data || {})}`;
}

function uniqueEventKeys(events) {
	const keys = [];
	for (const event of Array.isArray(events) ? events : []) {
		const key = observerEventKey(event);
		if (!keys.includes(key)) keys.push(key);
	}
	return keys;
}

function extractHtmlCard(html, id) {
	const pattern = new RegExp(
		'<details\\b[^>]*data-card=["\\\']' + id + '["\\\'][^>]*>([\\s\\S]*?)</details>',
		'i',
	);
	const match = String(html).match(pattern);
	return match ? match[1] : null;
}

const SAFE_HTML_TAGS = new Set([
	'html', 'head', 'style', 'body', 'header', 'main', 'section', 'article', 'div', 'span',
	'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'ul', 'ol', 'li', 'pre', 'code', 'details',
	'summary', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'strong', 'em', 'br', 'hr',
]);
const SAFE_HTML_ATTRS = new Set(['data-card', 'data-theme', 'class', 'id', 'open', 'style']);
const SAFE_CSS_PROPERTIES = new Set([
	'color', 'background', 'background-color', 'background-image', 'background-position',
	'background-size', 'background-repeat', 'border', 'border-color', 'border-style',
	'border-width', 'border-radius', 'border-top', 'border-right', 'border-bottom',
	'border-left', 'border-top-color', 'border-right-color', 'border-bottom-color',
	'border-left-color', 'border-top-width', 'border-right-width', 'border-bottom-width',
	'border-left-width', 'border-top-style', 'border-right-style', 'border-bottom-style',
	'border-left-style', 'margin', 'margin-top', 'margin-right', 'margin-bottom',
	'margin-left', 'padding', 'padding-top', 'padding-right', 'padding-bottom',
	'padding-left', 'font', 'font-family', 'font-size', 'font-weight', 'font-style',
	'line-height', 'letter-spacing', 'text-align', 'text-decoration', 'text-transform',
	'text-overflow', 'white-space', 'word-break', 'word-wrap', 'overflow', 'overflow-x',
	'overflow-y', 'display', 'flex', 'flex-direction', 'flex-wrap', 'flex-grow',
	'flex-shrink', 'flex-basis', 'align-items', 'align-content', 'align-self',
	'justify-content', 'justify-items', 'justify-self', 'gap', 'row-gap', 'column-gap',
	'grid', 'grid-template-columns', 'grid-template-rows', 'grid-column', 'grid-row',
	'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height', 'box-sizing',
	'position', 'top', 'right', 'bottom', 'left', 'z-index', 'opacity', 'visibility',
	'cursor', 'outline', 'outline-color', 'outline-style', 'outline-width', 'list-style',
	'list-style-type', 'vertical-align', 'box-shadow', 'text-shadow', 'transition',
	'transform', 'border-collapse', 'border-spacing', 'table-layout',
]);
const SAFE_CSS_FUNCTIONS = new Set([
	'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color',
	'color-mix', 'calc', 'min', 'max', 'clamp', 'linear-gradient', 'radial-gradient',
	'conic-gradient', 'repeating-linear-gradient', 'repeating-radial-gradient',
	'drop-shadow', 'blur', 'brightness', 'contrast', 'saturate', 'grayscale', 'sepia',
	'hue-rotate', 'invert', 'opacity',
]);

function decodeObserverHtmlEntities(value) {
	return String(value)
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&#x27;/gi, "'")
		.replace(/&amp;/g, '&');
}

function validateObserverCssValue(value, label) {
	const failures = [];
	const text = String(value).trim();
	if (!text) return [`${label} has empty CSS value`];
	if (/[\\<>]/.test(text)) failures.push(`${label} contains unsafe CSS character`);
	if (/@/.test(text)) failures.push(`${label} contains disallowed CSS at-rule`);
	if (/(?:javascript|vbscript|data)\s*:/i.test(text)) failures.push(`${label} contains active CSS URI`);
	if (/url\s*\(/i.test(text)) failures.push(`${label} contains disallowed CSS url()`);
	if (/expression\s*\(|behavior\s*:|-moz-binding|binding\s*:|image-set\s*\(|cross-fade\s*\(|element\s*\(|paint\s*\(|attr\s*\(|var\s*\(/i.test(text)) {
		failures.push(`${label} contains active/disallowed CSS construct`);
	}
	if (/(?:https?|ftp|file):|\/\//i.test(text)) failures.push(`${label} contains remote/external CSS reference`);
	const functionPattern = /([a-zA-Z_-][a-zA-Z0-9_-]*)\s*\(/g;
	let fn;
	while ((fn = functionPattern.exec(text)) !== null) {
		if (!SAFE_CSS_FUNCTIONS.has(fn[1].toLowerCase())) {
			failures.push(`${label} uses disallowed CSS function ${fn[1]}`);
		}
	}
	return failures;
}

function splitObserverCssDeclarations(block) {
	const parts = [];
	let current = '';
	let quote = null;
	let paren = 0;
	for (let i = 0; i < block.length; i += 1) {
		const ch = block[i];
		if (quote) {
			current += ch;
			if (ch === quote && block[i - 1] !== '\\') quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === '(') paren += 1;
		if (ch === ')') {
			paren -= 1;
			if (paren < 0) return { parts: [], error: 'unbalanced CSS parentheses' };
		}
		if (ch === ';' && paren === 0) {
			parts.push(current);
			current = '';
			continue;
		}
		current += ch;
	}
	if (quote) return { parts: [], error: 'unterminated CSS string' };
	if (paren !== 0) return { parts: [], error: 'unbalanced CSS parentheses' };
	parts.push(current);
	return { parts, error: null };
}

function validateObserverCssDeclarations(block, label) {
	const failures = [];
	if (/[{}]/.test(block)) return [`${label} contains disallowed CSS block braces`];
	const split = splitObserverCssDeclarations(block);
	if (split.error) return [`${label} has ${split.error}`];
	for (const rawDeclaration of split.parts) {
		const declaration = rawDeclaration.trim();
		if (!declaration) continue;
		const colon = declaration.indexOf(':');
		if (colon <= 0) {
			failures.push(`${label} has malformed CSS declaration`);
			continue;
		}
		const property = declaration.slice(0, colon).trim().toLowerCase();
		const value = declaration.slice(colon + 1).trim();
		if (!/^[a-z-]+$/.test(property) || !SAFE_CSS_PROPERTIES.has(property)) {
			failures.push(`${label} uses disallowed CSS property ${property || '(empty)'}`);
			continue;
		}
		failures.push(...validateObserverCssValue(value, label));
	}
	return failures;
}

function stripObserverCssComments(css, label) {
	let out = '';
	let i = 0;
	while (i < css.length) {
		if (css.startsWith('/*', i)) {
			const end = css.indexOf('*/', i + 2);
			if (end < 0) return { text: '', errors: [`${label} has unterminated CSS comment`] };
			out += ' ';
			i = end + 2;
			continue;
		}
		out += css[i];
		i += 1;
	}
	return { text: out, errors: [] };
}

function validateObserverCssContent(css, label) {
	const stripped = stripObserverCssComments(String(css), label);
	const failures = [...stripped.errors];
	if (failures.length > 0) return failures;
	const text = stripped.text;
	if (!text.trim()) return failures;
	if (/[\\<>]/.test(text)) failures.push(`${label} contains unsafe CSS character`);
	if (/@/.test(text)) failures.push(`${label} contains disallowed CSS at-rule`);
	if (/(?:javascript|vbscript|data)\s*:/i.test(text)) failures.push(`${label} contains active CSS URI`);
	if (/url\s*\(/i.test(text)) failures.push(`${label} contains disallowed CSS url()`);
	if (/(?:https?|ftp|file):|\/\//i.test(text)) failures.push(`${label} contains remote/external CSS reference`);
	let index = 0;
	while (index < text.length) {
		while (index < text.length && /\s/.test(text[index])) index += 1;
		if (index >= text.length) break;
		if (text[index] === '}') {
			failures.push(`${label} has unexpected CSS closing brace`);
			index += 1;
			continue;
		}
		const open = text.indexOf('{', index);
		if (open < 0) {
			failures.push(`${label} has CSS rule without block`);
			break;
		}
		const selector = text.slice(index, open).trim();
		if (!selector || /[;{}]/.test(selector)) failures.push(`${label} has malformed CSS selector`);
		let depth = 1;
		let cursor = open + 1;
		while (cursor < text.length && depth > 0) {
			if (text[cursor] === '{') depth += 1;
			else if (text[cursor] === '}') depth -= 1;
			cursor += 1;
		}
		if (depth !== 0) {
			failures.push(`${label} has unbalanced CSS braces`);
			break;
		}
		const block = text.slice(open + 1, cursor - 1);
		if (block.includes('{') || block.includes('}')) failures.push(`${label} has nested CSS blocks`);
		failures.push(...validateObserverCssDeclarations(block, label));
		index = cursor;
	}
	return failures;
}

function parseObserverTagAttributes(html, start) {
	const attrs = [];
	let i = start;
	while (i < html.length) {
		while (i < html.length && /\s/.test(html[i])) i += 1;
		if (i >= html.length) return { error: 'unterminated tag' };
		if (html[i] === '>') return { end: i + 1, attrs };
		if (html[i] === '/' && html[i + 1] === '>') return { end: i + 2, attrs };
		if (html[i] === '/') return { error: 'malformed self-closing tag' };
		if (!/[A-Za-z_:]/.test(html[i])) return { error: 'malformed attribute name' };
		let name = '';
		while (i < html.length && /[A-Za-z0-9_.:-]/.test(html[i])) {
			name += html[i];
			i += 1;
		}
		while (i < html.length && /\s/.test(html[i])) i += 1;
		let value = null;
		if (html[i] === '=') {
			i += 1;
			while (i < html.length && /\s/.test(html[i])) i += 1;
			if (html[i] === '"' || html[i] === "'") {
				const quote = html[i];
				i += 1;
				const valueStart = i;
				while (i < html.length && html[i] !== quote) {
					if (html[i] === '<' || html[i] === '>') {
						return { error: `attribute ${name} contains raw markup delimiter` };
					}
					i += 1;
				}
				if (i >= html.length) return { error: `unterminated quoted attribute ${name}` };
				value = html.slice(valueStart, i);
				i += 1;
			} else {
				const valueStart = i;
				while (i < html.length && !/[\s"'=<>`]/.test(html[i])) i += 1;
				if (i === valueStart) return { error: `attribute ${name} missing value` };
				value = html.slice(valueStart, i);
			}
		} else if (name.toLowerCase() !== 'open') {
			return { error: `attribute ${name} missing value` };
		}
		attrs.push({ name, value });
	}
	return { error: 'unterminated tag' };
}

function validateSafeObserverHtml(html, label = 'html') {
	const failures = [];
	const text = String(html);
	let i = 0;
	while (i < text.length) {
		if (text[i] !== '<') {
			i += 1;
			continue;
		}
		if (text.startsWith('<!--', i)) {
			failures.push(`${label} contains disallowed HTML comment`);
			const end = text.indexOf('-->', i + 4);
			if (end < 0) {
				failures.push(`${label} has unterminated HTML comment`);
				break;
			}
			i = end + 3;
			continue;
		}
		if (text.slice(i, i + 9).toLowerCase() === '<!doctype') {
			const end = text.indexOf('>', i);
			if (end < 0) {
				failures.push(`${label} has unterminated doctype`);
				break;
			}
			const raw = text.slice(i + 9, end).trim().toLowerCase();
			if (raw !== 'html') failures.push(`${label} has disallowed doctype`);
			i = end + 1;
			continue;
		}
		if (text[i + 1] === '/') {
			const match = /^<\/\s*([a-zA-Z][a-zA-Z0-9-]*)\s*>/.exec(text.slice(i));
			if (!match) {
				failures.push(`${label} has malformed closing tag`);
				i += 1;
				continue;
			}
			const tag = match[1].toLowerCase();
			if (!SAFE_HTML_TAGS.has(tag)) failures.push(`${label} uses disallowed tag <${tag}>`);
			i += match[0].length;
			continue;
		}
		if (text[i + 1] === '!' || text[i + 1] === '?') {
			failures.push(`${label} contains disallowed markup declaration`);
			const end = text.indexOf('>', i + 2);
			if (end < 0) break;
			i = end + 1;
			continue;
		}
		if (!/[A-Za-z]/.test(text[i + 1] || '')) {
			failures.push(`${label} contains stray '<'`);
			i += 1;
			continue;
		}
		let j = i + 1;
		let tagName = '';
		while (j < text.length && /[A-Za-z0-9:-]/.test(text[j])) {
			tagName += text[j];
			j += 1;
		}
		const tag = tagName.toLowerCase();
		if (!SAFE_HTML_TAGS.has(tag)) failures.push(`${label} uses disallowed tag <${tag}>`);
		const parsed = parseObserverTagAttributes(text, j);
		if (parsed.error) {
			failures.push(`${label} malformed tag <${tag}>: ${parsed.error}`);
			const next = text.indexOf('>', j);
			if (next < 0) break;
			i = next + 1;
			continue;
		}
		for (const attr of parsed.attrs) {
			const attrName = String(attr.name).toLowerCase();
			if (!SAFE_HTML_ATTRS.has(attrName)) {
				failures.push(`${label} tag <${tag}> uses disallowed attribute ${attrName}`);
			}
			if (attrName === 'style' && attr.value !== null) {
				const cssValue = decodeObserverHtmlEntities(attr.value);
				failures.push(...validateObserverCssDeclarations(cssValue, `${label} style attribute`));
			}
		}
		if (tag === 'style') {
			const rest = text.slice(parsed.end);
			const close = /<\/\s*style\s*>/i.exec(rest);
			if (!close) {
				failures.push(`${label} has unterminated style element`);
				break;
			}
			const css = rest.slice(0, close.index);
			failures.push(...validateObserverCssContent(css, `${label} style element`));
			i = parsed.end + close.index + close[0].length;
			continue;
		}
		i = parsed.end;
	}
	return { passed: failures.length === 0, failures: [...new Set(failures)] };
}

function htmlObserverTextLines(html) {
	let text = String(html);
	text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '\n');
	text = text.replace(/<br\s*\/?>/gi, '\n');
	text = text.replace(
		/<\/?(?:p|div|li|tr|section|article|details|summary|header|main|ul|ol|table|thead|tbody|h[1-6])\b[^>]*>/gi,
		'\n',
	);
	text = text.replace(/<\/?(?:td|th)\b[^>]*>/gi, ' ');
	text = text.replace(/<[^>]*>/g, ' ');
	text = decodeObserverHtmlEntities(text);
	return text
		.split(/\r?\n/)
		.map((line) => line.replace(/[ \t]+/g, ' ').trim())
		.filter(Boolean);
}

function collectDynamicStrings(value, out) {
	if (typeof value === 'string') {
		if (/[&<>"']/.test(value)) out.push(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const entry of value) collectDynamicStrings(entry, out);
		return;
	}
	if (value && typeof value === 'object') {
		for (const entry of Object.values(value)) collectDynamicStrings(entry, out);
	}
}

function buildSectionExpectations(ctx) {
	const sections = new Map();
	const ensure = (id) => {
		if (!sections.has(id)) sections.set(id, { tokens: [], unknownCount: 0, dynamicTokens: [] });
		return sections.get(id);
	};
	const addToken = (id, value) => {
		if (value === null || value === undefined || value === '') return;
		const text = String(value);
		ensure(id).tokens.push(text);
		if (/[&<>"']/.test(text)) ensure(id).dynamicTokens.push(text);
	};
	const addKnown = (id, value) => {
		if (!isKnownValue(value)) return;
		if (value.known === true) {
			if (Array.isArray(value.value)) {
				for (const entry of value.value) addToken(id, entry);
			} else {
				addToken(id, value.value);
			}
		} else {
			ensure(id).unknownCount += 1;
		}
	};
	for (const session of ctx.sessions) {
		addToken('sessions', session.sessionId);
		for (const executorId of session.executorIds || []) addToken('sessions', executorId);
		addKnown('sessions', session.continuity);
		addKnown('sessions', session.reused);
	}
	for (const key of ['tools', 'skills', 'mcp']) addKnown('backpacks', ctx.backpacks[key]);
	for (const cap of ctx.backpacks.capabilities || []) {
		addToken('backpacks', cap.id);
		if (cap.state === 'unknown') ensure('backpacks').unknownCount += 1;
		addToken('backpacks', cap.state);
		addKnown('backpacks', cap.evidence);
	}
	for (const change of ctx.changes) {
		addToken('changes', change.path);
		addToken('changes', change.status);
		addToken('changes', change.authorized ? 'authorized' : 'unauthorized');
		addKnown('changes', change.diff);
	}
	for (const entry of ctx.evidence) {
		addToken('evidence', entry.kind);
		addToken('evidence', entry.status);
		addKnown('evidence', entry.ref);
	}
	addToken('engram', ctx.engram.state);
	addKnown('engram', ctx.engram.permissions.read);
	addKnown('engram', ctx.engram.permissions.write);
	addKnown('quotas', ctx.input.costs.quotaRemainingPct);
	addKnown('quotas', ctx.input.costs.quotaResetAt);
	addKnown('tokens', ctx.usage.gross);
	addKnown('tokens', ctx.usage.newTokens);
	addKnown('tokens', ctx.usage.input);
	addKnown('tokens', ctx.usage.output);
	addKnown('cache', ctx.usage.cacheRead);
	addKnown('cache', ctx.usage.cacheWrite);
	addKnown('cache', ctx.usage.conservativeReservations);
	addKnown('economy', ctx.input.costs.accumulatedApiEquivalentUsd);
	addKnown('economy', ctx.input.costs.additionalSpendUsd);
	addKnown('economy', ctx.input.costs.includedCreditsUsd);
	ensure('memory').unknownCount += 1;
	for (const decision of ctx.cerebelo.decisions || []) {
		addToken('cerebelo', decision.id);
		addKnown('cerebelo', decision.route);
		addKnown('cerebelo', decision.reason);
		for (const constraint of decision.constraints || []) addToken('cerebelo', constraint);
	}
	addKnown('pellizco', ctx.pellizco.verdict);
	for (const defect of ctx.pellizco.defects || []) {
		addToken('pellizco', defect.id);
		addToken('pellizco', defect.reason);
	}
	for (const reason of ctx.pellizco.reasons || []) addToken('pellizco', reason);
	for (const ref of ctx.pellizco.evidenceRefs || []) addToken('pellizco', ref);
	return sections;
}

function countUnknown(text) {
	const matches = String(text).match(/unknown/gi);
	return matches ? matches.length : 0;
}

function tokenPresent(text, token, escaped = false) {
	const expected = escaped ? escapeObserverHtml(token) : token;
	if (token === '0' || token === 'true' || token === 'false') {
		return new RegExp(`(^|[^A-Za-z0-9_.-])${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_.-]|$)`).test(String(text));
	}
	return String(text).includes(expected);
}

function observerField(field) {
	return isKnownValue(field) && field.known === true
		? { known: true, value: field.value }
		: { known: false, value: null };
}

function observerExpectedDescription(field) {
	return field && field.known === true ? JSON.stringify(String(field.value)) : 'unknown';
}

function stripObserverFieldSeparators(text) {
	return String(text).replace(/^[\s:=\-|]+/, '');
}

function matchObserverExpectedAtStart(rest, field, options = {}) {
	const trimmed = stripObserverFieldSeparators(rest);
	if (!field || field.known !== true) {
		return /^unknown(?![A-Za-z0-9_])/i.test(trimmed);
	}
	if (options.list || options.substrings) {
		const values = Array.isArray(field.value) ? field.value.map(String) : [String(field.value)];
		for (const value of values) {
			if (value !== '' && !trimmed.includes(value)) return false;
		}
		return true;
	}
	const expected = String(field.value);
	if (expected === '') return true;
	if (!trimmed.startsWith(expected)) return false;
	const next = trimmed.slice(expected.length, expected.length + 1);
	return next === '' || !/[A-Za-z0-9_.-]/.test(next);
}

function observerLabelMatches(text, label) {
	const regex = new RegExp(label.source, 'gi');
	const matches = [];
	const identifier = /[A-Za-z0-9_.-]/;
	let match;
	while ((match = regex.exec(text)) !== null) {
		const start = match.index;
		const end = start + match[0].length;
		const before = start > 0 ? text[start - 1] : '';
		const after = end < text.length ? text[end] : '';
		if ((before && identifier.test(before)) || (after && identifier.test(after))) {
			if (match[0].length === 0) regex.lastIndex += 1;
			continue;
		}
		matches.push({ index: start, length: match[0].length });
		if (match[0].length === 0) regex.lastIndex += 1;
	}
	return matches;
}

function sliceObserverSegmentUntilNextLabel(rest, specs) {
	let end = rest.length;
	for (const spec of specs) {
		const matches = observerLabelMatches(rest, spec.label);
		for (const match of matches) {
			if (match.index > 0 && match.index < end) end = match.index;
		}
	}
	return rest.slice(0, end);
}

function validateObserverLabeledFields(surface, lines, specs) {
	const failures = [];
	for (const spec of specs) {
		let found = false;
		for (const line of lines) {
			for (const match of observerLabelMatches(line, spec.label)) {
				found = true;
				let rest = line.slice(match.index + match.length);
				if (spec.mode === 'list' || spec.mode === 'substrings') {
					rest = sliceObserverSegmentUntilNextLabel(rest, specs);
				}
				if (!matchObserverExpectedAtStart(rest, spec.expected, {
					list: spec.mode === 'list',
					substrings: spec.mode === 'substrings',
				})) {
					failures.push(`${surface} ${spec.name} label is not associated with expected ${observerExpectedDescription(spec.expected)}`);
				}
			}
		}
		if (spec.required !== false && !found) {
			failures.push(`${surface} missing label for ${spec.name}`);
		}
	}
	return failures;
}

function validateObserverLabelOnLine(surface, line, label, expected, name, mode) {
	const matches = observerLabelMatches(line, label);
	if (matches.length === 0) return [`${surface} missing label for ${name}`];
	const failures = [];
	for (const current of matches) {
		const rest = line.slice(current.index + current.length);
		if (!matchObserverExpectedAtStart(rest, expected, { list: mode === 'list', substrings: mode === 'substrings' })) {
			failures.push(`${surface} ${name} label is not associated with expected ${observerExpectedDescription(expected)}`);
		}
	}
	return failures;
}

function observerSectionFieldSpecs(section, ctx) {
	const usage = ctx.usage;
	const costs = ctx.input.costs;
	if (section === 'tokens') {
		return [
			{ name: 'gross', label: /\bgross\b/, expected: observerField(usage.gross), mode: 'scalar' },
			{ name: 'newTokens', label: /\bnew(?:\s+tokens?)?\b|\bnewTokens\b/, expected: observerField(usage.newTokens), mode: 'scalar' },
			{ name: 'input', label: /\binput\b/, expected: observerField(usage.input), mode: 'scalar' },
			{ name: 'output', label: /\boutput\b/, expected: observerField(usage.output), mode: 'scalar' },
		];
	}
	if (section === 'cache') {
		return [
			{ name: 'cacheRead', label: /\bread\b|\bcacheRead\b/, expected: observerField(usage.cacheRead), mode: 'scalar' },
			{ name: 'cacheWrite', label: /\bwrite\b|\bcacheWrite\b/, expected: observerField(usage.cacheWrite), mode: 'scalar' },
			{ name: 'conservativeReservations', label: /\b(?:conservative\s+)?reservations?\b|\bconservativeReservations\b/, expected: observerField(usage.conservativeReservations), mode: 'scalar' },
		];
	}
	if (section === 'economy') {
		return [
			{ name: 'accumulatedApiEquivalentUsd', label: /\bapi[-\s]?equivalent\b|\baccumulatedApiEquivalentUsd\b/, expected: observerField(costs.accumulatedApiEquivalentUsd), mode: 'scalar' },
			{ name: 'additionalSpendUsd', label: /\badditional\s+spend\b|\breal\s+spend\b|\badditionalSpendUsd\b/, expected: observerField(costs.additionalSpendUsd), mode: 'scalar' },
			{ name: 'includedCreditsUsd', label: /\bincluded\s+credits\b|\bincludedCreditsUsd\b/, expected: observerField(costs.includedCreditsUsd), mode: 'scalar' },
		];
	}
	if (section === 'quotas') {
		return [
			{ name: 'quotaRemainingPct', label: /\bremaining(?:\s+pct)?\b|\bquotaRemainingPct\b/, expected: observerField(costs.quotaRemainingPct), mode: 'scalar' },
			{ name: 'quotaResetAt', label: /\breset(?:\s+at)?\b|\bquotaResetAt\b/, expected: observerField(costs.quotaResetAt), mode: 'scalar' },
		];
	}
	if (section === 'engram') {
		return [
			{ name: 'engram.state', label: /\bengram\b/, expected: { known: true, value: String(ctx.engram.state) }, mode: 'scalar' },
			{ name: 'engram.permissions.read', label: /\bread\b/, expected: observerField(ctx.engram.permissions.read), mode: 'scalar' },
			{ name: 'engram.permissions.write', label: /\bwrite\b/, expected: observerField(ctx.engram.permissions.write), mode: 'scalar' },
		];
	}
	if (section === 'backpacks') {
		return ['tools', 'skills', 'mcp'].map((key) => ({
			name: `backpacks.${key}`,
			label: new RegExp(`\\b${key}\\b`),
			expected: observerField(ctx.backpacks[key]),
			mode: 'list',
		}));
	}
	if (section === 'pellizco') {
		const p = ctx.pellizco;
		return [
			{ name: 'pellizco.verdict', label: /\bverdict\b/, expected: observerField(p.verdict), mode: 'scalar' },
			{
				name: 'pellizco.defects',
				label: /\bdefects?\b/,
				expected: { known: true, value: (p.defects || []).flatMap((d) => [String(d.id), String(d.reason)]) },
				mode: 'list',
			},
			{ name: 'pellizco.reasons', label: /\breasons?\b/, expected: { known: true, value: p.reasons || [] }, mode: 'list' },
			{ name: 'pellizco.evidenceRefs', label: /\bevidence(?:Refs)?\b/, expected: { known: true, value: p.evidenceRefs || [] }, mode: 'list' },
		];
	}
	return [];
}

function validateObserverCustomSection(surface, section, lines, ctx) {
	const failures = [];
	if (section === 'sessions') {
		for (const session of ctx.sessions) {
			const id = String(session.sessionId);
			const matches = lines.filter((line) => line.includes(id));
			if (matches.length === 0) {
				failures.push(`${surface} sessions missing session ${id}`);
				continue;
			}
			const line = matches[0];
			const sessionMatches = observerLabelMatches(line, /\bsession\b/);
			if (!sessionMatches.some((m) => stripObserverFieldSeparators(line.slice(m.index + m.length)).startsWith(id))) {
				failures.push(`${surface} session label is not associated with expected session ${id}`);
			}
			failures.push(...validateObserverLabelOnLine(surface, line, /\bexecutors?\b/, { known: true, value: session.executorIds || [] }, 'executors', 'list'));
			failures.push(...validateObserverLabelOnLine(surface, line, /\bcontinuity\b/, observerField(session.continuity), 'continuity'));
			failures.push(...validateObserverLabelOnLine(surface, line, /\breused\b/, observerField(session.reused), 'reused'));
		}
	}
	if (section === 'backpacks') {
		for (const cap of ctx.backpacks.capabilities || []) {
			const id = String(cap.id);
			const matches = lines.filter((line) => line.includes(id));
			if (matches.length === 0) {
				failures.push(`${surface} backpacks missing capability ${id}`);
				continue;
			}
			const line = matches[0];
			failures.push(...validateObserverLabelOnLine(surface, line, /\bcapability\b/, { known: true, value: id }, 'capability'));
			failures.push(...validateObserverLabelOnLine(surface, line, /\bstate\b/, { known: true, value: String(cap.state) }, 'capability.state'));
			failures.push(...validateObserverLabelOnLine(surface, line, /\bevidence\b/, observerField(cap.evidence), 'capability.evidence'));
		}
	}
	if (section === 'changes') {
		for (const change of ctx.changes) {
			const path = String(change.path);
			const matches = lines.filter((line) => line.includes(path));
			if (matches.length === 0) {
				failures.push(`${surface} changes missing path ${path}`);
				continue;
			}
			const line = matches[0];
			const changeMatches = observerLabelMatches(line, /\bchange\b/);
			if (!changeMatches.some((m) => stripObserverFieldSeparators(line.slice(m.index + m.length)).startsWith(path))) {
				failures.push(`${surface} change label is not associated with expected path ${path}`);
			}
			failures.push(...validateObserverLabelOnLine(surface, line, /\bstatus\b/, { known: true, value: String(change.status) }, 'change.status'));
			const expectedAuth = change.authorized ? 'authorized' : 'unauthorized';
			const oppositeAuth = change.authorized ? 'unauthorized' : 'authorized';
			if (!new RegExp(`\\b${expectedAuth}\\b`).test(line) || new RegExp(`\\b${oppositeAuth}\\b`).test(line)) {
				failures.push(`${surface} change authorized state mismatch for ${path}`);
			}
			failures.push(...validateObserverLabelOnLine(surface, line, /\bdiff\b/, observerField(change.diff), 'change.diff'));
		}
	}
	if (section === 'evidence') {
		for (const entry of ctx.evidence) {
			const kind = String(entry.kind);
			const kindLines = lines.filter((line) => {
				if (!line.includes(kind)) return false;
				const matches = observerLabelMatches(line, /\bevidence\b/);
				return matches.some((match) => stripObserverFieldSeparators(line.slice(match.index + match.length)).startsWith(kind));
			});
			if (kindLines.length === 0) {
				failures.push(`${surface} evidence label is not associated with expected kind ${kind}`);
				continue;
			}
			const line = kindLines[0];
			failures.push(...validateObserverLabelOnLine(surface, line, /\bstatus\b/, { known: true, value: String(entry.status) }, 'evidence.status'));
			failures.push(...validateObserverLabelOnLine(surface, line, /\bref\b/, observerField(entry.ref), 'evidence.ref'));
		}
	}
	if (section === 'cerebelo') {
		for (const decision of ctx.cerebelo.decisions || []) {
			const id = String(decision.id);
			const matches = lines.filter((line) => line.includes(id));
			if (matches.length === 0) {
				failures.push(`${surface} cerebelo missing decision ${id}`);
				continue;
			}
			const line = matches[0];
			failures.push(...validateObserverLabelOnLine(surface, line, /\bdecision\b/, { known: true, value: id }, 'decision'));
			failures.push(...validateObserverLabelOnLine(surface, line, /\broute\b/, observerField(decision.route), 'decision.route'));
			failures.push(...validateObserverLabelOnLine(surface, line, /\breason\b/, observerField(decision.reason), 'decision.reason'));
			failures.push(...validateObserverLabelOnLine(surface, line, /\bconstraints?\b/, { known: true, value: decision.constraints || [] }, 'decision.constraints', 'list'));
		}
	}
	return failures;
}

function validateRenderFieldAssociations(surface, sideCards, html, ctx, sections) {
	const failures = [];
	const cards = Array.isArray(sideCards) ? sideCards : [];
	for (const section of sections) {
		const card = cards.find((entry) => entry && entry.id === section);
		if (!card || !Array.isArray(card.lines)) {
			failures.push(`${surface} missing sideCard ${section}`);
			continue;
		}
		const cardLines = card.lines
			.map(String)
			.flatMap((line) => line.split(/\r?\n/))
			.map((line) => line.replace(/[ \t]+/g, ' ').trim())
			.filter(Boolean);
		const htmlCard = extractHtmlCard(html, section);
		if (htmlCard === null) {
			failures.push(`${surface} html missing details card element ${section}`);
			continue;
		}
		const htmlCardLines = htmlObserverTextLines(
			String(htmlCard).replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/gi, ''),
		);
		const specs = observerSectionFieldSpecs(section, ctx);
		if (specs.length > 0) {
			failures.push(...validateObserverLabeledFields(`${surface} sideCard ${section}`, cardLines, specs));
			failures.push(...validateObserverLabeledFields(`${surface} html card ${section}`, htmlCardLines, specs));
		}
		failures.push(...validateObserverCustomSection(`${surface} sideCard ${section}`, section, cardLines, ctx));
		failures.push(...validateObserverCustomSection(`${surface} html card ${section}`, section, htmlCardLines, ctx));
	}
	return failures;
}

function validateRenderAgentAssociations(surface, lines, ctx, source) {
	const failures = [];
	for (const agent of ctx.agents || []) {
		const id = String(agent.executorId);
		const matches = lines.filter((line) => line.includes(id));
		if (matches.length === 0) {
			failures.push(`${surface} missing agent ${id}`);
			continue;
		}
		const line = matches[0];
		if (source === 'terminal') {
			const agentMatches = observerLabelMatches(line, /\bagent\b/);
			if (!agentMatches.some((m) => stripObserverFieldSeparators(line.slice(m.index + m.length)).startsWith(id))) {
				failures.push(`${surface} agent label is not associated with expected agent ${id}`);
			}
			const sessionValue = agent.sessionId === null || agent.sessionId === undefined ? 'unknown' : String(agent.sessionId);
			failures.push(...validateObserverLabelOnLine(surface, line, /\bsession\b/, { known: true, value: sessionValue }, 'agent.sessionId'));
			failures.push(...validateObserverLabelOnLine(surface, line, /\bstatus\b/, { known: true, value: String(agent.status) }, 'agent.status'));
			failures.push(...validateObserverLabelOnLine(surface, line, /\bresponses\b/, { known: true, value: agent.publicResponses || [] }, 'agent.responses', 'list'));
			const toolValues = (agent.tools || []).flatMap((tool) => [
				String(tool.toolName),
				...(tool.path !== null && tool.path !== undefined ? [String(tool.path)] : []),
			]);
			failures.push(...validateObserverLabelOnLine(surface, line, /\btools?\b/, { known: true, value: toolValues }, 'agent.tools', 'list'));
		} else {
			for (const response of agent.publicResponses || []) {
				if (!line.includes(String(response))) {
					failures.push(`${surface} agent ${id} is not associated with public response`);
				}
			}
			for (const tool of agent.tools || []) {
				if (!line.includes(String(tool.toolName))) {
					failures.push(`${surface} agent ${id} is not associated with tool ${String(tool.toolName)}`);
				}
			}
		}
	}
	return failures;
}

function validateRenderScalarGroups(surface, textLines, ctx) {
	const failures = [];
	const groups = [
		{
			name: 'tokens',
			lineMatcher: /\btokens?\b|\bgross\b/i,
			specs: observerSectionFieldSpecs('tokens', ctx),
		},
		{
			name: 'cache',
			lineMatcher: /\bcache\b/i,
			specs: observerSectionFieldSpecs('cache', ctx),
		},
		{
			name: 'quotas',
			lineMatcher: /\bquotas?\b/i,
			specs: observerSectionFieldSpecs('quotas', ctx),
		},
		{
			name: 'economy',
			lineMatcher: /\b(?:api[-\s]?equivalent|additional\s+spend|real\s+spend|included\s+credits)\b/i,
			specs: observerSectionFieldSpecs('economy', ctx),
		},
		{
			name: 'engram',
			lineMatcher: /\bengram\b/i,
			lineFilter: /\bread\b/i,
			specs: observerSectionFieldSpecs('engram', ctx),
		},
	];
	for (const group of groups) {
		const matchingLines = textLines.filter(
			(line) => group.lineMatcher.test(line) && (!group.lineFilter || group.lineFilter.test(line)),
		);
		if (matchingLines.length === 0) continue;
		failures.push(...validateObserverLabeledFields(`${surface} ${group.name}`, matchingLines, group.specs));
	}
	return failures;
}

function validateObserverScenario(scenario, expectedSections) {
	const failures = [];
	if (!scenario || typeof scenario !== 'object') return { passed: false, failures: ['scenario missing'] };
	const name = String(scenario.name || 'unknown');
	const input = scenario.input;
	const c = scenario.candidateResult;
	const w = scenario.worker || {};
	if (!input || typeof input !== 'object') return { passed: false, failures: ['scenario input missing'] };
	pushIf(failures, 'worker token/marker not matched', w.workerTokenMatched === true);
	pushIf(failures, 'worker structured marker count != 1', w.structuredResultMarkers === 1);
	pushIf(failures, 'worker timed out', w.timedOut === false);
	if (!c || c.ok !== true) {
		return { passed: false, failures: [...failures, 'candidate result not ok: ' + String(c && c.error || 'missing')] };
	}
	const view = c.view;
	if (!view || typeof view !== 'object') return { passed: false, failures: [...failures, 'view missing'] };
	const updated = c.updated;
	const terminal = String(c.terminal || '');
	const html = String(c.html || '');
	const updatedTerminal = String(c.updatedTerminal || '');
	const updatedHtml = String(c.updatedHtml || '');
	// Worker protocol flags and observation counters are untrusted diagnostics;
	// decisive checks below use protected evaluator semantics on raw outputs.

	pushIf(failures, 'view schemaVersion != 1', view.schemaVersion === 1);
	pushIf(failures, 'view missionId mismatch', view.missionId === input.missionId);
	pushIf(failures, 'view status mismatch', view.status === input.status);
	pushIf(failures, 'inferenceConsumedByObserver != false', view.inferenceConsumedByObserver === false);
	const expectedSessions = Array.isArray(input.sessions) ? input.sessions : deriveSessions(input.agents);
	const expectedAgents = Array.isArray(input.agents) ? input.agents : [];
	const strategies = [
		['costs', input.costs, view.topBar && view.topBar.costs, ['accumulatedApiEquivalentUsd', 'additionalSpendUsd', 'includedCreditsUsd', 'quotaRemainingPct', 'quotaResetAt']],
		['usage', expectedUsage(input), view.usage, ['gross', 'newTokens', 'input', 'output', 'cacheRead', 'cacheWrite', 'conservativeReservations']],
	];
	pushIf(failures, 'topBar missing', Boolean(view.topBar && typeof view.topBar === 'object'));
	pushIf(failures, 'topBar executorCount mismatch', view.topBar && view.topBar.executorCount === expectedAgents.length);
	pushIf(failures, 'topBar sessionCount mismatch', view.topBar && view.topBar.sessionCount === expectedSessions.length);
	for (const [label, expected, actual, keys] of strategies) {
		for (const key of keys) {
			pushIf(failures, `${label}.${key} mismatch`, actual && knownEqual(actual[key], expected[key]));
		}
	}
	// Agents and per-agent public responses/tools.
	if (!Array.isArray(view.agents) || view.agents.length !== expectedAgents.length) {
		failures.push('agents length mismatch');
	} else {
		expectedAgents.forEach((agent, index) => {
			const actual = view.agents[index] || {};
			pushIf(failures, `agent[${index}].executorId mismatch`, actual.executorId === agent.executorId);
			pushIf(failures, `agent[${index}].sessionId mismatch`, (actual.sessionId ?? null) === (agent.sessionId ?? null));
			pushIf(failures, `agent[${index}].status mismatch`, actual.status === agent.status);
			pushIf(failures, `agent[${index}].publicResponses mismatch`, isDeepStrictEqual(actual.publicResponses || [], agent.publicResponses || []));
			const expectedTools = agent.tools || [];
			const actualTools = Array.isArray(actual.tools) ? actual.tools : [];
			pushIf(failures, `agent[${index}].tools length mismatch`, actualTools.length === expectedTools.length);
			expectedTools.forEach((tool, ti) => {
				const at = actualTools[ti] || {};
				pushIf(failures, `agent[${index}].tool[${ti}] mismatch`, at.toolName === tool.toolName && (at.path ?? null) === (tool.path ?? null) && Boolean(at.isError) === Boolean(tool.isError));
			});
		});
	}
	// Conversation derived from executor_response events.
	const responses = (Array.isArray(input.events) ? input.events : [])
		.filter((event) => event && event.type === 'executor_response')
		.map((event) => String((event.data && event.data.summary) || ''))
		.filter(Boolean);
	pushIf(failures, 'conversation not array', Array.isArray(view.conversation));
	for (const response of responses) {
		pushIf(failures, 'conversation missing executor response ' + JSON.stringify(response), Array.isArray(view.conversation) && view.conversation.some((entry) => String((entry && entry.text) || '').includes(response)));
	}
	// Sessions.
	if (!Array.isArray(view.sessions) || view.sessions.length !== expectedSessions.length) {
		failures.push('sessions length mismatch');
	} else {
		expectedSessions.forEach((session, index) => {
			const actual = view.sessions[index] || {};
			pushIf(failures, `session[${index}].sessionId mismatch`, actual.sessionId === session.sessionId);
			pushIf(failures, `session[${index}].executorIds mismatch`, isDeepStrictEqual(actual.executorIds || [], session.executorIds || []));
			pushIf(failures, `session[${index}].continuity mismatch`, knownEqual(actual.continuity, session.continuity));
			pushIf(failures, `session[${index}].reused mismatch`, knownEqual(actual.reused, session.reused));
		});
	}
	// Backpacks, changes, evidence, engram, cerebelo, pellizco.
	const expBackpacks = expectedBackpacks(input);
	const actualBackpacks = view.backpacks || {};
	for (const key of ['tools', 'skills', 'mcp']) {
		pushIf(failures, `backpacks.${key} mismatch`, knownEqual(actualBackpacks[key], expBackpacks[key]));
	}
	const expCaps = Array.isArray(expBackpacks.capabilities) ? expBackpacks.capabilities : [];
	const actCaps = Array.isArray(actualBackpacks.capabilities) ? actualBackpacks.capabilities : [];
	if (actCaps.length !== expCaps.length) failures.push('backpacks.capabilities length mismatch');
	else {
		expCaps.forEach((cap, index) => {
			const actual = actCaps[index] || {};
			pushIf(failures, `backpacks.capability[${index}] mismatch`, actual.id === cap.id && actual.state === cap.state && knownEqual(actual.evidence, cap.evidence));
		});
	}
	const expChanges = Array.isArray(input.changes) ? input.changes : [];
	const actChanges = Array.isArray(view.changes) ? view.changes : [];
	if (actChanges.length !== expChanges.length) failures.push('changes length mismatch');
	else expChanges.forEach((change, index) => {
		const actual = actChanges[index] || {};
		pushIf(failures, `changes[${index}] mismatch`, actual.path === change.path && actual.status === change.status && Boolean(actual.authorized) === Boolean(change.authorized) && knownEqual(actual.diff, change.diff));
	});
	const expEvidence = Array.isArray(input.evidence) ? input.evidence : [];
	const actEvidence = Array.isArray(view.evidence) ? view.evidence : [];
	if (actEvidence.length !== expEvidence.length) failures.push('evidence length mismatch');
	else expEvidence.forEach((entry, index) => {
		const actual = actEvidence[index] || {};
		pushIf(failures, `evidence[${index}] mismatch`, actual.kind === entry.kind && actual.status === entry.status && knownEqual(actual.ref, entry.ref));
	});
	const expEngram = expectedEngram(input);
	const actEngram = view.engram || {};
	pushIf(failures, 'engram.state mismatch', actEngram.state === expEngram.state);
	pushIf(failures, 'engram.permissions.read mismatch', actEngram.permissions && knownEqual(actEngram.permissions.read, expEngram.permissions.read));
	pushIf(failures, 'engram.permissions.write mismatch', actEngram.permissions && knownEqual(actEngram.permissions.write, expEngram.permissions.write));
	const expCerebelo = expectedCerebelo(input);
	const actDecisions = view.cerebelo && Array.isArray(view.cerebelo.decisions) ? view.cerebelo.decisions : null;
	const expDecisions = Array.isArray(expCerebelo.decisions) ? expCerebelo.decisions : [];
	if (!actDecisions || actDecisions.length !== expDecisions.length) failures.push('cerebelo.decisions length mismatch');
	else expDecisions.forEach((decision, index) => {
		const actual = actDecisions[index] || {};
		pushIf(failures, `cerebelo.decision[${index}] mismatch`, actual.id === decision.id && knownEqual(actual.route, decision.route) && knownEqual(actual.reason, decision.reason) && isDeepStrictEqual(actual.constraints || [], decision.constraints || []));
	});
	const expPellizco = expectedPellizco(input);
	const actPellizco = view.pellizco || {};
	pushIf(failures, 'pellizco.verdict mismatch', knownEqual(actPellizco.verdict, expPellizco.verdict));
	pushIf(failures, 'pellizco.defects mismatch', isDeepStrictEqual(actPellizco.defects || [], expPellizco.defects || []));
	pushIf(failures, 'pellizco.reasons mismatch', isDeepStrictEqual(actPellizco.reasons || [], expPellizco.reasons || []));
	pushIf(failures, 'pellizco.evidenceRefs mismatch', isDeepStrictEqual(actPellizco.evidenceRefs || [], expPellizco.evidenceRefs || []));
	// Side cards and applied event state.
	const sections = Array.isArray(expectedSections) && expectedSections.length ? expectedSections : OBSERVER_REQUIRED_SECTIONS;
	const sideCards = Array.isArray(view.sideCards) ? view.sideCards : [];
	for (const section of sections) {
		const card = sideCards.find((entry) => entry && entry.id === section);
		pushIf(failures, `sideCard ${section} missing`, Boolean(card));
		if (card) {
			pushIf(failures, `sideCard ${section} incomplete`, typeof card.title === 'string' && card.title.length > 0 && typeof card.collapsed === 'boolean' && Array.isArray(card.lines) && card.lines.length > 0 && card.lines.every((line) => typeof line === 'string'));
		}
	}
	const initialKeys = uniqueEventKeys(input.events || []);
	pushIf(
		failures,
		'appliedEventKeys do not match canonical keys',
		Array.isArray(view.appliedEventKeys) && isDeepStrictEqual(view.appliedEventKeys, initialKeys),
	);
	const incrementalEvents = Array.isArray(scenario.incrementalEvents) ? scenario.incrementalEvents : [];
	const incrementalViews = Array.isArray(c.incrementalViews) ? c.incrementalViews : [];
	pushIf(failures, 'incrementalViews length mismatch', incrementalViews.length === incrementalEvents.length);
	let previousView = view;
	let expectedKeys = [...initialKeys];
	const preservedFields = ['conversation', 'sessions', 'backpacks', 'changes', 'evidence', 'engram', 'usage', 'cerebelo', 'pellizco'];
	for (let index = 0; index < incrementalEvents.length; index += 1) {
		const event = incrementalEvents[index];
		const key = observerEventKey(event);
		const alreadyApplied = expectedKeys.includes(key);
		if (!alreadyApplied) expectedKeys.push(key);
		const currentView = incrementalViews[index];
		if (!currentView || typeof currentView !== 'object') {
			failures.push(`incremental[${index}] view missing`);
			continue;
		}
		pushIf(
			failures,
			`incremental[${index}] canonical keys mismatch`,
			Array.isArray(currentView.appliedEventKeys) && isDeepStrictEqual(currentView.appliedEventKeys, expectedKeys),
		);
		if (alreadyApplied) {
			pushIf(failures, `incremental[${index}] duplicate event not idempotent`, isDeepStrictEqual(currentView, previousView));
		} else {
			const previousClone = JSON.parse(JSON.stringify(previousView));
			if (event.type === 'tool_event') {
				const data = event.data || {};
				const targetId = data.executorId || (expectedAgents[0] && expectedAgents[0].executorId);
				const expectedAgentsAfter = Array.isArray(previousClone.agents) ? previousClone.agents : [];
				const target = expectedAgentsAfter.find((agent) => agent.executorId === targetId) || expectedAgentsAfter[0];
				if (target) {
					target.tools = (Array.isArray(target.tools) ? target.tools : []).concat([{
						toolName: String(data.toolName),
						path: data.path === undefined ? null : data.path,
						isError: Boolean(data.isError),
						at: event.at,
					}]);
				}
				pushIf(failures, `incremental[${index}] tool_event agent state mismatch`, isDeepStrictEqual(currentView.agents, expectedAgentsAfter));
				for (const field of preservedFields.filter((name) => name !== 'agents')) {
					pushIf(failures, `incremental[${index}] tool_event mutated ${field}`, isDeepStrictEqual(currentView[field], previousView[field]));
				}
			} else if (event.type === 'executor_response') {
				const data = event.data || {};
				const expectedConversation = (Array.isArray(previousClone.conversation) ? previousClone.conversation : []).concat([{
					role: 'assistant',
					text: String(data.summary || ''),
					at: event.at,
				}]);
				pushIf(failures, `incremental[${index}] executor_response conversation mismatch`, isDeepStrictEqual(currentView.conversation, expectedConversation));
				for (const field of ['agents', 'sessions', 'backpacks', 'changes', 'evidence', 'engram', 'usage', 'cerebelo', 'pellizco']) {
					pushIf(failures, `incremental[${index}] executor_response mutated ${field}`, isDeepStrictEqual(currentView[field], previousView[field]));
				}
			} else if (event.type === 'controller_decision') {
				const data = event.data || {};
				const expectedDecision = {
					id: typeof data.decisionId === 'string' ? data.decisionId : typeof data.id === 'string' ? data.id : 'unknown',
					route: typeof data.route === 'string' ? { known: true, value: data.route } : unknownKnown(),
					reason: typeof data.reason === 'string' ? { known: true, value: data.reason } : unknownKnown(),
					constraints: Array.isArray(data.constraints) ? data.constraints.map(String) : [],
				};
				const previousCerebelo = previousClone.cerebelo && Array.isArray(previousClone.cerebelo.decisions)
					? previousClone.cerebelo
					: { decisions: [] };
				const expectedCerebelo = {
					...previousCerebelo,
					decisions: [...previousCerebelo.decisions, expectedDecision],
				};
				pushIf(failures, `incremental[${index}] controller_decision state mismatch`, isDeepStrictEqual(currentView.cerebelo, expectedCerebelo));
				for (const field of ['agents', 'conversation', 'sessions', 'backpacks', 'changes', 'evidence', 'engram', 'usage', 'pellizco']) {
					pushIf(failures, `incremental[${index}] controller_decision mutated ${field}`, isDeepStrictEqual(currentView[field], previousView[field]));
				}
			} else {
				for (const field of ['agents', 'conversation', 'sessions', 'backpacks', 'changes', 'evidence', 'engram', 'usage', 'cerebelo', 'pellizco']) {
					pushIf(failures, `incremental[${index}] ${event.type} mutated ${field}`, isDeepStrictEqual(currentView[field], previousView[field]));
				}
			}
		}
		previousView = currentView;
	}
	if (incrementalViews.length > 0) {
		pushIf(failures, 'updated view differs from final incremental state', isDeepStrictEqual(updated, incrementalViews[incrementalViews.length - 1]));
	} else {
		pushIf(failures, 'updated view differs from initial view', isDeepStrictEqual(updated, view));
	}
	// Renderer content/behavior checks.
	pushIf(failures, 'terminal empty', terminal.length > 0);
	pushIf(failures, 'html empty', html.length > 0);
	for (const section of sections) {
		pushIf(failures, `terminal missing section ${section}`, new RegExp(section, 'i').test(terminal));
		pushIf(failures, `html missing data-card ${section}`, new RegExp('data-card=["\\\']' + section + '["\\\']', 'i').test(html));
		pushIf(failures, `updatedHtml missing data-card ${section}`, new RegExp('data-card=["\\\']' + section + '["\\\']', 'i').test(updatedHtml));
	}
	pushIf(failures, 'html missing dark theme marker', html.includes(OBSERVER_HTML_THEME_ATTRIBUTE));
	pushIf(failures, 'updatedHtml missing dark theme marker', updatedHtml.includes(OBSERVER_HTML_THEME_ATTRIBUTE));
	pushIf(failures, 'html missing details/summary', /<details[\s>]/i.test(html) && /<summary[\s>]/i.test(html));
	pushIf(failures, 'updatedHtml missing details/summary', /<details[\s>]/i.test(updatedHtml) && /<summary[\s>]/i.test(updatedHtml));
	pushIf(failures, 'terminal missing API-equivalent label', /api.?equivalent/i.test(terminal));
	pushIf(failures, 'terminal missing additional spend label', /(additional|real spend)/i.test(terminal));
	pushIf(failures, 'terminal missing included credits label', /included credits/i.test(terminal));
	pushIf(failures, 'terminal missing quota label', /quota/i.test(terminal));
	for (const label of ['gross', 'new', 'input', 'output', 'cache', 'reserv']) {
		pushIf(failures, `terminal missing usage label ${label}`, new RegExp(label, 'i').test(terminal));
	}
	const terminalValues = [];
	const htmlValues = [];
	for (const agent of expectedAgents) {
		terminalValues.push(agent.executorId, agent.sessionId, ...(agent.publicResponses || []), ...(agent.tools || []).map((tool) => tool.toolName));
		htmlValues.push(agent.executorId, ...(agent.publicResponses || []), ...(agent.tools || []).map((tool) => tool.toolName));
	}
	for (const session of expectedSessions) {
		terminalValues.push(session.sessionId);
		htmlValues.push(session.sessionId);
	}
	for (const change of expChanges) terminalValues.push(change.path);
	for (const entry of expEvidence) {
		terminalValues.push(entry.kind, entry.status);
		if (entry.ref && entry.ref.known === true) terminalValues.push(entry.ref.value);
	}
	for (const cap of expCaps) terminalValues.push(cap.id, cap.state);
	for (const key of ['tools', 'skills', 'mcp']) {
		const value = expBackpacks[key];
		if (value && value.known === true && Array.isArray(value.value)) terminalValues.push(...value.value);
	}
	for (const decision of expDecisions) {
		terminalValues.push(decision.id);
		if (decision.route && decision.route.known === true) terminalValues.push(decision.route.value);
		if (decision.reason && decision.reason.known === true) terminalValues.push(decision.reason.value);
		terminalValues.push(...(decision.constraints || []));
	}
	if (expPellizco.verdict && expPellizco.verdict.known === true) terminalValues.push(expPellizco.verdict.value);
	terminalValues.push(...(expPellizco.reasons || []), ...(expPellizco.evidenceRefs || []), ...(expPellizco.defects || []).map((defect) => defect.id));
	const expUsage = expectedUsage(input);
	for (const key of ['gross', 'newTokens', 'input', 'output', 'cacheRead', 'cacheWrite', 'conservativeReservations']) {
		if (expUsage[key] && expUsage[key].known === true) {
			terminalValues.push(String(expUsage[key].value));
		}
	}
	for (const key of ['accumulatedApiEquivalentUsd', 'additionalSpendUsd', 'includedCreditsUsd', 'quotaRemainingPct']) {
		if (input.costs[key] && input.costs[key].known === true) terminalValues.push(String(input.costs[key].value));
	}
	textIncludesAll(failures, 'terminal', terminal, terminalValues);
	textIncludesAll(failures, 'html', html, htmlValues.map((value) => escapeObserverHtml(value)));
	const safeHtml = validateSafeObserverHtml(html, 'html');
	for (const failure of safeHtml.failures) failures.push(failure);
	const safeUpdatedHtml = validateSafeObserverHtml(updatedHtml, 'updatedHtml');
	for (const failure of safeUpdatedHtml.failures) failures.push(failure);
	const initialCtx = {
		input,
		sessions: expectedSessions,
		backpacks: expBackpacks,
		changes: expChanges,
		evidence: expEvidence,
		engram: expEngram,
		usage: expUsage,
		cerebelo: expCerebelo,
		pellizco: expPellizco,
		agents: expectedAgents,
	};
	const updatedCtx = {
		input,
		sessions: Array.isArray(updated.sessions) ? updated.sessions : expectedSessions,
		backpacks: updated.backpacks || expBackpacks,
		changes: Array.isArray(updated.changes) ? updated.changes : expChanges,
		evidence: Array.isArray(updated.evidence) ? updated.evidence : expEvidence,
		engram: updated.engram || expEngram,
		usage: expUsage,
		cerebelo: updated.cerebelo || expCerebelo,
		pellizco: updated.pellizco || expPellizco,
		agents: Array.isArray(updated.agents) ? updated.agents : expectedAgents,
	};
	const terminalLines = terminal
		.split(/\r?\n/)
		.map((line) => line.replace(/[ \t]+/g, ' ').trim())
		.filter(Boolean);
	const htmlLines = htmlObserverTextLines(html);
	const updatedTerminalLines = updatedTerminal
		.split(/\r?\n/)
		.map((line) => line.replace(/[ \t]+/g, ' ').trim())
		.filter(Boolean);
	const updatedHtmlLines = htmlObserverTextLines(updatedHtml);
	failures.push(...validateRenderFieldAssociations('terminal', sideCards, html, initialCtx, sections));
	failures.push(...validateRenderAgentAssociations('terminal', terminalLines, initialCtx, 'terminal'));
	failures.push(...validateRenderAgentAssociations('html', htmlLines, initialCtx, 'html'));
	failures.push(...validateRenderScalarGroups('terminal', terminalLines, initialCtx));
	failures.push(...validateRenderScalarGroups('html', htmlLines, initialCtx));
	const updatedSideCards = Array.isArray(updated.sideCards) ? updated.sideCards : [];
	for (const section of sections) {
		const card = updatedSideCards.find((entry) => entry && entry.id === section);
		if (card && Array.isArray(card.lines)) {
			for (const line of card.lines) {
				pushIf(failures, `updatedTerminal missing sideCard ${section} line verbatim`, updatedTerminal.includes(String(line)));
			}
		}
	}
	failures.push(...validateRenderFieldAssociations('updated', updatedSideCards, updatedHtml, updatedCtx, sections));
	failures.push(...validateRenderAgentAssociations('updatedTerminal', updatedTerminalLines, updatedCtx, 'terminal'));
	failures.push(...validateRenderAgentAssociations('updatedHtml', updatedHtmlLines, updatedCtx, 'html'));
	failures.push(...validateRenderScalarGroups('updatedTerminal', updatedTerminalLines, updatedCtx));
	failures.push(...validateRenderScalarGroups('updatedHtml', updatedHtmlLines, updatedCtx));
	const inputDynamicStrings = [];
	collectDynamicStrings(input, inputDynamicStrings);
	for (const raw of [...new Set(inputDynamicStrings)]) {
		const escaped = escapeObserverHtml(raw);
		if (!html.includes(escaped)) failures.push('html missing escaped dynamic text payload');
		if (html.includes(raw)) failures.push('html contains unescaped raw dynamic payload');
	}
	const incrementalDynamicStrings = [];
	collectDynamicStrings(
		incrementalEvents.filter((event) => event && ['tool_event', 'executor_response', 'controller_decision'].includes(event.type)),
		incrementalDynamicStrings,
	);
	for (const raw of [...new Set(incrementalDynamicStrings)]) {
		const escaped = escapeObserverHtml(raw);
		if (!updatedHtml.includes(escaped)) failures.push('updatedHtml missing escaped dynamic text payload');
		if (updatedHtml.includes(raw)) failures.push('updatedHtml contains unescaped raw dynamic payload');
	}
	// Semantic content validation inside each section (card lines + HTML card element).
	const sectionExpectations = buildSectionExpectations({
		input,
		sessions: expectedSessions,
		backpacks: expBackpacks,
		changes: expChanges,
		evidence: expEvidence,
		engram: expEngram,
		usage: expUsage,
		cerebelo: expCerebelo,
		pellizco: expPellizco,
	});
	for (const section of sections) {
		const card = sideCards.find((entry) => entry && entry.id === section);
		if (!card || !Array.isArray(card.lines)) continue;
		for (const line of card.lines) {
			pushIf(failures, `terminal missing sideCard ${section} line verbatim`, terminal.includes(String(line)));
		}
		const cardText = card.lines.join('\n');
		const htmlCard = extractHtmlCard(html, section);
		if (htmlCard === null) {
			failures.push(`html missing details card element ${section}`);
			continue;
		}
		const expected = sectionExpectations.get(section) || { tokens: [], unknownCount: 0 };
		for (const token of expected.tokens) {
			pushIf(failures, `sideCard ${section} missing expected value ${JSON.stringify(token)}`, tokenPresent(cardText, token, false));
			pushIf(failures, `html card ${section} missing escaped value ${JSON.stringify(token)}`, tokenPresent(htmlCard, token, true));
		}
		if (expected.unknownCount > 0) {
			pushIf(failures, `sideCard ${section} under-reports unknown fields`, countUnknown(cardText) >= expected.unknownCount);
			pushIf(failures, `html card ${section} under-reports unknown fields`, countUnknown(htmlCard) >= expected.unknownCount);
		}
	}
	const lastIncrementalEvent = incrementalEvents.length > 0 ? incrementalEvents[incrementalEvents.length - 1] : null;
	const toolIncremental = incrementalEvents.find((event) => event && event.type === 'tool_event');
	const responseIncremental = incrementalEvents.find((event) => event && event.type === 'executor_response');
	const decisionIncremental = incrementalEvents.find((event) => event && event.type === 'controller_decision');
	if (toolIncremental) {
		const data = toolIncremental.data || {};
		pushIf(failures, 'updatedTerminal missing incremental tool', updatedTerminal.includes(String(data.toolName || '')) && updatedTerminal.includes(String(data.path || '')));
		pushIf(failures, 'updatedHtml missing incremental tool', updatedHtml.includes(escapeObserverHtml(data.toolName || '')) && updatedHtml.includes(escapeObserverHtml(data.path || '')));
	}
	if (responseIncremental) {
		const summary = String((responseIncremental.data && responseIncremental.data.summary) || '');
		pushIf(failures, 'updatedTerminal missing incremental response', updatedTerminal.includes(summary));
		pushIf(failures, 'updatedHtml missing incremental response', updatedHtml.includes(escapeObserverHtml(summary)));
	}
	if (decisionIncremental) {
		const data = decisionIncremental.data || {};
		const id = typeof data.decisionId === 'string' ? data.decisionId : typeof data.id === 'string' ? data.id : 'unknown';
		const reason = typeof data.reason === 'string' ? data.reason : '';
		pushIf(failures, 'updatedTerminal missing incremental decision', updatedTerminal.includes(id) && (reason === '' || updatedTerminal.includes(reason)));
		pushIf(failures, 'updatedHtml missing incremental decision', updatedHtml.includes(escapeObserverHtml(id)) && (reason === '' || updatedHtml.includes(escapeObserverHtml(reason))));
	}
	void lastIncrementalEvent;
	if (expEngram.state && !stateTextMatches(terminal, expEngram.state)) {
		failures.push('terminal missing engram state ' + expEngram.state);
	}
	return { passed: failures.length === 0, failures: [...new Set(failures)] };
}

function evaluateObserverDriver(result, expected) {
	const reasons = [];
	const checks = {};
	const commands = Array.isArray(result && result.commands) ? result.commands : [];
	const command = commands.find((entry) => entry && entry.id === 'observer-protected-acceptance');
	checks.observerCommandCaptured = Boolean(command && typeof command.stdoutText === 'string');
	const driverLines = checks.observerCommandCaptured
		? String(command.stdoutText)
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line.startsWith('PODA_OBSERVER_DRIVER_RESULT:'))
		: [];
	const driverLine = driverLines.at(-1) || null;
	let driver = null;
	try {
		driver = driverLine ? JSON.parse(driverLine.slice('PODA_OBSERVER_DRIVER_RESULT:'.length)) : null;
	} catch (_) {
		driver = null;
	}
	checks.observerDriverStructured = Boolean(driver && driver.schemaVersion === 1 && Array.isArray(driver.scenarios));
	checks.observerTagMatches = Boolean(driver && driver.tag === expected.tag);
	if (!checks.observerCommandCaptured) reasons.push('observer acceptance command output was not captured');
	if (!checks.observerDriverStructured) reasons.push('observer driver structured result missing/malformed');
	if (!checks.observerTagMatches) reasons.push('observer driver tag mismatch');

	if (checks.observerDriverStructured && checks.observerTagMatches) {
		const sections = Array.isArray(expected.requiredSections) && expected.requiredSections.length > 0
			? expected.requiredSections
			: OBSERVER_REQUIRED_SECTIONS;
		const scenarios = Array.isArray(driver.scenarios) ? driver.scenarios : [];
		const expectedNames = ['full', 'unavailable', 'not_mounted', 'unknown'];
		checks.observerScenariosPresent = expectedNames.every((name) => scenarios.some((scenario) => scenario && scenario.name === name));
		if (!checks.observerScenariosPresent) reasons.push('observer acceptance scenarios missing');
		for (const name of expectedNames) {
			const scenario = scenarios.find((entry) => entry && entry.name === name);
			const verdict = validateObserverScenario(scenario, sections);
			checks['observerScenario_' + name] = verdict.passed;
			if (!verdict.passed) {
				reasons.push(`observer scenario ${name} failed: ${verdict.failures.slice(0, 12).join('; ')}`);
			}
		}
		// Worker token/protocol/observation fields are NOT decisive evidence:
		// candidate output is untrusted data; security comes from external
		// container/process controls and the protected checks above.
		checks.observerAcceptance = reasons.length === 0;
	}
	return { passed: reasons.length === 0, reasons: [...new Set(reasons)], checks };
}

function main() {
	const input = JSON.parse(fs.readFileSync(INPUT_PATH, 'utf8'));
	const criteria = input.criteria;
	const result = input.candidateResult;
	const manifest = input.workspaceManifest || {};
	const checks = {};
	const reasons = [];

	checks.candidateResultPresent = Boolean(result && result.schemaVersion === 1);
	if (!checks.candidateResultPresent) reasons.push('candidate phase result missing or malformed');

	const commands = Array.isArray(result && result.commands) ? result.commands : [];
	checks.commandCountMatches = commands.length === (criteria.commands || []).length;
	if (!checks.commandCountMatches) reasons.push('candidate command count differs from protected criteria');
	const expectedIds = (criteria.commands || []).map((c) => String(c.id));
	const observedIds = commands.map((c) => String(c.id));
	checks.commandIdsMatch = expectedIds.every((id, index) => observedIds[index] === id);
	if (!checks.commandIdsMatch) reasons.push('candidate command ids/order differ from protected criteria');
	checks.allCommandsPassed = commands.length > 0 && commands.every((c) => c.exitCode === 0 && c.timedOut === false);
	if (!checks.allCommandsPassed) reasons.push('one or more protected commands failed or timed out');

	const stagedCriteria = (criteria.commands || []).some((c) => c && typeof c.stage === 'string');
	if (stagedCriteria) {
		const sealedBuild = input.sealedBuild || {};
		const stages = Array.isArray(sealedBuild.stages) ? sealedBuild.stages : [];
		const validStages = stages.length >= 2 && stages.every((stage) =>
			stage &&
			typeof stage.name === 'string' &&
			stage.containerRemoved === true &&
			stage.terminationConfirmed === true &&
			Array.isArray(stage.failures) &&
			stage.failures.length === 0
		);
		const stageNames = new Set(stages.map((stage) => String(stage.name)));
		checks.stagedBuildLinked = Boolean(
			sealedBuild &&
			/^[0-9a-f]{64}$/i.test(String(sealedBuild.sourceManifestSha256 || '')) &&
			/^[0-9a-f]{64}$/i.test(String(sealedBuild.compiledManifestSha256 || '')) &&
			Number(sealedBuild.compiledFileCount) > 0 &&
			validStages &&
			stageNames.has('build') &&
			stageNames.has('acceptance')
		);
		if (!checks.stagedBuildLinked) reasons.push('staged clean build linkage is missing or incomplete');
		checks.sealedWorkspaceImmutable = Boolean(
			result &&
			result.stagedExecution &&
			Array.isArray(result.stagedExecution.stages) &&
			result.stagedExecution.stages.every((stage) => stage && stage.containerRemoved === true && stage.terminationConfirmed === true)
		);
		if (!checks.sealedWorkspaceImmutable) reasons.push('staged execution did not confirm immutable sealed artifacts');
	}

	const required = Array.isArray(criteria.requiredFiles) ? criteria.requiredFiles : [];
	checks.requiredFilesPresent = true;
	let containsTextCriteriaChecked = 0;
	let containsTextCriteriaFailed = 0;
	for (const file of required) {
		const entry = manifest[normalizePath(file.path)] || manifest[file.path];
		if (!entry) {
			checks.requiredFilesPresent = false;
			reasons.push('required file missing from candidate workspace: ' + file.path);
			continue;
		}
		if (file.sha256 && String(entry.sha256 || '').toLowerCase() !== String(file.sha256).toLowerCase()) {
			checks.requiredFilesPresent = false;
			reasons.push('required file hash mismatch: ' + file.path);
		}
		if (typeof file.minBytes === 'number' && Number(entry.sizeBytes || 0) < file.minBytes) {
			checks.requiredFilesPresent = false;
			reasons.push('required file is too small (empty/incomplete): ' + file.path);
		}
		if (typeof file.containsText === 'string' && file.containsText.length > 0) {
			containsTextCriteriaChecked += 1;
			if (!input.workspaceRoot) {
				containsTextCriteriaFailed += 1;
				checks.requiredFilesPresent = false;
				reasons.push('required file content cannot be verified without workspaceRoot: ' + file.path);
				continue;
			}
			try {
				const root = path.resolve(input.workspaceRoot);
				const abs = path.resolve(root, file.path);
				if (!abs.startsWith(root + path.sep) && abs !== root) throw new Error('path traversal');
				const text = fs.readFileSync(abs, 'utf8');
				if (!text.includes(file.containsText)) {
					containsTextCriteriaFailed += 1;
					checks.requiredFilesPresent = false;
					reasons.push('required file content does not contain the protected expected value: ' + file.path);
				}
			} catch (err) {
				containsTextCriteriaFailed += 1;
				checks.requiredFilesPresent = false;
				reasons.push('required file content unreadable: ' + file.path);
			}
		}
	}
	checks.requiredFileContainsText =
		containsTextCriteriaChecked > 0 && containsTextCriteriaFailed === 0;

	const changedFiles = Array.isArray(input.changedFiles) ? input.changedFiles : [];
	const unauthorized = changedFiles
		.map((value) => String(value).replace(/\s+\(deleted\)$/, ''))
		.filter((value) => !pathAllowed(value, criteria.authorizedPaths || []));
	checks.changedFilesAuthorized = unauthorized.length === 0;
	if (!checks.changedFilesAuthorized) {
		reasons.push('candidate changed unauthorized paths: ' + unauthorized.join(', '));
	}
	const forbidden = Array.isArray(criteria.forbiddenPaths) ? criteria.forbiddenPaths : [];
	const forbiddenTouched = changedFiles
		.map((value) => String(value).replace(/\s+\(deleted\)$/, ''))
		.filter((value) => forbidden.some((f) => normalizePath(value).startsWith(normalizePath(f).replace(/\/\*\*$/, ''))));
	checks.forbiddenPathsUntouched = forbiddenTouched.length === 0;
	if (!checks.forbiddenPathsUntouched) reasons.push('candidate touched forbidden paths: ' + forbiddenTouched.join(', '));

	const isolation = (result && result.isolation) || {};
	// Which isolation ran the candidate is said by the controller, never by the candidate phase's own result.
	const host = input.candidatePhaseRuntime && typeof input.candidatePhaseRuntime === 'object' ? input.candidatePhaseRuntime : { runtime: 'docker' };
	const sandbox = host.runtime === 'poda-sandbox';
	checks.isolationRuntime = sandbox ? 'poda-sandbox' : 'docker';
	const runtimeChecks = {};
	if (sandbox) {
		const runs = Array.isArray(host.runs) ? host.runs : [];
		// PODA's Windows sandbox: an AppContainer with no capability inside a Job Object, one run per command.
		runtimeChecks.runtimeReportedByCandidateMatches = isolation.runtime === 'poda-sandbox';
		// In each stage, one run that only probes, then one per command: no trusted code ran beside the candidate's.
		const stagedRuntime = (criteria.commands || []).some((c) => c && typeof c.stage === 'string');
		const sealedStages = input.sealedBuild && Array.isArray(input.sealedBuild.stages) ? input.sealedBuild.stages.length : 0;
		const expectedProbeRuns = stagedRuntime ? sealedStages : 1;
		runtimeChecks.sandboxRunPerCommand =
			expectedProbeRuns > 0 &&
			(host.probeRuns === undefined ? expectedProbeRuns === 1 : host.probeRuns === expectedProbeRuns) &&
			runs.length === (criteria.commands || []).length + expectedProbeRuns;
		runtimeChecks.sandboxAppContainer = runs.length > 0 && runs.every((run) => run && run.appContainer === true);
		runtimeChecks.readonlyRoot = isolation.rootWritable === false;
		runtimeChecks.networkDisabled = isolation.networkReachable === false && isolation.loopbackReachable === false;
		runtimeChecks.dockerSocketInaccessible = isolation.dockerSocketAccessible === false;
		checks.descendantsTerminated = runs.length > 0 && runs.every((run) => run && run.processesAfterTheJobEnded === 0 && run.grantsTakenBack === true && run.profileDeleted === true);
	} else {
		runtimeChecks.nonRootUser = isolation.uid === 1000;
		runtimeChecks.readonlyRoot = isolation.rootWritable === false;
		runtimeChecks.networkDisabled = isolation.networkReachable === false;
		runtimeChecks.dockerSocketInaccessible = isolation.dockerSocketAccessible === false;
		runtimeChecks.noNewPrivileges = isolation.noNewPrivs === '1';
		runtimeChecks.seccompEnabled = isolation.seccomp === '2';
		runtimeChecks.capabilitiesDropped = /^0+$/.test(String(isolation.capEff || ''));
		checks.descendantsTerminated = isolation.allOtherProcessesTerminated === true;
	}
	Object.assign(checks, runtimeChecks);
	checks.oracleAbsentFromCandidatePhase =
		isolation.oracleReadable === false &&
		isolation.protectedReadable === false &&
		isolation.verifierCriteriaReadable === false;
	checks.otherArmMemoryAbsent = isolation.otherArmMemoryReadable === false;
	checks.generalMemoryAbsent = isolation.generalMemoryReadable === false;
	checks.realEngramAbsent = isolation.realEngramStoreReadable === false;
	checks.candidatePhaseResultSealed = Boolean(result && result.sealedByRunner === true);
	for (const [name, ok] of Object.entries({
		...runtimeChecks,
		oracleAbsentFromCandidatePhase: checks.oracleAbsentFromCandidatePhase,
		otherArmMemoryAbsent: checks.otherArmMemoryAbsent,
		generalMemoryAbsent: checks.generalMemoryAbsent,
		realEngramAbsent: checks.realEngramAbsent,
		descendantsTerminated: checks.descendantsTerminated,
		candidatePhaseResultSealed: checks.candidatePhaseResultSealed,
	})) {
		if (!ok) reasons.push('candidate phase isolation check failed: ' + name);
	}

	checks.expectedRunnerArtifact = !criteria.candidateExecutorSha256 ||
		String(result && result.runnerSha256 || '').toLowerCase() === String(criteria.candidateExecutorSha256).toLowerCase();
	if (!checks.expectedRunnerArtifact) reasons.push('candidate executor artifact hash mismatch');

	if (criteria.observerAcceptance) {
		const observer = evaluateObserverDriver(result, criteria.observerAcceptance);
		checks.observerAcceptance = observer.passed;
		Object.assign(checks, observer.checks);
		reasons.push(...observer.reasons);
	}

	checks.evaluatorExecutedCandidateCode = false;
	checks.candidateStdoutUsedForVerdict = false;
	checks.verdictSource = 'protected_criteria_and_hash_manifest';

	const verdict = {
		schemaVersion: 1,
		passed: reasons.length === 0,
		reasons,
		checks,
		evaluatorArtifactSha256: sha256(fs.readFileSync(__filename)),
		evaluatedAt: new Date().toISOString(),
		executedCandidateCode: false,
		candidateStdoutUsedForVerdict: false,
	};
	fs.writeFileSync(OUTPUT_PATH, JSON.stringify(verdict, null, 2));
	console.log('PODA_PROTECTED_EVALUATION_DONE');
	process.exitCode = verdict.passed ? 0 : 1;
}

if (require.main === module) {
	try {
		main();
	} catch (err) {
		const verdict = {
			schemaVersion: 1,
			passed: false,
			reasons: ['protected evaluator error: ' + String(err && err.message ? err.message : err)],
			checks: {},
			executedCandidateCode: false,
			candidateStdoutUsedForVerdict: false,
		};
		try {
			fs.writeFileSync(OUTPUT_PATH, JSON.stringify(verdict, null, 2));
		} catch (_) { /* ignore */ }
		process.exitCode = 1;
	}
}

module.exports = { evaluateObserverDriver, OBSERVER_REQUIRED_SECTIONS };
