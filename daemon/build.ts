import { findPackageJSON } from "node:module";
import { dirname } from "node:path";
import { newestMtimeMs } from "./paths.ts";
import { readPiInstall } from "./pi-install.ts";

function localPiRoot(): string | undefined {
	try {
		const manifest = findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url);
		return manifest && dirname(manifest);
	} catch {
		return undefined;
	}
}

export function daemonBuildId(dir: string, piRoot = localPiRoot()): string {
	const source = newestMtimeMs(dir);
	const version = piRoot && readPiInstall(piRoot)?.version;
	return version ? `${source}|${version}` : String(source);
}

function sourceMtime(stamp: string): number {
	// Daemons before #51 reported an ISO timestamp before the pi path.
	return /^\d+(?:\.\d+)?$/.test(stamp) ? Number(stamp) : Date.parse(stamp);
}

const NUMERIC = /^(0|[1-9]\d*)$/;
const SEMVER =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function compareVersionPart(a: string, b: string): number {
	if (a === b) return 0;
	const aNumeric = NUMERIC.test(a);
	const bNumeric = NUMERIC.test(b);
	if (aNumeric && bNumeric && a.length !== b.length) return a.length - b.length;
	if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
	return a < b ? -1 : 1;
}

function isNewerPi(opener: string, running: string): boolean {
	const a = SEMVER.exec(opener);
	const b = SEMVER.exec(running);
	if (!a || !b) return false;
	for (const part of [1, 2, 3]) {
		const order = compareVersionPart(a[part], b[part]);
		if (order !== 0) return order > 0;
	}
	if (!a[4] || !b[4]) return !a[4] && Boolean(b[4]);
	const prerelease = a[4].split(".");
	const otherPrerelease = b[4].split(".");
	for (let part = 0; part < Math.min(prerelease.length, otherPrerelease.length); part++) {
		const order = compareVersionPart(prerelease[part], otherPrerelease[part]);
		if (order !== 0) return order > 0;
	}
	return prerelease.length > otherPrerelease.length;
}

export function isNewerDaemonBuild({ opener, running }: { opener: unknown; running: unknown }): boolean {
	if (typeof opener !== "string" || typeof running !== "string" || opener === running) return false;
	const [openerSource, openerPi = ""] = opener.split("|");
	const [runningSource, runningPi = ""] = running.split("|");
	const openerMtime = sourceMtime(openerSource);
	const runningMtime = sourceMtime(runningSource);
	if (!Number.isFinite(openerMtime) || !Number.isFinite(runningMtime) || openerMtime <= 0 || runningMtime <= 0) {
		return false;
	}
	return openerMtime > runningMtime || (openerMtime === runningMtime && isNewerPi(openerPi, runningPi));
}
