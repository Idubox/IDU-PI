import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * scripts/install.mjs had no coverage at all until #linux-compat, which is how it
 * shipped writing `idu-pi.cmd` and `idu-pi.ps1` on every platform: the CLI ran on
 * Linux, the installer produced two files no POSIX shell can execute, and
 * `$HOME/AppData/Local/...` appeared in users' home directories.
 *
 * These tests pin the platform-conditional shim contract. The heavy steps
 * (pnpm install, build, mcp-init) are skipped through the installer's own
 * IDU_PI_INSTALL_TEST_SKIP_COMMANDS seam, so a run only exercises file layout.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const INSTALLER = join(repoRoot, "scripts", "install.mjs");
const PROTOCOL_INSTALLER = join(repoRoot, "scripts", "install-protocol-skill.mjs");
const PROTOCOL_SOURCE = join(repoRoot, "skills-bundle", "idu-pi-parent-protocol");
const PROTOCOL_FILES = [
	"SKILL.md",
	"compatibility.md",
	"references/delegation.md",
	"references/recovery.md",
	"references/providers.md",
	"references/memory.md",
	"references/diagnostics.md",
];
const IS_WINDOWS = process.platform === "win32";

const MOCK_TOOLS = JSON.stringify({
	node: "v24.0.0",
	git: "2.50.0",
	corepack: "0.30.0",
	pnpm: "11.1.3",
});

function runInstaller(
	args: string[],
	extraEnv: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
	const res = spawnSync(process.execPath, [INSTALLER, ...args], {
		cwd: repoRoot,
		encoding: "utf8",
		env: {
			...process.env,
			IDU_PI_INSTALL_MOCK_TOOLS: MOCK_TOOLS,
			...extraEnv,
		},
	});
	return {
		status: res.status,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? "",
	};
}

test("installer plan lists the shim files this platform actually writes", () => {
	const { status, stdout } = runInstaller(["--dry-run"]);
	assert.equal(status, 0);
	if (IS_WINDOWS) {
		assert.match(stdout, /idu-pi\.cmd/u, "Windows plan must include the idu-pi.cmd shim");
		assert.match(stdout, /idu-pi\.ps1/u, "Windows plan must include the idu-pi.ps1 shim");
		assert.match(stdout, /idupi\.cmd/u, "Windows plan must include the idupi.cmd shim");
		assert.match(stdout, /idupi\.ps1/u, "Windows plan must include the idupi.ps1 shim");
		assert.match(stdout, /poda\.cmd/u, "Windows plan must include the poda.cmd shim");
		assert.match(stdout, /poda\.ps1/u, "Windows plan must include the poda.ps1 shim");
		return;
	}
	assert.match(stdout, /[\\/]idu-pi$/mu, "POSIX plan must include a bare idu-pi shim");
	assert.match(stdout, /[\\/]idupi$/mu, "POSIX plan must include a bare idupi shim");
	assert.match(stdout, /[\\/]poda$/mu, "POSIX plan must include a bare poda shim");
	assert.doesNotMatch(
		stdout,
		/idu-pi\.cmd/u,
		"a POSIX install must never announce a Windows shim",
	);
});

test("installer plan schedules profiles-init and skills sync, and skips them with flags", () => {
	const full = runInstaller(["--dry-run"]);
	assert.equal(full.status, 0);
	assert.match(full.stdout, /setup profiles-init/u);
	assert.match(full.stdout, /install-protocol-skill\.mjs/u);

	const skipped = runInstaller(["--dry-run", "--no-profiles", "--no-skills"]);
	assert.equal(skipped.status, 0);
	assert.match(skipped.stdout, /--no-profiles/u);
	assert.match(skipped.stdout, /--no-skills/u);
	assert.doesNotMatch(skipped.stdout, /^- node .*profiles-init$/mu);
	assert.doesNotMatch(skipped.stdout, /^- node .*install-protocol-skill\.mjs$/mu);
});

