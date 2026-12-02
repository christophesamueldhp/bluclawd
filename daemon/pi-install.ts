import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const piInstallSchema = Type.Object({ root: Type.String({ minLength: 1 }), version: Type.String({ minLength: 1 }) });
export type PiInstall = Static<typeof piInstallSchema>;

export function isPiInstall(value: unknown): value is PiInstall {
	return Value.Check(piInstallSchema, value) && isAbsolute(value.root);
}

const piManifestSchema = Type.Object({
	name: Type.Literal("@earendil-works/pi-coding-agent"),
	version: Type.String({ minLength: 1 }),
	bin: Type.Object({ pi: Type.String({ minLength: 1 }) }),
});

export function readPiInstall(path: string): (PiInstall & { entry: string }) | undefined {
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
