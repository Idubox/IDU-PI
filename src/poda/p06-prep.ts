import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
	P06ActivityAccounting,
	P06CacheSummary,
	P06VerificationExecution,
	P06VerificationSummary,
} from "./p06-instrumentation.js";
import type { PodaVerifierAdapter, VerificationStageResult } from "./types.js";

export type P06TaskId = "p06-task-a" | "p06-task-b";
export const P06_TASK_IDS: readonly P06TaskId[] = ["p06-task-a", "p06-task-b"];
export const P06_VERIFIER_ID = "p06-independent-deterministic-verifier";
export type P06Arm = "traditional" | "poda";

export interface P06TaskDefinition {
	taskId: P06TaskId;
	title: string;
	domain: string;
	purpose: "architecture_and_coordination" | "full_economic_system";
	prompt: string;
	files: readonly string[];
	dataClass: "D0";
	verifierId: string;
}

const TASK_A_PROMPT = [
	"You are working in a small Node.js ESM invoicing project (p06-task-a).",
	"Fix the invoicing calculator so it implements all rules below. Keep the CLI entry point and JSON output schema unchanged.",
	"Run `npm test` to check the visible tests.",
	"",
	"Rules:",
	"- Every monetary result is rounded to 2 decimal places (cents), including line totals.",
	"- Subtotal = sum of round(unitPrice * quantity) over items, rounded to cents.",
	"- Discount tiers apply to the subtotal: 20% when subtotal >= 250.00, 10% when subtotal >= 100.00, otherwise 0%.",
	"- discount = round(subtotal * rate); taxable = round(subtotal - discount).",
	"- Tax = round(taxable * 0.19).",
	"- Shipping is 0 when taxable >= 200.00, otherwise 7.50.",
	"- Total = round(taxable + tax + shipping).",
	"- `node bin/report.js <order.json>` must print one JSON object with keys: subtotal, discountRate, discount, taxable, tax, shipping, total.",
	"- Keep existing tests passing; do not change test expectations.",
].join("\n");

const TASK_B_PROMPT = [
	"You are working in a small Node.js ESM inventory ledger project (p06-task-b).",
	"Fix validation, aggregation and reporting according to the rules below. Keep the CLI entry point and JSON output schema unchanged.",
	"Run `npm test` to check the visible tests.",
	"",
	"Rules:",
	"- normalizeSku trims and uppercases a string; a SKU is valid only when the normalized value is non-empty.",
	"- Validate events in input order. Each invalid event produces exactly one error {index, code} with a 0-based index, using the first failing check in this order: invalid_sku, invalid_qty, invalid_unit_cost, invalid_reorder_point.",
	"- qty must be a non-zero integer; unitCost must be a finite number >= 0; reorderPoint must be an integer >= 0; event must be a non-array object.",
	"- Invalid events are skipped; errors keep input order.",
	"- Valid events aggregate by normalized SKU. Items are sorted by sku ascending.",
	"- For each SKU: name = first non-empty trimmed name seen for that SKU (valid events in input order), falling back to the normalized SKU; unitCost and reorderPoint come from the last valid event for that SKU.",
	"- stock = max(0, sum of qty over valid events for the SKU); lowStock = stock <= reorderPoint; value = round2(stock * unitCost).",
	"- totals: skuCount = items.length, totalStock = sum stock, totalValue = round2(sum item.value), lowStockCount = count of lowStock true.",
	"- `node bin/report.js <events.json>` prints one JSON object {items, errors, totals}.",
	"- Keep existing tests passing; do not change test expectations.",
].join("\n");

const TASK_A_STARTER: Record<string, string> = {
	"package.json": `${JSON.stringify(
		{
			name: "p06-task-a-invoice",
			version: "1.0.0",
			private: true,
			type: "module",
			scripts: { test: "node --test test/visible.test.mjs" },
		},
		null,
		2,
	)}\n`,
	"src/money.js": [
		"export function roundCents(value) {",
		"  return Math.round(value * 10) / 10;",
		"}",
		"",
		"export function sumLineTotals(items) {",
		"  let total = 0;",
		"  for (const item of items) {",
		"    total += item.unitPrice * item.quantity;",
		"  }",
		"  return roundCents(total);",
		"}",
		"",
	].join("\n"),
	"src/discount.js": [
		"import { roundCents } from \"./money.js\";",
		"",
		"export function discountFor(subtotal) {",
		"  if (subtotal > 250) return 0.2;",
		"  if (subtotal > 100) return 0.1;",
		"  return 0;",
		"}",
		"",
		"export function applyDiscount(subtotal) {",
		"  const rate = discountFor(subtotal);",
		"  const discount = roundCents(subtotal * rate);",
		"  return { rate, discount, discounted: roundCents(subtotal - discount) };",
		"}",
		"",
	].join("\n"),
	"src/invoice.js": [
		"import { roundCents, sumLineTotals } from \"./money.js\";",
		"import { applyDiscount } from \"./discount.js\";",
		"",
		"export function calculateInvoice(order) {",
		"  const items = Array.isArray(order?.items) ? order.items : [];",
		"  const subtotal = sumLineTotals(items);",
		"  const { rate, discount, discounted } = applyDiscount(subtotal);",
		"  const tax = roundCents(subtotal * 0.19);",
		"  const shipping = subtotal >= 200 ? 0 : 7.5;",
		"  const total = roundCents(subtotal + tax + shipping);",
		"  return { subtotal, discountRate: rate, discount, taxable: discounted, tax, shipping, total };",
		"}",
		"",
	].join("\n"),
	"bin/report.js": [
		"#!/usr/bin/env node",
		"import { readFileSync } from \"node:fs\";",
		"import { calculateInvoice } from \"../src/invoice.js\";",
		"",
		"const inputPath = process.argv[2];",
		"if (!inputPath) {",
		"  console.error(\"usage: node bin/report.js <order.json>\");",
		"  process.exit(2);",
		"}",
		"try {",
		"  const order = JSON.parse(readFileSync(inputPath, \"utf8\"));",
		"  const invoice = calculateInvoice(order);",
		"  const report = {",
		"    subtotal: invoice.subtotal,",
		"    discountRate: invoice.discountRate,",
		"    discount: invoice.discount,",
		"    taxable: invoice.taxable,",
		"    tax: invoice.tax,",
		"    shipping: invoice.shipping,",
		"    total: invoice.total,",
		"  };",
		"  process.stdout.write(JSON.stringify(report) + \"\\n\");",
		"} catch (err) {",
		"  console.error(\"failed: \" + err.message);",
		"  process.exit(1);",
		"}",
		"",
	].join("\n"),
	"test/visible.test.mjs": [
		"import test from \"node:test\";",
		"import assert from \"node:assert/strict\";",
		"import { calculateInvoice } from \"../src/invoice.js\";",
		"",
		"test(\"order at 100.00 subtotal applies 10% discount then tax and shipping\", () => {",
		"  const invoice = calculateInvoice({ items: [{ unitPrice: 25, quantity: 4 }] });",
		"  assert.deepEqual(invoice, {",
		"    subtotal: 100, discountRate: 0.1, discount: 10, taxable: 90, tax: 17.1, shipping: 7.5, total: 114.6,",
		"  });",
		"});",
		"",
		"test(\"order at 250.00 subtotal applies 20% discount and free shipping\", () => {",
		"  const invoice = calculateInvoice({ items: [{ unitPrice: 125, quantity: 2 }] });",
		"  assert.deepEqual(invoice, {",
		"    subtotal: 250, discountRate: 0.2, discount: 50, taxable: 200, tax: 38, shipping: 0, total: 238,",
		"  });",
		"});",
		"",
	].join("\n"),
};

