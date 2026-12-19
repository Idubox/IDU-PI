#!/usr/bin/env node
/** `poda`: PODA's own terminal, started without loading the rest of idu-pi first. */
import { runPodaTerminalCli } from "./poda/terminal/app.js";
import { readPackageVersion } from "./version.js";

const raw = process.argv.slice(2);
const args = raw[0] === "--" ? raw.slice(1) : raw;

if (args[0] === "--version" || args[0] === "-V") {
	console.log(`poda ${readPackageVersion()}`);
} else if (args[0] === "memoria") {
	// PODA's memory, loaded only when asked for: the terminal starts without SQLite.
	void import("./poda/memory/memoria-server.js").then(
		({ runMemoriaCli }) => runMemoriaCli(args.slice(1)).then((code) => process.exit(code)),
		(err: unknown) => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		},
	);
} else runPodaTerminalCli(args).then(
	(code) => {
		if (code !== 0) process.exitCode = code;
	},
	(err: unknown) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exitCode = 1;
	},
);
