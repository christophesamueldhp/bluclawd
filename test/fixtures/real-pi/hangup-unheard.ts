import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Runs pi with its SIGHUP listeners never called, so a pane's hang-up ends it only through the EIO of its closed
// terminal, as it does when that EIO comes first (#69).
for (const method of ["on", "addListener", "prependListener", "once", "prependOnceListener"] as const) {
	const add = process[method].bind(process) as (event: string | symbol, listener: () => void) => NodeJS.Process;
	Object.assign(process, {
		[method]: (event: string | symbol, listener: () => void) => add(event, event === "SIGHUP" ? () => {} : listener),
	});
}

const cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle/cli.js");
await import(pathToFileURL(cli).href);