test("installer plan installs the fleet core block in every detected CLI, and --no-core skips it", () => {
	const full = runInstaller(["--dry-run"]);
	assert.equal(full.status, 0);
	assert.match(full.stdout, /^- node .*core install --target all$/mu);

	const skipped = runInstaller(["--dry-run", "--no-core"]);
	assert.equal(skipped.status, 0);
	assert.match(skipped.stdout, /--no-core/u);
	assert.doesNotMatch(skipped.stdout, /^- node .*core install --target all$/mu);
});

test("POSIX install writes an executable idu-pi shim", { skip: IS_WINDOWS }, () => {
	const shimDir = mkdtempSync(join(tmpdir(), "idu-shim-"));
	try {
		const { status, stdout, stderr } = runInstaller(["--yes", "--no-mcp"], {
			IDU_PI_INSTALL_SHIM_DIR: shimDir,
			IDU_PI_INSTALL_TEST_SKIP_COMMANDS: "1",
			// The shim dir on PATH is what the installer checks before it offers to
			// edit anything; it also keeps the run non-interactive.
			PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}`,
		});
		assert.equal(status, 0, `${stdout}\n${stderr}`);
		// #733: the installer ends with the read-only compatibility check.
		assert.match(stdout, /Compatibilidad video\/música\/voz[\s\S]*\bvideo\s+(ready|degraded|missing)\b/u);

		const shim = join(shimDir, "idu-pi");
		assert.ok(existsSync(shim), `expected ${shim} to exist`);
		assert.equal(
			existsSync(join(shimDir, "idu-pi.cmd")),
			false,
			"POSIX install must not write a Windows shim",
		);

		const content = readFileSync(shim, "utf8");
		assert.ok(content.startsWith("#!/bin/sh\n"), `bad shebang: ${content}`);

		const mode = statSync(shim).mode & 0o777;
		assert.equal(
			mode & 0o111,
			0o111,
			`shim is not executable (mode ${mode.toString(8)})`,
		);

		// The shim has to actually launch the CLI, not just exist.
		const launched = spawnSync(shim, ["--help"], { encoding: "utf8" });
		assert.equal(launched.status, 0, launched.stderr ?? "");
		assert.match(launched.stdout ?? "", /idu|usage/iu);

		const idupiShim = join(shimDir, "idupi");
		assert.ok(existsSync(idupiShim), `expected ${idupiShim} to exist`);
		const idupiLaunched = spawnSync(idupiShim, ["--help"], { encoding: "utf8" });
		assert.equal(idupiLaunched.status, 0, idupiLaunched.stderr ?? "");
		assert.match(idupiLaunched.stdout ?? "", /idupi/iu);

		// `poda` opens PODA's own terminal; its help works without a terminal attached.
		const podaShim = join(shimDir, "poda");
		assert.ok(existsSync(podaShim), `expected ${podaShim} to exist`);
		const podaLaunched = spawnSync(podaShim, ["--help"], { encoding: "utf8" });
		assert.equal(podaLaunched.status, 0, podaLaunched.stderr ?? "");
		assert.match(podaLaunched.stdout ?? "", /poda terminal/iu);
	} finally {
		rmSync(shimDir, { recursive: true, force: true });
	}
});

test("Windows install writes the .cmd and .ps1 shims", { skip: !IS_WINDOWS }, () => {
	const shimDir = mkdtempSync(join(tmpdir(), "idu-shim-"));
	try {
		const { status, stdout, stderr } = runInstaller(["--yes", "--no-mcp"], {
			IDU_PI_INSTALL_SHIM_DIR: shimDir,
			IDU_PI_INSTALL_TEST_SKIP_COMMANDS: "1",
			PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}`,
		});
		assert.equal(status, 0, `${stdout}\n${stderr}`);
		assert.ok(existsSync(join(shimDir, "idu-pi.cmd")), "expected idu-pi.cmd");
		// #733: the installer ends with the read-only compatibility check.
		assert.match(stdout, /Compatibilidad video\/música\/voz[\s\S]*\bvideo\s+(ready|degraded|missing)\b/u);
		assert.ok(existsSync(join(shimDir, "idu-pi.ps1")), "expected idu-pi.ps1");
		assert.ok(existsSync(join(shimDir, "idupi.cmd")), "expected idupi.cmd");
		assert.ok(existsSync(join(shimDir, "idupi.ps1")), "expected idupi.ps1");
		assert.ok(existsSync(join(shimDir, "poda.cmd")), "expected poda.cmd");
		assert.ok(existsSync(join(shimDir, "poda.ps1")), "expected poda.ps1");
		assert.match(readFileSync(join(shimDir, "poda.cmd"), "utf8"), /poda-bin\.js/u);
	} finally {
		rmSync(shimDir, { recursive: true, force: true });
	}
});