const TASK_A_SOLUTION: Record<string, string> = {
	"src/money.js": [
		"export function roundCents(value) {",
		"  return Math.round((value + Number.EPSILON) * 100) / 100;",
		"}",
		"",
		"export function sumLineTotals(items) {",
		"  let total = 0;",
		"  for (const item of items) {",
		"    total += roundCents(item.unitPrice * item.quantity);",
		"  }",
		"  return roundCents(total);",
		"}",
		"",
	].join("\n"),
	"src/discount.js": [
		"import { roundCents } from \"./money.js\";",
		"",
		"export function discountFor(subtotal) {",
		"  if (subtotal >= 250) return 0.2;",
		"  if (subtotal >= 100) return 0.1;",
		"  return 0;",
		"}",
		"",
		"export function applyDiscount(subtotal) {",
		"  const rate = discountFor(subtotal);",
		"  const discount = roundCents(subtotal * rate);",
		"  return { rate, discount, discounted: roundCents(subtotal - discount) };",
		"}",
		"",
	].join("\n"),
	"src/invoice.js": [
		"import { roundCents, sumLineTotals } from \"./money.js\";",
		"import { applyDiscount } from \"./discount.js\";",
		"",
		"export function calculateInvoice(order) {",
		"  const items = Array.isArray(order?.items) ? order.items : [];",
		"  const subtotal = sumLineTotals(items);",
		"  const { rate, discount, discounted } = applyDiscount(subtotal);",
		"  const tax = roundCents(discounted * 0.19);",
		"  const shipping = discounted >= 200 ? 0 : 7.5;",
		"  const total = roundCents(discounted + tax + shipping);",
		"  return { subtotal, discountRate: rate, discount, taxable: discounted, tax, shipping, total };",
		"}",
		"",
	].join("\n"),
};

const TASK_B_STARTER: Record<string, string> = {
	"package.json": `${JSON.stringify(
		{
			name: "p06-task-b-inventory",
			version: "1.0.0",
			private: true,
			type: "module",
			scripts: { test: "node --test test/visible.test.mjs" },
		},
		null,
		2,
	)}\n`,
	"src/validate.js": [
		"export function normalizeSku(raw) {",
		"  return typeof raw === \"string\" ? raw.trim() : \"\";",
		"}",
		"",
		"export function validateEvent(event, index) {",
		"  if (!event || typeof event !== \"object\" || Array.isArray(event)) {",
		"    return { ok: false, error: { index, code: \"invalid_sku\" } };",
		"  }",
		"  if (!normalizeSku(event.sku)) return { ok: false, error: { index, code: \"invalid_sku\" } };",
		"  if (!Number.isInteger(event.qty)) return { ok: false, error: { index, code: \"invalid_qty\" } };",
		"  return { ok: true };",
		"}",
		"",
	].join("\n"),
	"src/ledger.js": [
		"export function roundCents(value) {",
		"  return Math.round(value * 100) / 100;",
		"}",
		"",
		"export function aggregateEvents(events) {",
		"  return events.map((event) => {",
		"    const stock = Math.max(0, event.qty);",
		"    return {",
		"      sku: event.sku,",
		"      name: event.name && event.name.trim() ? event.name.trim() : event.sku,",
		"      stock,",
		"      unitCost: event.unitCost,",
		"      reorderPoint: event.reorderPoint,",
		"      value: roundCents(stock * event.unitCost),",
		"      lowStock: stock < event.reorderPoint,",
		"    };",
		"  });",
		"}",
		"",
	].join("\n"),
	"src/report.js": [
		"import { normalizeSku, validateEvent } from \"./validate.js\";",
		"import { aggregateEvents, roundCents } from \"./ledger.js\";",
		"",
		"export function buildInventoryReport(events) {",
		"  const input = Array.isArray(events) ? events : [];",
		"  const errors = [];",
		"  const valid = [];",
		"  input.forEach((event, index) => {",
		"    const result = validateEvent(event, index);",
		"    if (!result.ok) {",
		"      errors.push(result.error);",
		"      return;",
		"    }",
		"    valid.push({ ...event, sku: normalizeSku(event.sku) });",
		"  });",
		"  const items = aggregateEvents(valid).sort((a, b) => b.sku.localeCompare(a.sku));",
		"  return {",
		"    items,",
		"    errors,",
		"    totals: {",
		"      skuCount: valid.length,",
		"      totalStock: items.reduce((sum, item) => sum + item.stock, 0),",
		"      totalValue: roundCents(items.reduce((sum, item) => sum + item.value, 0)),",
		"      lowStockCount: items.filter((item) => item.lowStock).length,",
		"    },",
		"  };",
		"}",
		"",
	].join("\n"),
	"bin/report.js": [
		"#!/usr/bin/env node",
		"import { readFileSync } from \"node:fs\";",
		"import { buildInventoryReport } from \"../src/report.js\";",
		"",
		"const inputPath = process.argv[2];",
		"if (!inputPath) {",
		"  console.error(\"usage: node bin/report.js <events.json>\");",
		"  process.exit(2);",
		"}",
		"try {",
		"  const events = JSON.parse(readFileSync(inputPath, \"utf8\"));",
		"  process.stdout.write(JSON.stringify(buildInventoryReport(events)) + \"\\n\");",
		"} catch (err) {",
		"  console.error(\"failed: \" + err.message);",
		"  process.exit(1);",
		"}",
		"",
	].join("\n"),
	"test/visible.test.mjs": [
		"import test from \"node:test\";",
		"import assert from \"node:assert/strict\";",
		"import { buildInventoryReport } from \"../src/report.js\";",
		"",
		"test(\"normalizes sku, merges events and reports low stock at boundary\", () => {",
		"  const report = buildInventoryReport([",
		"    { sku: \" a-1 \", name: \"Alpha\", qty: 10, unitCost: 1.2, reorderPoint: 4 },",
		"    { sku: \"A-1\", name: \"Alpha\", qty: -6, unitCost: 1.2, reorderPoint: 4 },",
		"    { sku: \"b-2\", name: \"\", qty: 5, unitCost: 0.5, reorderPoint: 5 },",
		"  ]);",
		"  assert.deepEqual(report, {",
		"    items: [",
		"      { sku: \"A-1\", name: \"Alpha\", stock: 4, unitCost: 1.2, reorderPoint: 4, value: 4.8, lowStock: true },",
		"      { sku: \"B-2\", name: \"B-2\", stock: 5, unitCost: 0.5, reorderPoint: 5, value: 2.5, lowStock: true },",
		"    ],",
		"    errors: [],",
		"    totals: { skuCount: 2, totalStock: 9, totalValue: 7.3, lowStockCount: 2 },",
		"  });",
		"});",
		"",
	].join("\n"),
};

