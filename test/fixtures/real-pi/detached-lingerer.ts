import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

export default function lingerer(): void {
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, Number(process.argv[1]));", "180000"], {
		detached: true,
		stdio: "ignore",
	});
	child.unref();
	writeFileSync("lingerer.pid", String(child.pid));
}
