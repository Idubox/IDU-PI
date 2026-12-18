/**
 * Docker while a mission closes (R8): a call never waits for ever, and a failure never counts as an answer.
 * A container is gone only when Docker itself says that it does not exist.
 */
import type { Docker } from "../lab.js";

/** For the whole close, not for each call. Running out stops the waiting; it kills no container. */
export const PODA_DOCKER_CLOSE_TIMEOUT_MS = 60_000;

type DockerResult = Awaited<ReturnType<Docker>>;

/** Runs `action` with a Docker that answers `code: null` to every call still pending, or made, after `timeoutMs`. */
export async function withPodaDockerDeadline<T>(docker: Docker, timeoutMs: number, action: (docker: Docker) => Promise<T>): Promise<T> {
	const noAnswer: DockerResult = { code: null, out: `docker did not answer within ${timeoutMs} ms` };
	let expired = false;
	let timer: NodeJS.Timeout | undefined;
	const deadline = new Promise<DockerResult>((resolve) => {
		timer = setTimeout(() => {
			expired = true;
			resolve(noAnswer);
		}, timeoutMs);
	});
	const bounded: Docker = async (args, opts) => {
		if (expired) return noAnswer;
		try {
			return await Promise.race([docker(args, opts), deadline]);
		} catch (err) {
			return { code: null, out: err instanceof Error ? err.message : String(err) };
		}
	};
	try {
		return await action(bounded);
	} finally {
		clearTimeout(timer);
	}
}

/** Reads a `docker inspect`. A daemon that is down or silent also fails it, and confirms nothing. */
export const podaContainerConfirmedGone = (inspect: DockerResult): boolean =>
	inspect.code !== null && inspect.code !== 0 && /no such (object|container)/i.test(inspect.out);