const TASK_B_SOLUTION: Record<string, string> = {
	"src/validate.js": [
		"export function normalizeSku(raw) {",
		"  return typeof raw === \"string\" ? raw.trim().toUpperCase() : \"\";",
		"}",
		"",
		"export function validateEvent(event, index) {",
		"  if (!event || typeof event !== \"object\" || Array.isArray(event)) {",
		"    return { ok: false, error: { index, code: \"invalid_sku\" } };",
		"  }",
		"  if (!normalizeSku(event.sku)) return { ok: false, error: { index, code: \"invalid_sku\" } };",
		"  if (!Number.isInteger(event.qty) || event.qty === 0) return { ok: false, error: { index, code: \"invalid_qty\" } };",
		"  if (typeof event.unitCost !== \"number\" || !Number.isFinite(event.unitCost) || event.unitCost < 0) {",
		"    return { ok: false, error: { index, code: \"invalid_unit_cost\" } };",
		"  }",
		"  if (!Number.isInteger(event.reorderPoint) || event.reorderPoint < 0) {",
		"    return { ok: false, error: { index, code: \"invalid_reorder_point\" } };",
		"  }",
		"  return { ok: true };",
		"}",
		"",
	].join("\n"),
	"src/ledger.js": [
		"export function roundCents(value) {",
		"  return Math.round((value + Number.EPSILON) * 100) / 100;",
		"}",
		"",
		"export function aggregateEvents(events) {",
		"  const state = new Map();",
		"  for (const event of events) {",
		"    const sku = event.sku;",
		"    const nameCandidate = typeof event.name === \"string\" ? event.name.trim() : \"\";",
		"    const entry = state.get(sku) ?? { sku, name: null, rawStock: 0, unitCost: event.unitCost, reorderPoint: event.reorderPoint };",
		"    if (!entry.name && nameCandidate) entry.name = nameCandidate;",
		"    entry.rawStock += event.qty;",
		"    entry.unitCost = event.unitCost;",
		"    entry.reorderPoint = event.reorderPoint;",
		"    state.set(sku, entry);",
		"  }",
		"  return [...state.values()].map((entry) => {",
		"    const stock = Math.max(0, entry.rawStock);",
		"    return {",
		"      sku: entry.sku,",
		"      name: entry.name || entry.sku,",
		"      stock,",
		"      unitCost: entry.unitCost,",
		"      reorderPoint: entry.reorderPoint,",
		"      value: roundCents(stock * entry.unitCost),",
		"      lowStock: stock <= entry.reorderPoint,",
		"    };",
		"  });",
		"}",
		"",
	].join("\n"),
	"src/report.js": [
		"import { normalizeSku, validateEvent } from \"./validate.js\";",
		"import { aggregateEvents, roundCents } from \"./ledger.js\";",
		"",
		"export function buildInventoryReport(events) {",
		"  const input = Array.isArray(events) ? events : [];",
		"  const errors = [];",
		"  const valid = [];",
		"  input.forEach((event, index) => {",
		"    const result = validateEvent(event, index);",
		"    if (!result.ok) {",
		"      errors.push(result.error);",
		"      return;",
		"    }",
		"    valid.push({ ...event, sku: normalizeSku(event.sku) });",
		"  });",
		"  const items = aggregateEvents(valid).sort((a, b) => a.sku.localeCompare(b.sku));",
		"  return {",
		"    items,",
		"    errors,",
		"    totals: {",
		"      skuCount: items.length,",
		"      totalStock: items.reduce((sum, item) => sum + item.stock, 0),",
		"      totalValue: roundCents(items.reduce((sum, item) => sum + item.value, 0)),",
		"      lowStockCount: items.filter((item) => item.lowStock).length,",
		"    },",
		"  };",
		"}",
		"",
	].join("\n"),
};

export const P06_TASKS: Readonly<Record<P06TaskId, P06TaskDefinition>> = Object.freeze({
	"p06-task-a": Object.freeze({
		taskId: "p06-task-a",
		title: "Pricing and invoice calculator repair",
		domain: "invoicing / multi-tier discounts / rounding / CLI JSON report",
		purpose: "architecture_and_coordination",
		prompt: TASK_A_PROMPT,
		files: Object.freeze(Object.keys(TASK_A_STARTER)),
		dataClass: "D0",
		verifierId: P06_VERIFIER_ID,
	}),
	"p06-task-b": Object.freeze({
		taskId: "p06-task-b",
		title: "Inventory ledger validation and reporting repair",
		domain: "inventory events / validation errors / SKU normalization / aggregation / CLI JSON report",
		purpose: "full_economic_system",
		prompt: TASK_B_PROMPT,
		files: Object.freeze(Object.keys(TASK_B_STARTER)),
		dataClass: "D0",
		verifierId: P06_VERIFIER_ID,
	}),
});

function filesFor(taskId: P06TaskId): { starter: Record<string, string>; solution: Record<string, string> } {
	return taskId === "p06-task-a"
		? { starter: TASK_A_STARTER, solution: TASK_A_SOLUTION }
		: { starter: TASK_B_STARTER, solution: TASK_B_SOLUTION };
}