test("installer plan documents optional multimedia/web tools and bundled vs external skills", () => {
	const { status, stdout } = runInstaller(["--dry-run"], {
		IDU_PI_INSTALL_MOCK_TOOLS: JSON.stringify({
			node: "v24.0.0",
			git: "2.50.0",
			corepack: "0.30.0",
			pnpm: "12.23.0",
			iduframe: false,
			ffmpeg: true,
			blender: false,
			uvx: false,
			engram: false,
		}),
	});
	assert.equal(status, 0);
	assert.match(stdout, /Herramientas opcionales/u);
	assert.match(stdout, /iduframe \(HyperFrames Studio\): missing/u);
	assert.match(stdout, /ffmpeg \(render\/audio\/motion gate\): present/u);
	assert.match(stdout, /22 incluidas en skills-bundle/u);
	assert.match(stdout, /idu-pi video probe \| idu-pi web probe/u);
});

test("protocol installer upgrades an old installed copy in a temp home and copies references into subfolders", () => {
	const home = mkdtempSync(join(tmpdir(), "idu-protocol-home-"));
	try {
		// Simulate a harness that already has the old two-file copy installed.
		const installedDir = join(home, ".claude", "skills", "idu-pi-parent-protocol");
		mkdirSync(installedDir, { recursive: true });
		writeFileSync(join(installedDir, "SKILL.md"), "old SKILL.md\n", "utf8");
		writeFileSync(join(installedDir, "compatibility.md"), "old compatibility.md\n", "utf8");

		const res = spawnSync(process.execPath, [PROTOCOL_INSTALLER], {
			cwd: repoRoot,
			encoding: "utf8",
			env: { ...process.env, HOME: home, USERPROFILE: home },
		});
		assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);

		for (const file of PROTOCOL_FILES) {
			const dest = join(installedDir, file);
			assert.ok(existsSync(dest), `expected ${file} to be installed`);
			assert.ok(
				readFileSync(dest).equals(readFileSync(join(PROTOCOL_SOURCE, file))),
				`${file} in the temp home must match the canonical source`,
			);
		}

		// The installed copy is now current: --check passes without writing.
		const check = spawnSync(process.execPath, [PROTOCOL_INSTALLER, "--check"], {
			cwd: repoRoot,
			encoding: "utf8",
			env: { ...process.env, HOME: home, USERPROFILE: home },
		});
		assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);

		// A missing reference is reported as MISSING and fails --check.
		rmSync(join(installedDir, "references", "memory.md"));
		const stale = spawnSync(process.execPath, [PROTOCOL_INSTALLER, "--check"], {
			cwd: repoRoot,
			encoding: "utf8",
			env: { ...process.env, HOME: home, USERPROFILE: home },
		});
		assert.equal(stale.status, 1, `${stale.stdout}\n${stale.stderr}`);
		assert.match(stale.stdout, /MISSING.*references[\\/]memory\.md/u);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("protocol installer --only limits check and copy to one skill", () => {
	const home = mkdtempSync(join(tmpdir(), "idu-protocol-only-"));
	try {
		const env = { ...process.env, HOME: home, USERPROFILE: home, IDU_HOME: join(home, ".idu") };
		const skillDir = join(home, ".claude", "skills", "idu-pi-parent-protocol");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "old SKILL.md\n", "utf8");
		// Another bundled skill installed and customized by the user in the same harness.
		const otherDir = join(home, ".claude", "skills", "ecosystem-citizen");
		mkdirSync(otherDir, { recursive: true });
		writeFileSync(join(otherDir, "SKILL.md"), "custom other skill\n", "utf8");

		// --check --only reports the target only, even though another skill is stale.
		const checkOnly = spawnSync(process.execPath, [PROTOCOL_INSTALLER, "--check", "--only", "idu-pi-parent-protocol"], { cwd: repoRoot, encoding: "utf8", env });
		assert.equal(checkOnly.status, 1, `${checkOnly.stdout}\n${checkOnly.stderr}`);
		assert.match(checkOnly.stdout, /STALE.*idu-pi-parent-protocol/u);
		assert.doesNotMatch(checkOnly.stdout, /ecosystem-citizen/u);

		const only = spawnSync(process.execPath, [PROTOCOL_INSTALLER, "--only", "idu-pi-parent-protocol"], { cwd: repoRoot, encoding: "utf8", env });
		assert.equal(only.status, 0, `${only.stdout}\n${only.stderr}`);
		assert.match(only.stdout, /skills declarados: 1 \(--only idu-pi-parent-protocol\)/u);
		// What was replaced may have been the user's own: it is kept, out of where any harness looks for skills.
		const [saved] = readdirSync(join(home, ".idu", "backups"));
		assert.equal(readFileSync(join(home, ".idu", "backups", saved!, "claude", "idu-pi-parent-protocol", "SKILL.md"), "utf8"), "old SKILL.md\n");
		for (const file of PROTOCOL_FILES) {
			const dest = join(skillDir, file);
			assert.ok(existsSync(dest), `expected ${file} to be installed`);
			assert.ok(readFileSync(dest).equals(readFileSync(join(PROTOCOL_SOURCE, file))), `${file} must match the canonical source`);
		}
		assert.equal(readFileSync(join(otherDir, "SKILL.md"), "utf8"), "custom other skill\n", "other skills must not be touched");

		// The target is current; --check --only passes despite the stale other skill.
		const clean = spawnSync(process.execPath, [PROTOCOL_INSTALLER, "--check", "--only", "idu-pi-parent-protocol"], { cwd: repoRoot, encoding: "utf8", env });
		assert.equal(clean.status, 0, `${clean.stdout}\n${clean.stderr}`);

		// An unknown skill fails instead of silently doing nothing.
		const unknown = spawnSync(process.execPath, [PROTOCOL_INSTALLER, "--only", "no-such-skill"], { cwd: repoRoot, encoding: "utf8", env });
		assert.notEqual(unknown.status, 0);
		assert.match(unknown.stderr, /No existe la skill/u);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("installer without corepack (Node 25+) plans pnpm from PATH, and stops with a fix when there is no pnpm", () => {
	const withPnpm = runInstaller(["--dry-run"], {
		IDU_PI_INSTALL_MOCK_TOOLS: JSON.stringify({ node: "v26.14.0", git: "2.50.0", corepack: false, pnpm: false, "pnpm-cli": "11.7.0" }),
	});
	assert.equal(withPnpm.status, 0);
	assert.match(withPnpm.stdout, /- pnpm_config_pm_on_fail=ignore pnpm install --frozen-lockfile --ignore-scripts/u);
	assert.match(withPnpm.stdout, /- pnpm_config_pm_on_fail=ignore pnpm build/u);
	assert.doesNotMatch(withPnpm.stdout, /corepack/u);

	const home = mkdtempSync(join(tmpdir(), "idu-nopnpm-"));
	try {
		const none = runInstaller(["--yes", "--no-mcp", "--no-profiles", "--no-skills", "--no-shim"], {
			IDU_PI_INSTALL_MOCK_TOOLS: JSON.stringify({ node: "v26.14.0", git: "2.50.0", corepack: false, pnpm: false, "pnpm-cli": false }),
			IDU_PI_INSTALL_TEST_SKIP_COMMANDS: "1",
			IDU_PI_INSTALL_SKIP_COMPAT: "1",
			IDU_PI_INSTALL_SHIM_DIR: join(home, "bin"),
			IDU_HOME: join(home, ".idu"),
			PI_CODING_AGENT_DIR: join(home, ".pi"),
			HOME: home,
			USERPROFILE: home,
		});
		assert.equal(none.status, 1, none.stdout);
		assert.match(none.stderr, /npm install -g pnpm/u);
		assert.doesNotMatch(none.stdout, /^> /mu, "no command may run without a package manager");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
