import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

export default function refuseProcessTable(): void {
	childProcess.execFile = new Proxy(childProcess.execFile, {
		apply(exec, receiver, args: unknown[]) {
			return Reflect.apply(exec, receiver, args[0] === "/bin/ps" ? ["/dev/null/ps", ...args.slice(1)] : args);
		},
	});
	syncBuiltinESMExports();
}