export function createP06TaskFixture(taskId: P06TaskId, workspaceDir: string): P06TaskDefinition {
	const { starter } = filesFor(taskId);
	mkdirSync(workspaceDir, { recursive: true });
	for (const [rel, content] of Object.entries(starter)) {
		const full = join(workspaceDir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
	return P06_TASKS[taskId];
}

/**
 * Offline reference solution for scripted simulated transports only.
 * It is never placed in the task workspace and must not be used by a live worker.
 */
export function applyP06ReferenceSolution(taskId: P06TaskId, workspaceDir: string): void {
	const { solution } = filesFor(taskId);
	for (const [rel, content] of Object.entries(solution)) {
		const full = join(workspaceDir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
}

function roundExpectedNumber(v: number): number {
	return Math.round((v + Number.EPSILON) * 100) / 100;
}

function compareValues(actual: unknown, expected: unknown, path: string, mismatches: string[], tol = 1e-6): void {
	if (typeof expected === "number") {
		if (typeof actual !== "number" || !Number.isFinite(actual) || Math.abs(actual - expected) > tol) {
			mismatches.push(path);
		}
		return;
	}
	if (expected === null || typeof expected !== "object") {
		if (actual !== expected) mismatches.push(path);
		return;
	}
	if (Array.isArray(expected)) {
		if (!Array.isArray(actual) || actual.length !== expected.length) {
			mismatches.push(`${path}.length`);
			return;
		}
		for (let i = 0; i < expected.length; i++) compareValues(actual[i], expected[i], `${path}[${i}]`, mismatches, tol);
		return;
	}
	if (!actual || typeof actual !== "object" || Array.isArray(actual)) {
		mismatches.push(path);
		return;
	}
	const expectedObj = expected as Record<string, unknown>;
	const actualObj = actual as Record<string, unknown>;
	const keys = Object.keys(expectedObj).sort();
	const actualKeys = Object.keys(actualObj).sort();
	if (JSON.stringify(keys) !== JSON.stringify(actualKeys)) mismatches.push(`${path}.keys`);
	for (const key of keys) {
		if (!(key in actualObj)) continue;
		compareValues(actualObj[key], expectedObj[key], `${path}.${key}`, mismatches, tol);
	}
}

export interface P06HiddenVector {
	id: string;
	input: unknown;
	expected: unknown;
}

export function getP06HiddenVectors(taskId: P06TaskId): readonly P06HiddenVector[] {
	if (taskId === "p06-task-a") {
		const vectors: P06HiddenVector[] = [
			{
				id: "hidden-a-1",
				input: { items: [{ unitPrice: 25, quantity: 4 }] },
				expected: { subtotal: 100, discountRate: 0.1, discount: 10, taxable: 90, tax: 17.1, shipping: 7.5, total: 114.6 },
			},
			{
				id: "hidden-a-2",
				input: { items: [{ unitPrice: 33.33, quantity: 3 }] },
				expected: { subtotal: 99.99, discountRate: 0, discount: 0, taxable: 99.99, tax: 19, shipping: 7.5, total: 126.49 },
			},
			{
				id: "hidden-a-3",
				input: { items: [{ unitPrice: 83.33, quantity: 3 }] },
				expected: { subtotal: 249.99, discountRate: 0.1, discount: 25, taxable: 224.99, tax: 42.75, shipping: 0, total: 267.74 },
			},
			{
				id: "hidden-a-4",
				input: { items: [{ unitPrice: 125, quantity: 2 }] },
				expected: { subtotal: 250, discountRate: 0.2, discount: 50, taxable: 200, tax: 38, shipping: 0, total: 238 },
			},
			{
				id: "hidden-a-5",
				input: { items: [{ unitPrice: 19.99, quantity: 3 }, { unitPrice: 4.5, quantity: 5 }] },
				expected: { subtotal: 82.47, discountRate: 0, discount: 0, taxable: 82.47, tax: 15.67, shipping: 7.5, total: 105.64 },
			},
		];
		return vectors;
	}
	const vectorsB: P06HiddenVector[] = [
		{
			id: "hidden-b-1",
			input: [
				{ sku: "b-2", name: "Bolt", qty: 5, unitCost: 0.4, reorderPoint: 5 },
				{ sku: "A-1", name: "", qty: 10, unitCost: 1.255, reorderPoint: 3 },
				{ sku: " a-1 ", name: "Alpha", qty: -4, unitCost: 1.255, reorderPoint: 3 },
				{ sku: "C-3", name: "Cap", qty: 2, unitCost: 2, reorderPoint: 1 },
				{ sku: "", name: "bad", qty: 1, unitCost: 1, reorderPoint: 1 },
				{ sku: "D-4", name: "D", qty: 1.5, unitCost: 1, reorderPoint: 1 },
				{ sku: "E-5", name: "E", qty: 1, unitCost: -1, reorderPoint: 1 },
				{ sku: "F-6", name: "F", qty: 1, unitCost: 2, reorderPoint: -1 },
				{ sku: "C-3", name: "CapPlus", qty: 0, unitCost: 2, reorderPoint: 1 },
			],
			expected: {
				items: [
					{ sku: "A-1", name: "Alpha", stock: 6, unitCost: 1.255, reorderPoint: 3, value: 7.53, lowStock: false },
					{ sku: "B-2", name: "Bolt", stock: 5, unitCost: 0.4, reorderPoint: 5, value: 2, lowStock: true },
					{ sku: "C-3", name: "Cap", stock: 2, unitCost: 2, reorderPoint: 1, value: 4, lowStock: false },
				],
				errors: [
					{ index: 4, code: "invalid_sku" },
					{ index: 5, code: "invalid_qty" },
					{ index: 6, code: "invalid_unit_cost" },
					{ index: 7, code: "invalid_reorder_point" },
					{ index: 8, code: "invalid_qty" },
				],
				totals: { skuCount: 3, totalStock: 13, totalValue: 13.53, lowStockCount: 1 },
			},
		},
		{
			id: "hidden-b-2",
			input: [],
			expected: { items: [], errors: [], totals: { skuCount: 0, totalStock: 0, totalValue: 0, lowStockCount: 0 } },
		},
		{
			id: "hidden-b-3",
			input: [
				{ sku: "X", name: "  ", qty: 2, unitCost: 3, reorderPoint: 2 },
				{ sku: "X", name: "Xray", qty: -4, unitCost: 2.5, reorderPoint: 0 },
				null,
			],
			expected: {
				items: [{ sku: "X", name: "Xray", stock: 0, unitCost: 2.5, reorderPoint: 0, value: 0, lowStock: true }],
				errors: [{ index: 2, code: "invalid_sku" }],
				totals: { skuCount: 1, totalStock: 0, totalValue: 0, lowStockCount: 1 },
			},
		},
	];
	return vectorsB;
}

export function verifyP06TaskDetailed(taskId: P06TaskId, workspaceDir: string): {
	passed: boolean;
	defectsCount: number;
	visibleTestsPassed: boolean;
	hiddenVectorResults: Array<{ id: string; passed: boolean; mismatches: string[] }>;
	notes: string[];
	evidenceRefs: string[];
} {
	const visible = spawnSync(process.execPath, ["--test", "test/visible.test.mjs"], {
		cwd: workspaceDir,
		encoding: "utf8",
		timeout: 20_000,
		windowsHide: true,
	});
	const visibleTestsPassed = visible.status === 0;
	const hiddenVectorResults: Array<{ id: string; passed: boolean; mismatches: string[] }> = [];
	const scratch = mkdtempSync(join(tmpdir(), "p06-hidden-verify-"));
	try {
		for (const vector of getP06HiddenVectors(taskId)) {
			const inputPath = join(scratch, `${vector.id}.json`);
			writeFileSync(inputPath, JSON.stringify(vector.input), "utf8");
			const run = spawnSync(process.execPath, ["bin/report.js", inputPath], {
				cwd: workspaceDir,
				encoding: "utf8",
				timeout: 20_000,
				windowsHide: true,
			});
			const mismatches: string[] = [];
			if (run.status !== 0) {
				mismatches.push("cli.exit");
			} else {
				let actual: unknown;
				try {
					actual = JSON.parse(run.stdout);
				} catch {
					mismatches.push("cli.invalid_json");
				}
				if (actual !== undefined) compareValues(actual, vector.expected, "report", mismatches);
			}
			hiddenVectorResults.push({ id: vector.id, passed: mismatches.length === 0, mismatches });
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	const failedVectors = hiddenVectorResults.filter((r) => !r.passed).length;
	const passed = visibleTestsPassed && failedVectors === 0;
	const notes: string[] = [];
	if (!visibleTestsPassed) notes.push("Visible test command failed.");
	for (const r of hiddenVectorResults) {
		if (!r.passed) notes.push(`${r.id} mismatch at: ${r.mismatches.join(", ")}`);
	}
	if (passed) notes.push("Visible tests and hidden deterministic vectors passed.");
	return {
		passed,
		defectsCount: (visibleTestsPassed ? 0 : 1) + failedVectors,
		visibleTestsPassed,
		hiddenVectorResults,
		notes,
		evidenceRefs: [
			`fixture:${taskId}`,
			"visible:test/visible.test.mjs",
			...hiddenVectorResults.map((r) => `hidden:${r.id}`),
		],
	};
}

export interface P06VerifierOptions {
	workspacePath: string;
}

export function createP06IndependentVerifier(options: P06VerifierOptions): PodaVerifierAdapter {
	const workspacePath = options.workspacePath;
	return {
		verifierId: P06_VERIFIER_ID,
		usesModelInference: false,
		async verify(args: { taskId: string }): Promise<VerificationStageResult> {
			if (args.taskId !== "p06-task-a" && args.taskId !== "p06-task-b") {
				return {
					executed: false,
					verifierId: P06_VERIFIER_ID,
					verifiedPass: null,
					defectsCount: null,
					evidenceRefs: [],
					notes: [`No P06 oracle mapped to taskId "${args.taskId}".`],
				};
			}
			const res = verifyP06TaskDetailed(args.taskId, workspacePath);
			return {
				executed: true,
				verifierId: P06_VERIFIER_ID,
				verifiedPass: res.passed,
				defectsCount: res.defectsCount,
				evidenceRefs: res.evidenceRefs,
				notes: res.notes,
			};
		},
	};
}

// ---------------------------------------------------------------------------
// Frozen P06-A experimental policy, executor table, budgets and gates
// ---------------------------------------------------------------------------

export const P06A_POLICY_VERSION = "p06a-policy/v1" as const;

export const P06A_EXECUTORS = Object.freeze({
	codexAstra: Object.freeze({
		executorId: "codex-gpt-6.3-astra",
		harness: "codex",
		provider: "openai-codex",
		model: "gpt-6.3-astra",
		effort: "medium",
		serviceTier: "fast",
		isolation: "isolated_codex_home",
		billingKind: "subscription",
	}),
	piDeepSeek: Object.freeze({
		executorId: "pi-commandcode-deepseek-v4.1-flash",
		harness: "pi",
		provider: "commandcode",
		model: "deepseek/deepseek-v4.1-flash",
		effort: null,
		serviceTier: null,
		isolation: "stock_with_residuals",
		billingKind: "subscription",
	}),
});

export const P06A_POLICY = Object.freeze({
	policyVersion: P06A_POLICY_VERSION,
	block: "P06-A",
	tasks: Object.freeze({
		"p06-task-a": Object.freeze({
			purpose: "architecture_and_coordination",
			order: 1,
			arms: Object.freeze({
				traditional: Object.freeze({
					mode: "traditional_idu_pi",
					orchestrator: P06A_EXECUTORS.codexAstra,
					delegation: "optional_real_idu_pi",
					sessions: "persistent_native",
					engram: "coordinated_isolated_namespace",
					podaController: "absent",
				}),
				poda: Object.freeze({
					mode: "poda_external_controller",
					controller: "external_zero_inference",
					executor: P06A_EXECUTORS.codexAstra,
					executorPolicy: "static_frozen_table",
					engram: "coordinated_isolated_namespace",
				}),
			}),
		}),
		"p06-task-b": Object.freeze({
			purpose: "full_economic_system",
			order: 2,
			arms: Object.freeze({
				traditional: Object.freeze({
					mode: "traditional_idu_pi",
					orchestrator: P06A_EXECUTORS.codexAstra,
					delegation: "optional_real_idu_pi",
					sessions: "persistent_native",
					engram: "coordinated_isolated_namespace",
					podaController: "absent",
				}),
				poda: Object.freeze({
					mode: "poda_external_controller",
					controller: "external_zero_inference",
					executor: P06A_EXECUTORS.piDeepSeek,
					executorPolicy: "static_frozen_table",
					engram: "coordinated_isolated_namespace",
				}),
			}),
		}),
	}),
	taskOrder: Object.freeze(["p06-task-a", "p06-task-b"] as const),
	executorPolicy: Object.freeze({
		rule: "Static ordered task-to-executor table frozen before the first task; no predictor or live-quota re-selection; no fallback or substitution.",
		table: Object.freeze({
			"p06-task-a": Object.freeze({ traditional: "codex-gpt-6.3-astra", poda: "codex-gpt-6.3-astra" }),
			"p06-task-b": Object.freeze({ traditional: "codex-gpt-6.3-astra", poda: "pi-commandcode-deepseek-v4.1-flash" }),
		}),
		ifAssignedExecutorIneligible: "abstain_unrun_no_substitution",
	}),
	fairness: Object.freeze({
		traditionalDelegationOptional: true,
		traditionalCapabilities: Object.freeze(["idu_pi_mcp_real_capabilities", "persistent_native_sessions", "coordinated_engram"]),
		equalPermissionsAndOpportunities: true,
		podaSelectiveContextAndCapabilityReductionIsTreatment: true,
		countAllSessionsAndProcessesIncludingOrchestratorAndWorkers: true,
		taskAPurpose: "architecture_and_coordination_with_same_model",
		taskBPurpose: "full_economic_system_with_second_subscription_executor",
		resultsSeparatePerTask: true,
	}),
	corrections: Object.freeze({
		allowedWithinAuthorizedTaskRun: true,
		maxCorrectionRoundsWithinTaskRun: 2,
		maxVerifierAttemptsWithinTaskRun: 3,
		automaticMissionRetriesForbidden: true,
	}),
});

export const P06A_BUDGET = Object.freeze({
	additionalUsd: 0,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
	providerCapsPerBlock: Object.freeze({
		"openai-codex": Object.freeze({ max5hPp: 5, maxWeeklyPp: 2 }),
		commandcode: Object.freeze({ max5hPp: 5, maxWeeklyPp: 2 }),
	}),
	block: Object.freeze({
		maxTaskRuns: 4,
		maxGenerativeProcesses: 16,
		maxGrossTokens: 3_200_000,
		maxNewTokens: 640_000,
		maxWallClockMs: 1_200_000,
		maxNativeActivityEvents: 240,
	}),
	taskRun: Object.freeze({
		maxGenerativeProcesses: 4,
		maxGrossTokens: 800_000,
		maxNewTokens: 160_000,
		maxWallClockMs: 300_000,
		maxNativeActivityEvents: 60,
	}),
	traditional: Object.freeze({
		orchestratorMaxProcesses: 1,
		orchestratorMaxGrossTokens: 400_000,
		orchestratorMaxNewTokens: 80_000,
		orchestratorMaxWallClockMs: 180_000,
		orchestratorMaxNativeActivityEvents: 40,
		delegatedWorkersMaxProcesses: 3,
		delegatedWorkersMaxGrossTokens: 400_000,
		delegatedWorkersMaxNewTokens: 80_000,
		delegatedWorkersMaxWallClockMs: 120_000,
		delegatedWorkersMaxNativeActivityEvents: 20,
	}),
	poda: Object.freeze({
		controllerGenerativeProcesses: 0,
		controllerGrossTokens: 0,
		controllerNewTokens: 0,
		executorMaxProcesses: 4,
		executorMaxGrossTokens: 800_000,
		executorMaxNewTokens: 160_000,
		executorMaxWallClockMs: 300_000,
		executorMaxNativeActivityEvents: 60,
	}),
});

export const P06_PROVIDER_BINDINGS = Object.freeze({
	openaiCodex: Object.freeze({
		harness: "codex",
		provider: "openai-codex",
		endpoint: "https://chatgpt.com/backend-api/codex/responses",
		requestedModel: "gpt-6.3-astra",
		effort: "medium",
		serviceTier: "fast",
		accountLabelPrefix: "cx-",
		billingKind: "subscription",
	}),
	commandcode: Object.freeze({
		harness: "pi",
		provider: "commandcode",
		endpoint: "https://api.commandcode.ai/provider/v1",
		requestedModel: "deepseek/deepseek-v4.1-flash",
		effort: null,
		serviceTier: null,
		accountLabelPrefix: "cc-",
		billingKind: "subscription",
	}),
});

/**
 * Development orchestrator identity is intentionally distinct from experimental providers
 * even though the model family name is shared. Its provider/account/subscription usage is
 * never charged to experimental blocks.
 */
export const P06_DEVELOPMENT_PROVIDER_IDENTITY = Object.freeze({
	label: "DeepSeek V4.1 Flash 1017 · OpenCode Go · Max",
	provider: "opencode-go",
	requestedModel: "deepseek-v4.1-flash",
	variant: "max",
	scope: "development_only",
	subscriptionAccounting: "separate_from_experimental_providers",
	excludedFromExperimentalAccounting: true,
	forbiddenCredentialEnvKeyPattern: "OPENCODE credential env vars (API_KEY/AUTH_TOKEN/SECRET)",
});

export function sanitizeP06AccountLabel(kind: "cc" | "cx", rawIdentity: string): string {
	return `${kind}-${createHash("sha256").update(rawIdentity).digest("hex").slice(0, 12)}`;
}

export interface P06ProviderIdentityRecord {
	harness: string;
	provider: string;
	endpoint: string;
	requestedModel: string;
	accountLabel: string;
	subscriptionLabel: string;
	billingKind: string;
	credentialEnvIsolation: "isolated_verified" | "unverified";
}

export function buildP06ProviderIdentityRecord(params: {
	providerKey: P06ProviderKey;
	accountLabel: string;
	subscriptionLabel: string;
	credentialEnvIsolation?: "isolated_verified" | "unverified";
}): P06ProviderIdentityRecord {
	const binding = params.providerKey === "openaiCodex" ? P06_PROVIDER_BINDINGS.openaiCodex : P06_PROVIDER_BINDINGS.commandcode;
	return {
		harness: binding.harness,
		provider: binding.provider,
		endpoint: binding.endpoint,
		requestedModel: binding.requestedModel,
		accountLabel: params.accountLabel,
		subscriptionLabel: params.subscriptionLabel,
		billingKind: binding.billingKind,
		credentialEnvIsolation: params.credentialEnvIsolation ?? "unverified",
	};
}

export const P06B_RUN_ID = "p06-b-live-01" as const;
export const P06B_POLICY_VERSION = "p06b-policy/v1" as const;

export const P06B_BUDGET = Object.freeze({
	additionalUsd: 0,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
	providerCapsPerBlock: Object.freeze({
		"openai-codex": Object.freeze({ max5hPp: 5, maxWeeklyPp: 2 }),
		commandcode: Object.freeze({ max5hPp: 5, maxWeeklyPp: 2 }),
	}),
	// Independent block: two approved task-runs (Task B PODA then Task B traditional).
	block: Object.freeze({
		maxTaskRuns: 2,
		maxGenerativeProcesses: 8,
		maxGrossTokens: 1_600_000,
		maxNewTokens: 320_000,
		maxWallClockMs: 600_000,
		maxNativeActivityEvents: 120,
	}),
	taskRun: Object.freeze({
		maxGenerativeProcesses: 4,
		maxGrossTokens: 800_000,
		maxNewTokens: 160_000,
		maxWallClockMs: 300_000,
		maxNativeActivityEvents: 60,
	}),
	traditional: Object.freeze({
		orchestratorMaxProcesses: 1,
		orchestratorMaxGrossTokens: 400_000,
		orchestratorMaxNewTokens: 80_000,
		orchestratorMaxWallClockMs: 180_000,
		orchestratorMaxNativeActivityEvents: 40,
		delegatedWorkersMaxProcesses: 3,
		delegatedWorkersMaxGrossTokens: 400_000,
		delegatedWorkersMaxNewTokens: 80_000,
		delegatedWorkersMaxWallClockMs: 120_000,
		delegatedWorkersMaxNativeActivityEvents: 20,
	}),
	poda: Object.freeze({
		controllerGenerativeProcesses: 0,
		controllerGrossTokens: 0,
		controllerNewTokens: 0,
		executorMaxProcesses: 4,
		executorMaxGrossTokens: 800_000,
		executorMaxNewTokens: 160_000,
		executorMaxWallClockMs: 300_000,
		executorMaxNativeActivityEvents: 60,
	}),
});

export const P06A_COUNTERBALANCED_REPEAT_PLAN = Object.freeze({
	status: "prepared_not_executed",
	blockId: "p06-a-repeat-counterbalanced",
	taskId: "p06-task-a",
	requiresSeparateAuthorization: true,
	originalOrder: Object.freeze(["traditional", "poda"]),
	proposedCounterbalancedOrder: Object.freeze(["poda", "traditional"]),
	cacheStateRequirements: Object.freeze([
		"record initial cache state before first model call",
		"record cached input, new input, output and reasoning for every model call",
		"separate initialization, execution and continuity cache costs",
		"do not perform generative warmups without separate authorization",
	]),
	reusesExistingSessionSwitchEconomicsMechanisms: true,
	newAdaptivePolicyImplemented: false,
	executed: false,
});

export const P06B_POLICY = Object.freeze({
	policyVersion: P06B_POLICY_VERSION,
	block: "P06-B",
	runId: P06B_RUN_ID,
	taskId: "p06-task-b",
	armOrder: Object.freeze(["poda", "traditional"] as const),
	taskOrder: Object.freeze(["p06-task-b"] as const),
	executorPolicy: Object.freeze({
		rule: "Static frozen table for the independent Task B block; no predictor/live-quota re-selection; no provider/model fallback or substitution.",
		table: Object.freeze({
			"p06-task-b": Object.freeze({
				traditional: "codex-gpt-6.3-astra",
				poda: "pi-commandcode-deepseek-v4.1-flash",
			}),
		}),
		ifAssignedExecutorIneligible: "abstain_unrun_no_substitution",
	}),
	fairness: Object.freeze({
		traditionalDelegationOptional: true,
		traditionalDelegationFullyAvailable: true,
		traditionalCapabilities: Object.freeze(["idu_pi_mcp_real_capabilities", "persistent_native_sessions", "coordinated_engram"]),
		equalPermissionsAndOpportunities: true,
		podaSelectiveContextAndCapabilityReductionIsTreatment: true,
		countAllSessionsAndProcessesIncludingOrchestratorAndWorkers: true,
		taskBPurpose: "full_economic_system_with_second_subscription_executor",
		resultsSeparatePerBlock: true,
	}),
	corrections: P06A_POLICY.corrections,
	providerBindings: P06_PROVIDER_BINDINGS,
	developmentProviderIdentity: P06_DEVELOPMENT_PROVIDER_IDENTITY,
	authorization: Object.freeze({
		explicitOperatorAuthorizationRequired: true,
		newAuthorizationSeparateFromPreviousBlock: true,
		previousBlockAuthorizationNotReusable: "p06a-policy/v1 / P06-A-LIVE",
		controlFailureRequiresNewAuthorizationBeforeAnyGenerativeRun: true,
	}),
	forbidden: Object.freeze({
		fallbackBetweenProviders: true,
		silentFallbackBetweenProviders: true,
		providerOrAccountCrossBinding: true,
		developmentOpenCodeGoCredentialsInExperimentalWorkers: true,
		additionalGenerativeWarmupWithoutAuthorization: true,
		providerCacheEconomicEquivalenceAssumed: true,
	}),
	cachePolicy: Object.freeze({
		recordInitialStateAndPerCallEvolution: true,
		separateInitializationExecutionContinuity: true,
		providerCachesAssumedEquivalent: false,
		noGenerativeWarmupWithoutAuthorization: true,
		reuseExistingSessionSwitchEconomicsMechanisms: true,
		newAdaptivePolicyImplemented: false,
		counterbalancedTaskARepeatPreparedNotExecuted: true,
	}),
	instrumentationPolicy: Object.freeze({
		modelCallsSource: "native evidence (Codex rollout token_usage_record frames; Pi aggregate/turn events marked with certainty)",
		budgetedNativeEventUnit: "harness-native turn-completion events only (Codex turn.completed / Pi turn_end)",
		separateCounters: Object.freeze(["cliEvents", "turnCompletedEvents", "turnEndEvents", "modelCallsObserved", "toolCallsObserved"]),
		doNotMixUnitsInCumulativeBudgets: true,
		verificationVerdictDomain: Object.freeze(["PASS", "FAIL", "NOT_RUN", "UNKNOWN"]),
		countEveryVerificationExecution: true,
		postflightPresentation: "explicitly separate external runner artifacts from repository modifications",
	}),
	fixturesAndVerifier: Object.freeze({
		reuseFixture: P06_TASKS["p06-task-b"],
		verifierId: P06_VERIFIER_ID,
		verifierFunction: "verifyP06TaskDetailed",
	}),
});

export interface P06RoleUsage {
	generativeProcesses: number;
	grossTokens: number;
	newTokens: number;
	wallClockMs: number;
	/** Harness-native turn-completion events only (Codex turn.completed / Pi turn_end). Never CLI lines, model calls or tool calls. */
	nativeActivityEvents: number;
	activity?: P06ActivityAccounting;
	cache?: P06CacheSummary;
}

export interface P06TaskRunUsage {
	taskId: P06TaskId;
	arm: P06Arm;
	generativeProcesses: number;
	grossTokens: number;
	newTokens: number;
	wallClockMs: number;
	/** Harness-native turn-completion events only (Codex turn.completed / Pi turn_end). Never CLI lines, model calls or tool calls. */
	nativeActivityEvents: number;
	additionalUsd: number;
	orchestrator?: P06RoleUsage;
	workers?: P06RoleUsage;
	controller?: P06RoleUsage;
	executor?: P06RoleUsage;
	activity?: P06ActivityAccounting;
	cache?: P06CacheSummary;
	verification?: P06VerificationSummary;
}

export function evaluateP06TaskRunUsage(
	usage: P06TaskRunUsage,
	budget: typeof P06A_BUDGET = P06A_BUDGET,
): string[] {
	const violations: string[] = [];
	const t = budget.taskRun;
	if (usage.generativeProcesses > t.maxGenerativeProcesses) violations.push(`taskRun.generativeProcesses ${usage.generativeProcesses}>${t.maxGenerativeProcesses}`);
	if (usage.grossTokens > t.maxGrossTokens) violations.push(`taskRun.grossTokens ${usage.grossTokens}>${t.maxGrossTokens}`);
	if (usage.newTokens > t.maxNewTokens) violations.push(`taskRun.newTokens ${usage.newTokens}>${t.maxNewTokens}`);
	if (usage.wallClockMs > t.maxWallClockMs) violations.push(`taskRun.wallClockMs ${usage.wallClockMs}>${t.maxWallClockMs}`);
	if (usage.nativeActivityEvents > t.maxNativeActivityEvents) {
		violations.push(`taskRun.nativeActivityEvents ${usage.nativeActivityEvents}>${t.maxNativeActivityEvents}`);
	}
	if (usage.additionalUsd !== budget.additionalUsd) {
		violations.push(`taskRun.additionalUsd ${usage.additionalUsd} must be ${budget.additionalUsd}`);
	}
	if (usage.arm === "traditional") {
		const tr = budget.traditional;
		if (usage.orchestrator) {
			const o = usage.orchestrator;
			if (o.generativeProcesses > tr.orchestratorMaxProcesses) violations.push("traditional.orchestrator.processes");
			if (o.grossTokens > tr.orchestratorMaxGrossTokens) violations.push("traditional.orchestrator.grossTokens");
			if (o.newTokens > tr.orchestratorMaxNewTokens) violations.push("traditional.orchestrator.newTokens");
			if (o.wallClockMs > tr.orchestratorMaxWallClockMs) violations.push("traditional.orchestrator.wallClockMs");
			if (o.nativeActivityEvents > tr.orchestratorMaxNativeActivityEvents) violations.push("traditional.orchestrator.nativeActivityEvents");
		}
		if (usage.workers) {
			const w = usage.workers;
			if (w.generativeProcesses > tr.delegatedWorkersMaxProcesses) violations.push("traditional.workers.processes");
			if (w.grossTokens > tr.delegatedWorkersMaxGrossTokens) violations.push("traditional.workers.grossTokens");
			if (w.newTokens > tr.delegatedWorkersMaxNewTokens) violations.push("traditional.workers.newTokens");
			if (w.wallClockMs > tr.delegatedWorkersMaxWallClockMs) violations.push("traditional.workers.wallClockMs");
			if (w.nativeActivityEvents > tr.delegatedWorkersMaxNativeActivityEvents) violations.push("traditional.workers.nativeActivityEvents");
		}
	} else {
		const pd = budget.poda;
		if (usage.controller) {
			const c = usage.controller;
			if (c.generativeProcesses !== pd.controllerGenerativeProcesses) violations.push("poda.controller.generativeProcesses");
			if (c.grossTokens !== pd.controllerGrossTokens) violations.push("poda.controller.grossTokens");
			if (c.newTokens !== pd.controllerNewTokens) violations.push("poda.controller.newTokens");
		}
		if (usage.executor) {
			const e = usage.executor;
			if (e.generativeProcesses > pd.executorMaxProcesses) violations.push("poda.executor.processes");
			if (e.grossTokens > pd.executorMaxGrossTokens) violations.push("poda.executor.grossTokens");
			if (e.newTokens > pd.executorMaxNewTokens) violations.push("poda.executor.newTokens");
			if (e.wallClockMs > pd.executorMaxWallClockMs) violations.push("poda.executor.wallClockMs");
			if (e.nativeActivityEvents > pd.executorMaxNativeActivityEvents) violations.push("poda.executor.nativeActivityEvents");
		}
	}
	return violations;
}

export type P06ProviderKey = "openaiCodex" | "commandcode";

export interface P06QuotaState {
	fresh: boolean;
	openaiCodex: { remaining5hPct: number | null; remainingWeeklyPct: number | null };
	commandcode: { remaining5hPct: number | null; remainingWeeklyPct: number | null };
}

export interface P06BlockUsageState {
	taskRunsStarted: number;
	generativeProcesses: number;
	grossTokens: number;
	newTokens: number;
	wallClockMs: number;
	nativeActivityEvents: number;
	additionalUsd: number;
	providerUsagePp: Record<P06ProviderKey, { shortPp: number | null; weeklyPp: number | null }>;
}

export interface P06PairStartInput {
	taskId: P06TaskId;
	arm: P06Arm;
	blockUsage: P06BlockUsageState;
	quota: P06QuotaState;
	taskACompletedArms: Record<P06Arm, boolean>;
}

const PROVIDERS_BY_TASK: Readonly<Record<P06TaskId, readonly P06ProviderKey[]>> = {
	"p06-task-a": ["openaiCodex"],
	"p06-task-b": ["openaiCodex", "commandcode"],
};

export function evaluateP06PairStart(
	input: P06PairStartInput,
	budget: typeof P06A_BUDGET = P06A_BUDGET,
): { allowed: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const b = budget.block;
	const u = input.blockUsage;
	if (input.taskId === "p06-task-b" && !(input.taskACompletedArms.traditional && input.taskACompletedArms.poda)) {
		reasons.push("Task B blocked until Task A is completed in both arms");
	}
	if (u.taskRunsStarted >= b.maxTaskRuns) reasons.push(`block.maxTaskRuns reached (${u.taskRunsStarted}/${b.maxTaskRuns})`);
	if (u.generativeProcesses >= b.maxGenerativeProcesses) reasons.push("block.maxGenerativeProcesses reached");
	if (u.grossTokens >= b.maxGrossTokens) reasons.push("block.maxGrossTokens reached");
	if (u.newTokens >= b.maxNewTokens) reasons.push("block.maxNewTokens reached");
	if (u.wallClockMs >= b.maxWallClockMs) reasons.push("block.maxWallClockMs reached");
	if (u.nativeActivityEvents >= b.maxNativeActivityEvents) reasons.push("block.maxNativeActivityEvents reached");
	if (u.additionalUsd !== budget.additionalUsd) reasons.push("additional USD outlay must remain 0");
	if (!input.quota.fresh) reasons.push("quota state is not fresh (fail closed)");
	for (const provider of PROVIDERS_BY_TASK[input.taskId]) {
		const cap = provider === "openaiCodex" ? budget.providerCapsPerBlock["openai-codex"] : budget.providerCapsPerBlock.commandcode;
		const q = input.quota[provider];
		const used = input.blockUsage.providerUsagePp[provider];
		if (used.shortPp === null || used.weeklyPp === null) {
			reasons.push(`${provider} quota usage unknown (fail closed)`);
			continue;
		}
		if (used.shortPp < 0 || used.weeklyPp < 0) reasons.push(`${provider} quota usage negative/ambiguous`);
		if (used.shortPp >= cap.max5hPp) reasons.push(`${provider} block short-window cap already reached`);
		if (used.weeklyPp >= cap.maxWeeklyPp) reasons.push(`${provider} block weekly cap already reached`);
		const remainingShort = q.remaining5hPct;
		const remainingWeekly = q.remainingWeeklyPct;
		if (typeof remainingShort !== "number" || typeof remainingWeekly !== "number") {
			reasons.push(`${provider} quota window unknown (fail closed)`);
			continue;
		}
		const remainingAllowanceShort = Math.max(0, cap.max5hPp - used.shortPp);
		const remainingAllowanceWeekly = Math.max(0, cap.maxWeeklyPp - used.weeklyPp);
		if (remainingShort - remainingAllowanceShort < budget.reserve5hPct) {
			reasons.push(`${provider} short-window reserve margin insufficient for remaining block allowance`);
		}
		if (remainingWeekly - remainingAllowanceWeekly < budget.reserveWeeklyPct) {
			reasons.push(`${provider} weekly reserve margin insufficient for remaining block allowance`);
		}
	}
	return { allowed: reasons.length === 0, reasons };
}

export function evaluateP06GenerativeContinuationGate(input: {
	priorControlFailure: boolean;
	newAuthorizationReference: string | null;
	priorAuthorizationReference?: string | null;
	priorRunId?: string | null;
	newRunId?: string | null;
}): { allowed: boolean; reasons: string[] } {
	const reasons: string[] = [];
	if (!input.priorControlFailure) return { allowed: true, reasons };
	const nextAuth = (input.newAuthorizationReference ?? "").trim();
	if (!nextAuth) {
		reasons.push("control_failure requires a new explicit operator authorization before any subsequent generative execution");
	}
	if (input.priorAuthorizationReference && nextAuth && nextAuth === input.priorAuthorizationReference.trim()) {
		reasons.push("authorization after control_failure must be new and must not reuse the prior authorization reference");
	}
	if (input.priorRunId && input.newRunId && input.priorRunId.trim() === input.newRunId.trim()) {
		reasons.push("run after control_failure must use a new RunId");
	}
	return { allowed: reasons.length === 0, reasons };
}

export interface P06TaskBBlockStartInput {
	arm: P06Arm;
	blockUsage: P06BlockUsageState;
	quota: P06QuotaState;
	completedArms: Record<P06Arm, boolean>;
	priorControlFailure: boolean;
	newAuthorizationReference: string | null;
	priorAuthorizationReference?: string | null;
	priorRunId?: string | null;
	newRunId?: string | null;
}

export function evaluateP06TaskBBlockStart(input: P06TaskBBlockStartInput): { allowed: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const b = P06B_BUDGET.block;
	const u = input.blockUsage;
	if (input.arm === "traditional" && input.completedArms.poda !== true) {
		reasons.push("Task B frozen arm order requires Task B PODA (Pi/CommandCode DeepSeek V4.1 Flash) before Task B traditional (Codex GPT-6.3-Astra)");
	}
	if (input.completedArms[input.arm] === true) {
		reasons.push(`Task B ${input.arm} arm already completed in this block; no automatic/duplicate retry`);
	}
	if (u.taskRunsStarted >= b.maxTaskRuns) reasons.push(`block.maxTaskRuns reached (${u.taskRunsStarted}/${b.maxTaskRuns})`);
	if (u.generativeProcesses >= b.maxGenerativeProcesses) reasons.push("block.maxGenerativeProcesses reached");
	if (u.grossTokens >= b.maxGrossTokens) reasons.push("block.maxGrossTokens reached");
	if (u.newTokens >= b.maxNewTokens) reasons.push("block.maxNewTokens reached");
	if (u.wallClockMs >= b.maxWallClockMs) reasons.push("block.maxWallClockMs reached");
	if (u.nativeActivityEvents >= b.maxNativeActivityEvents) reasons.push("block.maxNativeActivityEvents reached");
	if (u.additionalUsd !== P06B_BUDGET.additionalUsd) reasons.push("additional USD outlay must remain 0");
	if (!input.quota.fresh) reasons.push("quota state is not fresh (fail closed)");
	for (const provider of ["openaiCodex", "commandcode"] as const) {
		const cap = provider === "openaiCodex" ? P06B_BUDGET.providerCapsPerBlock["openai-codex"] : P06B_BUDGET.providerCapsPerBlock.commandcode;
		const q = input.quota[provider];
		const used = u.providerUsagePp[provider];
		if (used.shortPp === null || used.weeklyPp === null) {
			reasons.push(`${provider} quota usage unknown (fail closed)`);
			continue;
		}
		if (used.shortPp < 0 || used.weeklyPp < 0) reasons.push(`${provider} quota usage negative/ambiguous`);
		if (used.shortPp >= cap.max5hPp) reasons.push(`${provider} block short-window cap already reached`);
		if (used.weeklyPp >= cap.maxWeeklyPp) reasons.push(`${provider} block weekly cap already reached`);
		const remainingShort = q.remaining5hPct;
		const remainingWeekly = q.remainingWeeklyPct;
		if (typeof remainingShort !== "number" || typeof remainingWeekly !== "number") {
			reasons.push(`${provider} quota window unknown (fail closed)`);
			continue;
		}
		const remainingAllowanceShort = Math.max(0, cap.max5hPp - used.shortPp);
		const remainingAllowanceWeekly = Math.max(0, cap.maxWeeklyPp - used.weeklyPp);
		if (remainingShort - remainingAllowanceShort < P06B_BUDGET.reserve5hPct) {
			reasons.push(`${provider} short-window reserve margin insufficient for remaining block allowance`);
		}
		if (remainingWeekly - remainingAllowanceWeekly < P06B_BUDGET.reserveWeeklyPct) {
			reasons.push(`${provider} weekly reserve margin insufficient for remaining block allowance`);
		}
	}
	const continuation = evaluateP06GenerativeContinuationGate({
		priorControlFailure: input.priorControlFailure,
		newAuthorizationReference: input.newAuthorizationReference,
		priorAuthorizationReference: input.priorAuthorizationReference,
		priorRunId: input.priorRunId,
		newRunId: input.newRunId,
	});
	reasons.push(...continuation.reasons);
	return { allowed: reasons.length === 0, reasons };
}

export function createP06EngramNamespace(
	rootDir: string,
	arm: P06Arm,
	taskId: P06TaskId,
	projectPrefix = "p06-a",
): {
	arm: P06Arm;
	taskId: P06TaskId;
	projectId: string;
	dataDir: string;
	env: Record<string, string>;
} {
	const safeTask = taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
	const dataDir = resolve(rootDir, "engram-isolated", `${safeTask}-${arm}`);
	const projectId = `${projectPrefix}-${safeTask}-${arm}`;
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(
		join(dataDir, ".p06-engram-namespace.json"),
		`${JSON.stringify({ arm, taskId, projectId }, null, 2)}\n`,
		"utf8",
	);
	return {
		arm,
		taskId,
		projectId,
		dataDir,
		env: {
			ENGRAM_DATA_DIR: dataDir,
			ENGRAM_PROJECT: projectId,
		},
	};
}

function isPathInside(child: string, parent: string): boolean {
	const rel = relative(resolve(parent), resolve(child));
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function assertP06EngramNamespacesIsolated(
	namespaces: ReadonlyArray<{ arm: P06Arm; taskId: P06TaskId; projectId: string; dataDir: string }>,
	rootDir: string,
	realEngramDataDir = join(homedir(), ".engram"),
): { isolated: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const dirs = new Set<string>();
	const projects = new Set<string>();
	const pairs = new Set<string>();
	for (const ns of namespaces) {
		const d = resolve(ns.dataDir).toLowerCase();
		if (dirs.has(d)) reasons.push(`duplicate engram data dir for ${ns.taskId}/${ns.arm}`);
		dirs.add(d);
		if (projects.has(ns.projectId)) reasons.push(`duplicate engram project ${ns.projectId}`);
		projects.add(ns.projectId);
		const pair = `${ns.taskId}:${ns.arm}`;
		if (pairs.has(pair)) reasons.push(`duplicate namespace pair ${pair}`);
		pairs.add(pair);
		if (!isPathInside(ns.dataDir, rootDir)) reasons.push(`namespace outside run root: ${ns.projectId}`);
		if (resolve(ns.dataDir).toLowerCase() === resolve(realEngramDataDir).toLowerCase() || isPathInside(ns.dataDir, realEngramDataDir)) {
			reasons.push(`namespace overlaps real Engram data dir: ${ns.projectId}`);
		}
	}
	return { isolated: reasons.length === 0, reasons };
}
