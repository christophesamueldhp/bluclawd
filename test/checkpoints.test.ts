import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	SessionEntry,
	SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	agentCreatedFiles,
	captureCheckpoint,
	checkpointsNewestFirst,
	factory,
	isGitRepo,
	oldestCheckpointForTurn,
	pruneCheckpointRefs,
	restoreCheckpoint,
} from "../ext/checkpoints/index.ts";
import { waitFor } from "./helpers/wait-for.ts";

type Exec = ExtensionAPI["exec"];

const GIT_ENV_WITHOUT_USER_CONFIG = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
};

/** Same contract as pi's unexported execCommand, which resolves {code, stdout, stderr, killed} and never rejects. */
function makeExec(extraEnv: Record<string, string> = {}): Exec {
	return (command, args, options) =>
		new Promise((resolve) => {
			execFile(
				command,
				args,
				{
					cwd: options?.cwd,
					timeout: options?.timeout,
					env: { ...GIT_ENV_WITHOUT_USER_CONFIG, ...extraEnv },
					maxBuffer: 64 * 1024 * 1024,
				},
				(error, stdout, stderr) => {
					const err = error as (Error & { code?: unknown; killed?: boolean }) | null;
					const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
					resolve({ stdout, stderr, code, killed: Boolean(err?.killed), truncated: false });
				},
			);
		});
}

function failOnce(exec: Exec, marker: string): Exec {
	let fired = false;
	return async (command, args, options) => {
		if (!fired && args.includes(marker)) {
			fired = true;
			return { stdout: "", stderr: "injected failure", code: 1, killed: false, truncated: false };
		}
		return exec(command, args, options);
	};
}

const cleanups: string[] = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeRepo(opts: { commit?: boolean } = {}) {
	const dir = await mkdtemp(join(tmpdir(), "bluclawd-cp-test-"));
	cleanups.push(dir);
	const exec = makeExec();
	const git = async (...args: string[]): Promise<string> => {
		const r = await exec("git", args, { cwd: dir });
		if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
		return r.stdout;
	};
	const write = (name: string, content: string) => writeFile(join(dir, name), content);
	const read = (name: string) => readFile(join(dir, name), "utf8");
	const status = async () => (await git("status", "--porcelain")).split("\n").filter(Boolean).sort();
	await git("init", "-q");
	await git("config", "user.email", "test@bluclawd.local");
	await git("config", "user.name", "bluclawd test");
	if (opts.commit !== false) {
		await write("a.txt", "base\n");
		await git("add", "-A");
		await git("commit", "-q", "-m", "init");
	}
	return { dir, exec, git, write, read, status };
}

const SESSION = "session-a";

async function capture(dir: string, exec: Exec): Promise<string> {
	const sha = await captureCheckpoint(dir, exec, SESSION);
	expect(sha).toMatch(/^[0-9a-f]{40}$/);
	return sha as string;
}

async function commitAt(dir: string, daysAgo: number): Promise<string> {
	const date = `${Math.floor(Date.now() / 1000) - daysAgo * 86400} +0000`;
	const exec = makeExec({
		GIT_AUTHOR_DATE: date,
		GIT_COMMITTER_DATE: date,
		GIT_AUTHOR_NAME: "x",
		GIT_AUTHOR_EMAIL: "x@x",
		GIT_COMMITTER_NAME: "x",
		GIT_COMMITTER_EMAIL: "x@x",
	});
	const tree = (await exec("git", ["write-tree"], { cwd: dir })).stdout.trim();
	const commit = await exec("git", ["commit-tree", tree, "-m", `fixture ${daysAgo}d`], { cwd: dir });
	expect(commit.code).toBe(0);
	return commit.stdout.trim();
}

let nextEntryId = 1;
function userEntry(id: string, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		message: { role: "user", content: text, timestamp: Date.now() },
	} as unknown as SessionEntry;
}
function checkpointEntry(sha: string, turnEntryId: string, subject: string, id = `cp${nextEntryId++}`): SessionEntry {
	return {
		type: "custom",
		customType: "checkpoint",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		data: { sha, turnEntryId, subject },
	} as SessionEntry;
}

function loadFactory(exec: Exec, entries: SessionEntry[], tools: unknown[] = []) {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
	const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
	const pi = {
		exec,
		getAllTools: () => tools,
		on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) =>
			handlers.set(event, handler),
		registerCommand: (name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) =>
			commands.set(name, def.handler),
		appendEntry: (customType: string, data: unknown) => {
			entries.push({
				type: "custom",
				customType,
				data,
				id: `appended${nextEntryId++}`,
				parentId: entries.at(-1)?.id ?? null,
				timestamp: new Date().toISOString(),
			} as SessionEntry);
		},
	} as unknown as ExtensionAPI;
	factory(pi);
	return { handlers, commands };
}

