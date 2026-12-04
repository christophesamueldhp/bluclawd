import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

globalThis.setInterval = new Proxy(globalThis.setInterval, {
	apply(setInterval, receiver, [callback, delay, ...args]) {
		return Reflect.apply(setInterval, receiver, [callback, delay === 1000 ? 60_000 : delay, ...args]);
	},
});

if (new URL(import.meta.url).searchParams.has("delay-final")) {
	let scans = 0;
	childProcess.execFile = new Proxy(childProcess.execFile, {
		apply(execFile, receiver, args) {
			if (args[0] === "/bin/ps" && ++scans === 2) {
				const callback = args.pop();
				args.push((...result) => setTimeout(() => callback(...result), 5000));
			}
			return Reflect.apply(execFile, receiver, args);
		},
	});
	syncBuiltinESMExports();
}
