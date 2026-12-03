import { readFileSync, realpathSync, statSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const piInstallSchema = Type.Object({ root: Type.String({ minLength: 1 }), version: Type.String({ minLength: 1 }) });
export type PiInstall = Static<typeof piInstallSchema>;
type InstalledPi = PiInstall & { entry: string };

export function isPiInstall(value: unknown): value is PiInstall {
	return Value.Check(piInstallSchema, value) && isAbsolute(value.root);
}

const piManifestSchema = Type.Object({
	name: Type.Literal("@earendil-works/pi-coding-agent"),
	version: Type.String({ minLength: 1 }),
	bin: Type.Object({ pi: Type.String({ minLength: 1 }) }),
});

export function readPiInstall(path: string): InstalledPi | undefined {
	try {
		const root = realpathSync(path);
		const manifest: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		if (!Value.Check(piManifestSchema, manifest) || isAbsolute(manifest.bin.pi)) return undefined;
		const entry = realpathSync(join(root, manifest.bin.pi));
		const within = relative(root, entry);
		if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within) || !statSync(entry).isFile()) {
			return undefined;
		}
		return { root, version: manifest.version, entry };
	} catch {
		return undefined;
	}
}

export const piGone = (version: string): string => `pi ${version} is gone`;

export function checkPiInstall(
	expected: PiInstall,
): { ok: true; install: InstalledPi } | { ok: false; kind: "missing" | "version"; reason: string } {
	const install = readPiInstall(expected.root);
	if (!install) return { ok: false, kind: "missing", reason: piGone(expected.version) };
	if (install.version !== expected.version) return { ok: false, kind: "version", reason: piGone(expected.version) };
	return { ok: true, install };
}

export function piPackageRoot(entry: string | undefined = process.argv[1]): string | undefined {
	if (!entry) return undefined;
	let dir: string;
	try {
		dir = dirname(realpathSync(entry));
	} catch {
		return undefined;
	}
	for (let i = 0; i < 8; i++) {
		if (readPiInstall(dir)) return dir;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

export function bundledPiRoot(): string | undefined {
	try {
		const manifest = findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url);
		return manifest && dirname(manifest);
	} catch {
		return undefined;
	}
}