function makeCtx(
	dir: string,
	entries: SessionEntry[],
	script: { select?: Array<number | string>; confirm?: boolean[] } = {},
) {
	const selects = [...(script.select ?? [])];
	const confirms = [...(script.confirm ?? [])];
	const notices: Array<{ message: string; type?: string }> = [];
	const navigated: string[] = [];
	const confirmMessages: string[] = [];
	const selectCalls: Array<{ title: string; options: string[] }> = [];
	const ctx = {
		cwd: dir,
		hasUI: true,
		ui: {
			select: async (title: string, options: string[]) => {
				selectCalls.push({ title, options });
				const pick = selects.shift();
				if (typeof pick === "string") return options.includes(pick) ? pick : undefined;
				const i = pick;
				return i === undefined ? undefined : options[i];
			},
			confirm: async (_title: string, message: string) => {
				confirmMessages.push(message);
				return confirms.shift() ?? false;
			},
			notify: (message: string, type?: string) => notices.push({ message, type }),
			input: async () => undefined,
		},
		sessionManager: {
			getBranch: () => entries,
			getEntries: () => entries,
			getLeafEntry: () => entries.at(-1),
			getSessionId: () => SESSION,
		},
		navigateTree: async (id: string) => {
			navigated.push(id);
			return { cancelled: false };
		},
	} as unknown as ExtensionContext;
	return { ctx, notices, navigated, confirmMessages, selectCalls };
}

const appendedSubjects = (entries: SessionEntry[]) => checkpointsNewestFirst(entries).map((c) => c.subject);

describe("checkpointsNewestFirst", () => {
	it("keeps only checkpoint entries with a sha, newest first, with defaults filled in", () => {
		const entries: SessionEntry[] = [
			userEntry("u1", "first"),
			checkpointEntry("a".repeat(40), "u1", "first", "c1"),
			{
				type: "custom",
				customType: "other",
				id: "x",
				parentId: null,
				timestamp: "t",
				data: { sha: "z" },
			} as SessionEntry,
			{
				type: "custom",
				customType: "checkpoint",
				id: "bad",
				parentId: null,
				timestamp: "t",
				data: {},
			} as SessionEntry,
			{
				type: "custom",
				customType: "checkpoint",
				id: "c2",
				parentId: null,
				timestamp: "t2",
				data: { sha: "b".repeat(40) },
			} as SessionEntry,
		];
		const list = checkpointsNewestFirst(entries);
		expect(list.map((c) => c.entryId)).toEqual(["c2", "c1"]);
		expect(list[0]).toMatchObject({ turnEntryId: "", subject: "(no subject)", timestamp: "t2" });
		expect(list[1]).toMatchObject({ turnEntryId: "u1", subject: "first" });
	});
});

describe("oldestCheckpointForTurn", () => {
	it("returns the OLDEST checkpoint of a turn — the tree before the prompt did anything", () => {
		const entries = [
			userEntry("u1", "do work"),
			checkpointEntry("1".repeat(40), "u1", "do work", "older"),
			checkpointEntry("2".repeat(40), "u1", "do work", "newer"),
			userEntry("u2", "more"),
			checkpointEntry("3".repeat(40), "u2", "more", "other-turn"),
		];
		expect(oldestCheckpointForTurn(entries, "u1")?.entryId).toBe("older");
		expect(oldestCheckpointForTurn(entries, "u2")?.entryId).toBe("other-turn");
	});

	it("returns undefined when the turn has no checkpoint", () => {
		expect(oldestCheckpointForTurn([userEntry("u1", "x")], "u1")).toBeUndefined();
	});
});

