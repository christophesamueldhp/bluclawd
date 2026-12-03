import { Tmux, takeEndedAsQuit } from "../../daemon/tmux.ts";
import { sharedRef } from "./global-state.ts";

const quitAtExit = sharedRef<{ watching: boolean; callbacks: Set<() => void> }>("quitAtExit", {
	watching: false,
	callbacks: new Set(),
}).get();

/**
 * Runs `callback` if this pi exits from a pane bluclawd hung up as a quit without session_shutdown having taken the quit.
 * pi exits at once on the EIO of its closed terminal, which can come before it takes the hang-up (#69, #70).
 * Only synchronous work runs there. Returns the function that unregisters it.
 */
export function atExitAfterQuit(callback: () => void): () => void {
	if (!quitAtExit.watching) {
		quitAtExit.watching = true;
		process.on("exit", () => {
			if (quitAtExit.callbacks.size === 0) return;
			const pane = Tmux.currentPane();
			if (!pane || !takeEndedAsQuit(pane)) return;
			for (const run of quitAtExit.callbacks) {
				try {
					run();
				} catch {}
			}
		});
	}
	quitAtExit.callbacks.add(callback);
	return () => {
		quitAtExit.callbacks.delete(callback);
	};
}
