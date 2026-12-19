import { runDocker } from "../src/lab.js";

let probe: Promise<{ code: number | null; out: string }> | null = null;

/**
 * What PODA's container tests need, checked once per test process: a Docker daemon that runs Linux containers and already
 * holds the node:24 image. PODA never pulls an image (--pull=never), so where any of the three is missing (a CI runner, or
 * Docker for Windows set to Windows containers) the test is skipped instead of failing or waiting. It answers like
 * `docker version`: code 0 when usable, and in `out` the reason when not.
 */
export function podaDockerProbe(): Promise<{ code: number | null; out: string }> {
	probe ??= (async () => {
		const os = await runDocker(["version", "--format", "{{.Server.Os}}"]);
		if (os.code !== 0) return { code: os.code ?? 1, out: `Docker daemon unavailable: ${os.out.trim().slice(-200)}` };
		if (os.out.trim().toLowerCase() !== "linux") return { code: 1, out: `Docker runs ${os.out.trim() || "unknown"} containers, not Linux` };
		const image = await runDocker(["image", "inspect", "--format", "{{.Id}}", "node:24"]);
		// Only Docker's own answer that the image is absent skips; any other failure lets the test run and fail with it.
		if (image.code !== 0 && /no such (image|object)/i.test(image.out)) {
			return { code: 1, out: "the node:24 image is not present locally (PODA never pulls it)" };
		}
		return { code: 0, out: os.out };
	})();
	return probe;
}