describe("captureCheckpoint", () => {
	it("returns undefined outside a git repository", async () => {
		const dir = await mkdtemp(join(tmpdir(), "bluclawd-cp-nogit-"));
		cleanups.push(dir);
		const exec = makeExec();
		expect(await isGitRepo(dir, exec)).toBe(false);
		expect(await captureCheckpoint(dir, exec, SESSION)).toBeUndefined();
	});

	it("never changes git status or the real index, and leaves no temp index behind", async () => {
		const { dir, exec, write, status } = await makeRepo();
		await write("a.txt", "edited\n");
		await write("new.txt", "new\n");
		const statusBefore = await status();
		const indexBefore = await readFile(join(dir, ".git", "index"));
		const tempIndexes = new Set<string>();
		const recording: Exec = (command, args, options) => {
			for (const arg of args)
				if (arg.startsWith("GIT_INDEX_FILE=")) tempIndexes.add(arg.slice("GIT_INDEX_FILE=".length));
			return exec(command, args, options);
		};

		await capture(dir, recording);

		const indexAfter = await readFile(join(dir, ".git", "index"));
		expect(indexAfter.equals(indexBefore)).toBe(true);
		expect(await status()).toEqual(statusBefore);
		expect(statusBefore).toEqual([" M a.txt", "?? new.txt"]);
		expect(tempIndexes.size).toBe(1);
		for (const tempIndex of tempIndexes) await expect(access(tempIndex)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("captures staged additions that match .gitignore without changing the real index", async () => {
		const { dir, exec, git, write, status } = await makeRepo();
		await write("staged.txt", "staged\n");
		await git("add", "staged.txt");
		await write(".gitignore", "staged.txt\n");
		await write("staged.txt", "working tree\n");
		const indexBefore = await readFile(join(dir, ".git", "index"));
		const statusBefore = await status();

		const sha = await capture(dir, exec);

		expect(await git("show", `${sha}:staged.txt`)).toBe("working tree\n");
		expect(await readFile(join(dir, ".git", "index"))).toEqual(indexBefore);
		expect(await status()).toEqual(statusBefore);
	});

	it.each(["--assume-unchanged", "--skip-worktree"])("does not inherit %s from the real index", async (flag) => {
		const { dir, exec, git, write } = await makeRepo();
		await mkdir(join(dir, "sub"));
		await git("update-index", flag, "a.txt");
		await write("a.txt", "working tree\n");
		const indexBefore = await readFile(join(dir, ".git", "index"));

		const sha = await capture(join(dir, "sub"), exec);

		expect(await git("show", `${sha}:a.txt`)).toBe("working tree\n");
		expect(await readFile(join(dir, ".git", "index"))).toEqual(indexBefore);
	});

	it("records the sha under refs/bluclawd/checkpoints/<sessionId>/ with the commit as parent", async () => {
		const { dir, exec, git } = await makeRepo();
		const sha = await capture(dir, exec);
		expect((await git("rev-parse", `refs/bluclawd/checkpoints/${SESSION}/${sha}`)).trim()).toBe(sha);
		expect((await git("rev-parse", `${sha}^`)).trim()).toBe((await git("rev-parse", "HEAD")).trim());
	});
});

describe("pruneCheckpointRefs", () => {
	it("keeps own-branch refs, drops own and legacy strays, and drops foreign refs only past the TTL", async () => {
		const { dir, exec, git, write } = await makeRepo();
		const keep = await capture(dir, exec);
		await write("a.txt", "second\n");
		const ownStray = await capture(dir, exec);
		expect(keep).not.toBe(ownStray);
		const legacy = await commitAt(dir, 0);
		await git("update-ref", `refs/bluclawd/checkpoints/${legacy}`, legacy);
		const foreignFresh = await commitAt(dir, 1);
		await git("update-ref", `refs/bluclawd/checkpoints/session-b/${foreignFresh}`, foreignFresh);
		const foreignOld = await commitAt(dir, 31);
		await git("update-ref", `refs/bluclawd/checkpoints/session-b/${foreignOld}`, foreignOld);

		expect(await pruneCheckpointRefs(dir, exec, SESSION, new Set([keep]))).toBe(3);
		const refs = (await git("for-each-ref", "--format=%(refname)", "refs/bluclawd/checkpoints/"))
			.trim()
			.split("\n")
			.sort();
		expect(refs).toEqual(
			[`refs/bluclawd/checkpoints/${SESSION}/${keep}`, `refs/bluclawd/checkpoints/session-b/${foreignFresh}`].sort(),
		);
	});

	it("keeps a legacy flat ref that the current branch still references", async () => {
		const { dir, git } = await makeRepo();
		const legacy = await commitAt(dir, 0);
		await git("update-ref", `refs/bluclawd/checkpoints/${legacy}`, legacy);
		expect(await pruneCheckpointRefs(dir, makeExec(), SESSION, new Set([legacy]))).toBe(0);
	});
});

describe("restoreCheckpoint — tracked files that match .gitignore", () => {
	it("captures their modifications and keeps them on restore", async () => {
		const { dir, exec, git, write, read } = await makeRepo();
		await write("cfg.txt", "committed\n");
		await write(".gitignore", "cfg.txt\n");
		await git("add", "-f", "cfg.txt", ".gitignore");
		await git("commit", "-q", "-m", "track cfg then ignore it");
		expect((await git("ls-files")).split("\n")).toContain("cfg.txt");
		await write("cfg.txt", "checkpointed\n");

		const sha = await capture(dir, exec);
		expect((await git("ls-tree", "--name-only", sha)).split("\n")).toContain("cfg.txt");

		await write("cfg.txt", "later\n");
		expect(await restoreCheckpoint(dir, exec, sha, await capture(dir, exec))).toBe(true);
		expect(await read("cfg.txt")).toBe("checkpointed\n");
	});
});

describe("restoreCheckpoint — index state afterwards", () => {
	it("leaves modified files unstaged and new files untracked; later files survive", async () => {
		const { dir, exec, write, read, status } = await makeRepo();
		await write("a.txt", "v1\n");
		await write("new.txt", "new\n");
		const sha = await capture(dir, exec);

		await write("a.txt", "v2\n");
		await write("later.txt", "later\n");
		expect(await restoreCheckpoint(dir, exec, sha, await capture(dir, exec))).toBe(true);

		expect(await read("a.txt")).toBe("v1\n");
		expect(await read("later.txt")).toBe("later\n");
		expect(await status()).toEqual([" M a.txt", "?? later.txt", "?? new.txt"]);
	});

	it("removes the files the agent added since the checkpoint and keeps the user's, tracked or not", async () => {
		const { dir, exec, git, write, read, status } = await makeRepo();
		await write("a.txt", "v1\n");
		const sha = await capture(dir, exec);

		await write("a.txt", "v2\n");
		await write("new.txt", "new\n");
		await mkdir(join(dir, "sub"));
		await write("sub/staged.txt", "staged\n");
		await write("mine.txt", "mine\n");
		await write("mine-staged.txt", "mine staged\n");
		await git("add", "sub/staged.txt", "mine-staged.txt");
		const current = await capture(dir, exec);
		const agentCreated = new Set(["new.txt", "sub/staged.txt"]);
		expect(await restoreCheckpoint(dir, exec, sha, current, agentCreated)).toBe(true);

		expect(await read("a.txt")).toBe("v1\n");
		await expect(read("new.txt")).rejects.toThrow();
		await expect(read("sub/staged.txt")).rejects.toThrow();
		expect(await read("mine.txt")).toBe("mine\n");
		expect(await read("mine-staged.txt")).toBe("mine staged\n");
		expect(await status()).toEqual([" M a.txt", "?? mine.txt", "A  mine-staged.txt", "AD sub/staged.txt"]);
	});

	it("removes added files anywhere in the repository when run from a subdirectory", async () => {
		const { dir, exec, write, read } = await makeRepo();
		await mkdir(join(dir, "sub"));
		await write("sub/keep.txt", "keep\n");
		const sha = await capture(dir, exec);
		await write("top-new.txt", "new\n");
		const current = await capture(dir, exec);

		expect(await restoreCheckpoint(join(dir, "sub"), exec, sha, current, new Set(["top-new.txt"]))).toBe(true);
		await expect(read("top-new.txt")).rejects.toThrow();
		expect(await read("sub/keep.txt")).toBe("keep\n");
	});

	it("works on an unborn HEAD (fresh git init, no commits)", async () => {
		const { dir, exec, write, read, status } = await makeRepo({ commit: false });
		await write("a.txt", "first\n");
		const sha = await capture(dir, exec);
		await write("a.txt", "changed\n");
		expect(await restoreCheckpoint(dir, exec, sha, await capture(dir, exec))).toBe(true);
		expect(await read("a.txt")).toBe("first\n");
		expect(await status()).toEqual(["?? a.txt"]);
	});
});

describe("/rewind", () => {
	const RESTORE_BOTH = "Restore code and conversation";
	const RESTORE_TALK = "Restore conversation";
	const RESTORE_CODE = "Restore code";

	it("lists every prompt newest first with what it changed, then offers bluclawd's options", async () => {
		const { dir, exec, write } = await makeRepo();
		const first = await capture(dir, exec);
		await write("a.txt", "v1\n");
		await write("b.txt", "b\n");
		const second = await capture(dir, exec);
		const entries = [
			userEntry("u1", "make v1"),
			checkpointEntry(first, "u1", "make v1"),
			userEntry("u2", "only talk"),
			userEntry("u3", "make v2"),
			checkpointEntry(second, "u3", "make v2"),
		];
		await write("a.txt", "v2\n");

		const { commands } = loadFactory(exec, entries);
		const { ctx, selectCalls } = makeCtx(dir, entries, { select: [2] });
		await commands.get("rewind")?.("", ctx);

		expect(selectCalls[0]?.options).toEqual([
			"make v2 · a.txt +1 -1",
			"only talk · ⚠ No code restore",
			"make v1 · 2 files changed +2 -1",
		]);
		expect(selectCalls[1]?.title).toContain("Confirm you want to restore to the point before you sent this message:");
		expect(selectCalls[1]?.title).toContain("make v1");
		expect(selectCalls[1]?.title).toContain("The code will be restored +1 -1 in a.txt.");
		expect(selectCalls[1]?.options).toEqual([RESTORE_BOTH, RESTORE_TALK, RESTORE_CODE, "Never mind"]);
	});

	it("offers only the conversation for a prompt without a checkpoint", async () => {
		const { dir, exec } = await makeRepo();
		const entries = [userEntry("u1", "chat")];

		const { commands } = loadFactory(exec, entries);
		const { ctx, selectCalls, navigated } = makeCtx(dir, entries, { select: [0, RESTORE_TALK] });
		await commands.get("rewind")?.("", ctx);

		expect(selectCalls[1]?.options).toEqual([RESTORE_TALK, "Never mind"]);
		expect(navigated).toEqual(["u1"]);
	});

	it("says there is nothing to rewind to before the first prompt", async () => {
		const { dir, exec } = await makeRepo();
		const { commands } = loadFactory(exec, []);
		const { ctx, notices, selectCalls } = makeCtx(dir, []);
		await commands.get("rewind")?.("", ctx);

		expect(selectCalls).toEqual([]);
		expect(notices.at(-1)?.message).toContain("Nothing to rewind to yet.");
	});

	it("Restore code restores without a second confirmation and keeps a safety net", async () => {
		const { dir, exec, write, read } = await makeRepo();
		await write("a.txt", "v1\n");
		const sha = await capture(dir, exec);
		const entries = [userEntry("u1", "make v1"), checkpointEntry(sha, "u1", "make v1")];
		await write("a.txt", "v2\n");

		const { commands } = loadFactory(exec, entries);
		const { ctx, notices, navigated, confirmMessages } = makeCtx(dir, entries, { select: [0, RESTORE_CODE] });
		await commands.get("rewind")?.("", ctx);

		expect(confirmMessages).toEqual([]);
		expect(await read("a.txt")).toBe("v1\n");
		expect(appendedSubjects(entries)).toContain("(before rewind)");
		expect(notices.at(-1)?.message).toContain("restored");
		expect(navigated).toEqual([]);

		const undo = makeCtx(dir, entries, { select: [0, RESTORE_CODE] });
		await commands.get("rewind")?.("", undo.ctx);
		expect(undo.selectCalls[0]?.options[0]).toBe("(before rewind) · a.txt +1 -1");
		expect(undo.selectCalls[1]?.options).toEqual([RESTORE_CODE, "Never mind"]);
		expect(await read("a.txt")).toBe("v2\n");
		expect(undo.navigated).toEqual([]);
	});

	it("Restore code removes a file the agent created after the checkpoint, not the user's; undo brings it back", async () => {
		const { dir, exec, write, read } = await makeRepo();
		const sha = await capture(dir, exec);
		const entries = [userEntry("u1", "add b"), checkpointEntry(sha, "u1", "add b")];
		const { commands, handlers } = loadFactory(exec, entries);
		const { ctx, selectCalls } = makeCtx(dir, entries, { select: [0, RESTORE_CODE], confirm: [true] });
		await write("mine.txt", "mine\n");
		const call = { toolCallId: "t1", toolName: "bash", input: { command: "echo new > b.txt" } };
		await handlers.get("tool_call")?.({ type: "tool_call", ...call }, ctx);
		await write("b.txt", "new\n");
		await handlers.get("tool_result")?.({ type: "tool_result", ...call, content: [], isError: false }, ctx);

		await commands.get("rewind")?.("", ctx);
		expect(selectCalls[1]?.title).toContain("The code will be restored +0 -1 in b.txt.");
		await expect(read("b.txt")).rejects.toThrow();
		expect(await read("mine.txt")).toBe("mine\n");

		const undo = makeCtx(dir, entries, { select: [0, RESTORE_CODE] });
		await commands.get("rewind")?.("", undo.ctx);
		expect(await read("b.txt")).toBe("new\n");
	});

	it("lists every file to delete and leaves the code and conversation alone on No", async () => {
		const { dir, exec, git, write, read } = await makeRepo();
		const sha = await capture(dir, exec);
		const entries = [userEntry("u1", "add files"), checkpointEntry(sha, "u1", "add files")];
		const { commands, handlers } = loadFactory(exec, entries);
		await git("config", "diff.relative", "true");
		const subdir = join(dir, "sub");
		await mkdir(subdir);
		const { ctx, confirmMessages, navigated } = makeCtx(subdir, entries, {
			select: [0, RESTORE_BOTH],
			confirm: [false],
		});
		await write("mine.txt", "mine\n");
		const call = { toolCallId: "t1", toolName: "bash", input: { command: "create files" } };
		await handlers.get("tool_call")?.({ type: "tool_call", ...call }, ctx);
		await write("sub/[draft].txt", "draft\n");
		await write("new.txt", "new\n");
		await handlers.get("tool_result")?.({ type: "tool_result", ...call, content: [], isError: false }, ctx);
		await git("add", "new.txt");
		await write("a.txt", "later\n");

		await commands.get("rewind")?.("", ctx);

		expect(confirmMessages).toHaveLength(1);
		expect(confirmMessages[0]).toContain("sub/[draft].txt");
		expect(confirmMessages[0]).toContain("new.txt");
		expect(confirmMessages[0]).not.toContain("mine.txt");
		expect(await read("new.txt")).toBe("new\n");
		expect(await read("sub/[draft].txt")).toBe("draft\n");
		expect(await read("a.txt")).toBe("later\n");
		expect(navigated).toEqual([]);
		expect(appendedSubjects(entries)).not.toContain("(before rewind)");
	});

	it("restores files on Yes and preserves the staged blobs and index bytes", async () => {
		const { dir, exec, git, write, read } = await makeRepo();
		const sha = await capture(dir, exec);
		const entries = [userEntry("u1", "edit files"), checkpointEntry(sha, "u1", "edit files")];
		const { commands, handlers } = loadFactory(exec, entries);
		const { ctx, confirmMessages } = makeCtx(dir, entries, { select: [0, RESTORE_CODE], confirm: [true] });
		await write("a.txt", "staged edit\n");
		await write("mine.txt", "staged addition\n");
		await git("add", "a.txt", "mine.txt");
		const call = { toolCallId: "t1", toolName: "bash", input: { command: "create file" } };
		await handlers.get("tool_call")?.({ type: "tool_call", ...call }, ctx);
		await write("agent.txt", "agent addition\n");
		await handlers.get("tool_result")?.({ type: "tool_result", ...call, content: [], isError: false }, ctx);
		await git("add", "agent.txt");
		await write("a.txt", "working edit\n");
		await write("mine.txt", "working addition\n");
		const index = join(dir, ".git", "index");
		const before = await readFile(index);

		await commands.get("rewind")?.("", ctx);

		expect(confirmMessages[0]).toContain("agent.txt");
		expect(await read("a.txt")).toBe("base\n");
		expect(await read("mine.txt")).toBe("working addition\n");
		await expect(read("agent.txt")).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(index)).toEqual(before);
		expect(await git("show", ":a.txt")).toBe("staged edit\n");
		expect(await git("show", ":mine.txt")).toBe("staged addition\n");
		expect(await git("show", ":agent.txt")).toBe("agent addition\n");
	});

	it.each([false, true])(
		"leaves a blocking ignored file alone, with safety capture failure %s",
		async (captureFails) => {
			const { dir, exec, write, read } = await makeRepo();
			await write(".gitignore", "config/private.txt\n");
			await write("config", "checkpoint config\n");
			const sha = await capture(dir, exec);
			const entries = [userEntry("u1", "edit files"), checkpointEntry(sha, "u1", "edit files")];
			const { commands } = loadFactory(captureFails ? failOnce(exec, "write-tree") : exec, entries);
			const { ctx, notices } = makeCtx(dir, entries, { select: [0, RESTORE_CODE], confirm: [true] });
			await rm(join(dir, "config"));
			await mkdir(join(dir, "config"));
			await write("config/private.txt", "private config\n");
			await write("a.txt", "later\n");

			await commands.get("rewind")?.("", ctx);

			expect(await read("config/private.txt")).toBe("private config\n");
			expect(await read("a.txt")).toBe("later\n");
			expect(notices.at(-1)?.type).toBe("error");
		},
	);

	it("Never mind leaves the tree and its saved checkpoints alone", async () => {
		const { dir, exec, git, write, read } = await makeRepo();
		await write("a.txt", "v1\n");
		const sha = await capture(dir, exec);
		const entries = [userEntry("u1", "make v1"), checkpointEntry(sha, "u1", "make v1")];
		await write("a.txt", "v2\n");

		const { commands } = loadFactory(exec, entries);
		const { ctx, navigated } = makeCtx(dir, entries, { select: [0, "Never mind"] });
		await commands.get("rewind")?.("", ctx);

		expect(await read("a.txt")).toBe("v2\n");
		expect(appendedSubjects(entries)).not.toContain("(before rewind)");
		expect(
			(await git("for-each-ref", "--format=%(objectname)", `refs/bluclawd/checkpoints/${SESSION}/`)).trim(),
		).toBe(sha);
		expect(navigated).toEqual([]);
	});

	it("says the code has not changed when the tree already matches the checkpoint", async () => {
		const { dir, exec, write } = await makeRepo();
		await write("a.txt", "v1\n");
		const sha = await capture(dir, exec);
		const entries = [userEntry("u1", "make v1"), checkpointEntry(sha, "u1", "make v1")];

		const { commands } = loadFactory(exec, entries);
		const { ctx, notices, selectCalls } = makeCtx(dir, entries, { select: [0, RESTORE_CODE] });
		await commands.get("rewind")?.("", ctx);

		expect(selectCalls[0]?.options).toEqual(["make v1 · No code changes"]);
		expect(selectCalls[1]?.title).toContain("The code has not changed (nothing will be restored).");
		expect(notices.at(-1)?.message).toContain("already matches");
		expect(appendedSubjects(entries)).not.toContain("(before rewind)");
	});

	it("aborts a code restore when the current files could not be checkpointed", async () => {
		const { dir, exec, write, read } = await makeRepo();
		await write("a.txt", "v1\n");
		const sha = await capture(dir, exec);
		const entries = [userEntry("u1", "make v1"), checkpointEntry(sha, "u1", "make v1")];
		await write("a.txt", "v2\n");

		const { commands } = loadFactory(failOnce(exec, "write-tree"), entries);
		const { ctx, confirmMessages, notices } = makeCtx(dir, entries, { select: [0, RESTORE_CODE] });
		await commands.get("rewind")?.("", ctx);
		expect(confirmMessages[0]).toContain("Restore anyway");
		expect(await read("a.txt")).toBe("v2\n");
		expect(notices.at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("aborted") });
		expect(appendedSubjects(entries)).not.toContain("(before rewind)");
	});

	it("restores without a safety checkpoint only on confirmation, preserving the index and later files", async () => {
		const { dir, exec, git, write, read } = await makeRepo();
		await write("a.txt", "v1\n");
		const sha = await capture(dir, exec);
		const entries = [userEntry("u1", "make v1"), checkpointEntry(sha, "u1", "make v1")];
		await write("a.txt", "staged\n");
		await git("add", "a.txt");
		await write("a.txt", "v2\n");
		await write("later.txt", "keep\n");
		const index = join(dir, ".git", "index");
		const before = await readFile(index);

		const { commands } = loadFactory(failOnce(exec, "write-tree"), entries);
		const { ctx, confirmMessages } = makeCtx(dir, entries, { select: [0, RESTORE_CODE], confirm: [true] });
		await commands.get("rewind")?.("", ctx);

		expect(confirmMessages[0]).toContain("Restore anyway");
		expect(await read("a.txt")).toBe("v1\n");
		expect(await read("later.txt")).toBe("keep\n");
		expect(await readFile(index)).toEqual(before);
		expect(appendedSubjects(entries)).not.toContain("(before rewind)");
	});

	it("Restore code and conversation keeps the safety net on the branch the conversation lands on", async () => {
		const { dir, exec, write, read } = await makeRepo();
		await write("a.txt", "v1\n");
		const sha = await capture(dir, exec);
		const entries = [userEntry("u1", "make v1"), checkpointEntry(sha, "u1", "make v1"), userEntry("u2", "make v2")];
		await write("a.txt", "v2\n");

		const { commands } = loadFactory(exec, entries);
		const { ctx, navigated } = makeCtx(dir, entries, { select: [1, RESTORE_BOTH] });
		const oldLeaf = "u2";
		// pi moves the leaf to the parent of the user message, leaving the later entries off-branch.
		(ctx as unknown as { navigateTree: (id: string) => Promise<{ cancelled: boolean }> }).navigateTree = async (
			id: string,
		) => {
			navigated.push(id);
			entries.splice(entries.findIndex((e) => e.id === id));
			return { cancelled: false };
		};
		await commands.get("rewind")?.("", ctx);

		expect(navigated).toEqual(["u1"]);
		expect(await read("a.txt")).toBe("v1\n");
		const safety = checkpointsNewestFirst(entries).find((c) => c.subject === "(before rewind)");
		expect(safety?.turnEntryId).toBe(oldLeaf);
		expect(await restoreCheckpoint(dir, exec, safety?.sha ?? "", await capture(dir, exec))).toBe(true);
		expect(await read("a.txt")).toBe("v2\n");
	});

	it("Restore conversation leaves the files alone", async () => {
		const { dir, exec, write, read } = await makeRepo();
		await write("a.txt", "v1\n");
		const sha = await capture(dir, exec);
		const entries = [userEntry("u1", "make v1"), checkpointEntry(sha, "u1", "make v1")];
		await write("a.txt", "v2\n");

		const { commands } = loadFactory(exec, entries);
		const { ctx, navigated } = makeCtx(dir, entries, { select: [0, RESTORE_TALK] });
		await commands.get("rewind")?.("", ctx);

		expect(navigated).toEqual(["u1"]);
		expect(await read("a.txt")).toBe("v2\n");
		expect(appendedSubjects(entries)).not.toContain("(before rewind)");
	});
});

describe("session_before_fork", () => {
	it("restores the OLDEST checkpoint of the forked turn and takes a safety net first", async () => {
		const { dir, exec, write, read } = await makeRepo();
		await write("a.txt", "before-prompt\n");
		const older = await capture(dir, exec);
		await write("a.txt", "mid-prompt\n");
		const newer = await capture(dir, exec);
		const entries = [
			userEntry("u1", "long prompt"),
			checkpointEntry(older, "u1", "long prompt"),
			checkpointEntry(newer, "u1", "long prompt"),
		];
		await write("a.txt", "after-prompt\n");

		const { handlers } = loadFactory(exec, entries);
		const { ctx, notices, confirmMessages } = makeCtx(dir, entries, { confirm: [true] });
		await handlers.get("session_before_fork")?.(
			{ type: "session_before_fork", entryId: "u1", position: "before" },
			ctx,
		);

		expect(confirmMessages).toHaveLength(1);
		expect(confirmMessages[0]).toContain("fork point");
		expect(confirmMessages[0]).toContain("a.txt");
		expect(await read("a.txt")).toBe("before-prompt\n");
		expect(appendedSubjects(entries)).toContain("(before fork)");
		expect(notices.at(-1)?.message).toContain("restored");
	});

	it("does nothing when the user keeps the current code", async () => {
		const { dir, exec, write, read } = await makeRepo();
		await write("a.txt", "v1\n");
		const sha = await capture(dir, exec);
		const entries = [userEntry("u1", "p"), checkpointEntry(sha, "u1", "p")];
		await write("a.txt", "v2\n");

		const { handlers } = loadFactory(exec, entries);
		const { ctx } = makeCtx(dir, entries, { confirm: [false] });
		await handlers.get("session_before_fork")?.(
			{ type: "session_before_fork", entryId: "u1", position: "before" },
			ctx,
		);

		expect(await read("a.txt")).toBe("v2\n");
		expect(appendedSubjects(entries)).not.toContain("(before fork)");
	});
});

describe("message_end capture", () => {
	it("holds tool calls until the prompt's checkpoint has captured the working tree", async () => {
		const { dir, exec, git, write } = await makeRepo();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let capturing = false;
		const delayed: Exec = async (command, args, options) => {
			if (args.includes("add")) {
				capturing = true;
				await gate;
			}
			return exec(command, args, options);
		};
		const entries: SessionEntry[] = [];
		const { handlers } = loadFactory(delayed, entries);
		const { ctx } = makeCtx(dir, entries);
		const prompt = userEntry("u1", "change a.txt");
		await handlers.get("message_end")?.({ message: (prompt as SessionMessageEntry).message }, ctx);
		entries.push(prompt);
		await waitFor(() => capturing);

		let toolStarted = false;
		const pending = handlers
			.get("tool_call")?.({ toolName: "edit", toolCallId: "e1" }, ctx)
			.then(async () => {
				toolStarted = true;
				await write("a.txt", "after tool write\n");
			});
		try {
			await Promise.resolve();
			expect(toolStarted).toBe(false);
		} finally {
			release();
			await pending;
			await waitFor(() => checkpointsNewestFirst(entries).length > 0);
		}
		const [checkpoint] = checkpointsNewestFirst(entries);
		expect(await git("show", `${checkpoint.sha}:a.txt`)).toBe("base\n");
	});

	async function promptWithStuckCapture(tools: unknown[] = []) {
		const { dir, exec, write } = await makeRepo();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let capturing = false;
		const execs: string[][] = [];
		const delayed: Exec = async (command, args, options) => {
			execs.push(args);
			if (args.includes("add")) {
				capturing = true;
				await gate;
			}
			return exec(command, args, options);
		};
		const entries: SessionEntry[] = [];
		const { handlers } = loadFactory(delayed, entries, tools);
		const { ctx } = makeCtx(dir, entries);
		const prompt = userEntry("u1", "look around");
		await handlers.get("message_end")?.({ message: (prompt as SessionMessageEntry).message }, ctx);
		entries.push(prompt);
		await waitFor(() => capturing);
		const toolCall = (toolName: string) => {
			const call = { started: false, done: Promise.resolve() };
			call.done = Promise.resolve(
				handlers.get("tool_call")?.({ type: "tool_call", toolName, toolCallId: toolName, input: {} }, ctx),
			).then(() => {
				call.started = true;
			});
			return call;
		};
		const finishCapture = async () => {
			release();
			await waitFor(() => checkpointsNewestFirst(entries).length > 0);
		};
		return { ctx, handlers, entries, execs, write, toolCall, finishCapture };
	}

	it.each(["read", "websearch"])(
		"lets a read-only tool (%s) run while the prompt's checkpoint is still capturing",
		async (toolName) => {
			const { toolCall, finishCapture } = await promptWithStuckCapture([
				{ name: "websearch", annotations: { readOnlyHint: true } },
			]);
			try {
				const call = toolCall(toolName);
				await waitFor(() => call.started);
			} finally {
				await finishCapture();
			}
		},
	);

	it("holds edit, unknown tools and tools not marked read-only until the capture is done", async () => {
		const { toolCall, finishCapture } = await promptWithStuckCapture([
			{ name: "deploy", annotations: { readOnlyHint: false } },
		]);
		const calls = ["edit", "mystery", "deploy"].map(toolCall);
		try {
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(calls.map((call) => call.started)).toEqual([false, false, false]);
		} finally {
			await finishCapture();
		}
		await Promise.all(calls.map((call) => call.done));
	});

	it("lists a creating tool's untracked files while the capture is pending, holds the tool, and records what it creates", async () => {
		const { ctx, handlers, entries, execs, write, toolCall, finishCapture } = await promptWithStuckCapture();
		await write("before.txt", "x\n");
		const bash = toolCall("bash");
		try {
			await waitFor(() => execs.some((args) => args.includes("ls-files") && args.includes("--others")));
			expect(bash.started).toBe(false);
		} finally {
			await finishCapture();
		}
		await bash.done;
		await write("created.txt", "x\n");
		await handlers.get("tool_result")?.(
			{ type: "tool_result", toolName: "bash", toolCallId: "bash", input: {}, content: [], isError: false },
			ctx,
		);
		expect([...agentCreatedFiles(entries)]).toEqual(["created.txt"]);
	});

	it("releases tool calls and warns when checkpoint capture fails", async () => {
		const { dir, exec } = await makeRepo();
		const entries: SessionEntry[] = [];
		const { handlers } = loadFactory(failOnce(exec, "write-tree"), entries);
		const { ctx, notices } = makeCtx(dir, entries);
		const prompt = userEntry("u1", "change a.txt");
		await handlers.get("message_end")?.({ message: (prompt as SessionMessageEntry).message }, ctx);
		entries.push(prompt);

		await handlers.get("tool_call")?.({ toolName: "edit", toolCallId: "e1" }, ctx);

		expect(checkpointsNewestFirst(entries)).toEqual([]);
		expect(notices.some((notice) => notice.message.includes("Checkpoint capture failed"))).toBe(true);
	});

	it("checkpoints a user message, labeled by that message even when a later one lands first", async () => {
		// pi persists a message only after extensions see its message_end, so the
		// entry appears while the capture's git calls are in flight, and a
		// steering message may follow it.
		const { dir, exec } = await makeRepo();
		const entries: SessionEntry[] = [userEntry("u0", "previous prompt")];
		const { handlers } = loadFactory(exec, entries);
		const { ctx } = makeCtx(dir, entries);
		const prompt = userEntry("u1", "the prompt");
		const { message } = prompt as unknown as { message: unknown };

		const pending = handlers.get("message_end")?.({ type: "message_end", message }, ctx);
		entries.push(prompt, userEntry("u2", "a steer that landed later"));
		await pending;
		await waitFor(() => checkpointsNewestFirst(entries).length > 0);

		const [checkpoint] = checkpointsNewestFirst(entries);
		expect(checkpoint).toMatchObject({ turnEntryId: "u1", subject: "the prompt" });
	});

	it("records the files a write or bash call creates, not ones that were already there", async () => {
		const { dir, exec, write } = await makeRepo();
		await mkdir(join(dir, "sub"));
		await write("already.txt", "x\n");
		const entries: SessionEntry[] = [];
		const { handlers } = loadFactory(exec, entries);
		const { ctx } = makeCtx(join(dir, "sub"), entries);

		for (const [toolName, file] of [
			["write", "sub/w.txt"],
			["bash", "b.txt"],
			["read", "r.txt"],
		] as const) {
			const call = { toolCallId: toolName, toolName, input: {} };
			await handlers.get("tool_call")?.({ type: "tool_call", ...call }, ctx);
			await write(file, "x\n");
			await handlers.get("tool_result")?.({ type: "tool_result", ...call, content: [], isError: false }, ctx);
		}

		expect([...agentCreatedFiles(entries)].sort()).toEqual(["b.txt", "sub/w.txt"]);
	});

	it("does not checkpoint on turns or on other messages", async () => {
		const { dir, exec } = await makeRepo();
		let calls = 0;
		const counting: Exec = (command, args, options) => {
			calls++;
			return exec(command, args, options);
		};
		const { handlers } = loadFactory(counting, []);
		const { ctx } = makeCtx(dir, []);

		expect(handlers.has("turn_start")).toBe(false);
		await handlers.get("message_end")?.(
			{ type: "message_end", message: { role: "assistant", content: [], timestamp: Date.now() } },
			ctx,
		);
		expect(calls).toBe(0);
	});
});
