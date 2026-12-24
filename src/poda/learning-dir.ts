import { join } from "node:path";
import { getIduHome } from "../config-defaults.js";

/**
 * Where PODA keeps what it learns and remembers: `PODA_LEARNING_DIR` when set, otherwise `<iduHome>/poda`.
 * The delegation ledger, armario record, its request logs, project memory and memoria follow this folder.
 */
export function podaLearningDir(iduHome: string = getIduHome()): string {
	const override = process.env.PODA_LEARNING_DIR?.trim();
	return override ? override : join(iduHome, "poda");
}
