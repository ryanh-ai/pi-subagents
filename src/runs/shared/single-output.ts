import * as fs from "node:fs";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import type { OutputMode, SavedOutputReference } from "../../shared/types.ts";
import { hasMutationToolCapability } from "./completion-guard.ts";

export interface SingleOutputSnapshot {
	exists: boolean;
	mtimeMs?: number;
	size?: number;
}

/**
 * Content the child itself sent to the configured output path, taken from its
 * last `write` tool call whose tool result reports success. Unlike reading the
 * path from disk, this cannot be polluted by a sibling run writing the same
 * path (#420); requiring the successful tool result keeps failed, cancelled,
 * or unanswered write calls from counting as authored output. Returns
 * undefined when no such write exists (e.g. bash or edit-based construction),
 * in which case callers must not assume file authorship.
 */
export function extractChildWrittenOutput(
	messages: Message[] | undefined,
	outputPath: string | undefined,
	cwd?: string,
): string | undefined {
	if (!messages?.length || !outputPath) return undefined;
	const resolvedTarget = path.resolve(cwd ?? ".", outputPath);
	const comparableTarget = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
	const successfulCallIds = new Set<string>();
	for (const message of messages) {
		if (message.role === "toolResult" && message.isError === false && typeof message.toolCallId === "string") {
			successfulCallIds.add(message.toolCallId);
		}
	}
	let content: string | undefined;
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const part of message.content) {
			if (part.type !== "toolCall" || part.name !== "write" || !successfulCallIds.has(part.id)) continue;
			const args = typeof part.arguments === "object" && part.arguments !== null && !Array.isArray(part.arguments)
				? part.arguments as Record<string, unknown>
				: {};
			if (typeof args.path !== "string" || typeof args.content !== "string") continue;
			const resolvedWritePath = path.resolve(cwd ?? ".", args.path);
			const comparableWritePath = process.platform === "win32" ? resolvedWritePath.toLowerCase() : resolvedWritePath;
			if (comparableWritePath !== comparableTarget) continue;
			content = args.content;
		}
	}
	return content;
}

export function normalizeSingleOutputOverride(
	output: string | boolean | undefined,
	defaultOutput: string | undefined,
): string | false | undefined {
	if (output === false || output === "false") return false;
	if (output === true || output === "true") return defaultOutput;
	if (typeof output === "string" && output.length > 0) return output;
	return undefined;
}

export function resolveSingleOutputPath(
	output: string | boolean | undefined,
	runtimeCwd: string,
	requestedCwd?: string,
	relativeBaseDir?: string,
	allowedRoots?: string[],
): string | undefined {
	if (typeof output !== "string" || !output || output === "false" || output === "true") return undefined;
	const baseCwd = requestedCwd
		? (path.isAbsolute(requestedCwd) ? requestedCwd : path.resolve(runtimeCwd, requestedCwd))
		: runtimeCwd;
	const resolved = path.isAbsolute(output) ? path.resolve(output) : path.resolve(relativeBaseDir ?? baseCwd, output);
	const effectiveRoots = [...(allowedRoots ?? []), ...(relativeBaseDir ? [relativeBaseDir] : [])];
	if (effectiveRoots.length > 0 && !isOutputPathSafe(resolved, effectiveRoots)) {
		throw new Error(`Output path "${resolved}" is outside allowed directories. Allowed roots: ${effectiveRoots.map((root) => path.resolve(root)).join(", ")}`);
	}
	return resolved;
}

function containsPath(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function realpathIfExists(candidate: string): string | undefined {
	try {
		return fs.realpathSync(candidate);
	} catch {
		return undefined;
	}
}

function openedDescriptorPath(fd: number): string | undefined {
	for (const prefix of ["/proc/self/fd", "/dev/fd"]) {
		const resolved = realpathIfExists(path.join(prefix, String(fd)));
		if (resolved) return resolved.replace(/ \(deleted\)$/, "");
	}
	return undefined;
}

function validateOpenedDescriptor(fd: number, allowedRoots: string[] | undefined, expectedPath?: string): string | undefined {
	let stat: fs.Stats;
	try {
		stat = fs.fstatSync(fd);
	} catch (error) {
		return `Failed to inspect output file descriptor: ${error instanceof Error ? error.message : String(error)}`;
	}
	if (!stat.isFile()) return "Refusing output file descriptor that is not a regular file.";
	if (stat.nlink !== 1) return `Refusing output file descriptor with unsafe hard-link count: ${stat.nlink}.`;
	if (!allowedRoots?.length) return undefined;
	const openedPath = openedDescriptorPath(fd);
	if (openedPath && isOutputPathSafe(openedPath, allowedRoots)) return undefined;
	if (!openedPath && expectedPath && isOutputPathSafe(expectedPath, allowedRoots)) {
		try {
			const pathStat = fs.lstatSync(expectedPath);
			if (!pathStat.isSymbolicLink() && pathStat.isFile() && pathStat.dev === stat.dev && pathStat.ino === stat.ino) return undefined;
		} catch {
			// Fall through to the fail-closed error below.
		}
	}
	return `Refusing output file descriptor outside allowed directories. Allowed roots: ${allowedRoots.map((root) => path.resolve(root)).join(", ")}`;
}

function canonicalizeOutputCandidate(resolvedAbsPath: string): string | undefined {
	const resolved = path.resolve(resolvedAbsPath);
	const existingTarget = realpathIfExists(resolved);
	if (existingTarget) return existingTarget;
	let existingParent = path.dirname(resolved);
	while (!fs.existsSync(existingParent)) {
		const next = path.dirname(existingParent);
		if (next === existingParent) return undefined;
		existingParent = next;
	}
	const realParent = realpathIfExists(existingParent);
	return realParent ? path.resolve(realParent, path.relative(existingParent, resolved)) : undefined;
}

export function isOutputPathSafe(resolvedAbsPath: string, allowedRoots: string[]): boolean {
	const candidate = canonicalizeOutputCandidate(resolvedAbsPath);
	if (!candidate) return false;
	return allowedRoots.some((root) => containsPath(realpathIfExists(path.resolve(root)) ?? path.resolve(root), candidate));
}

interface OutputInstructionCapabilities {
	tools?: string[];
	mcpDirectTools?: string[];
}

function formatOutputPathInstruction(outputPath: string, capabilities?: OutputInstructionCapabilities): string {
	const delivery = !capabilities || hasMutationToolCapability(capabilities.tools, capabilities.mcpDirectTools)
		? `Write your findings to exactly this path: ${outputPath}`
		: [
			"Return the complete artifact in your final response.",
			`The runtime will persist it to exactly this path: ${outputPath}`,
			"Do not call contact_supervisor merely because no write-capable tool is available.",
		].join("\n");
	return [
		delivery,
		"This path is authoritative for this run.",
		"Ignore any other output filename or output path mentioned elsewhere, including output destinations in the base agent prompt, system prompt, or task instructions.",
	].join("\n");
}

export function injectSingleOutputInstruction(task: string, outputPath: string | undefined, capabilities?: OutputInstructionCapabilities): string {
	if (!outputPath) return task;
	return `${task}\n\n---\n**Output:**\n${formatOutputPathInstruction(outputPath, capabilities)}`;
}

export function injectOutputPathSystemPrompt(systemPrompt: string, outputPath: string | undefined, capabilities?: OutputInstructionCapabilities): string {
	if (!outputPath) return systemPrompt;
	const instruction = `Runtime output path override:\n${formatOutputPathInstruction(outputPath, capabilities)}`;
	return systemPrompt ? `${systemPrompt}\n\n${instruction}` : instruction;
}

function countLines(text: string): number {
	if (!text) return 0;
	const newlineMatches = text.match(/\r\n|\r|\n/g);
	return (newlineMatches?.length ?? 0) + (/[\r\n]$/.test(text) ? 0 : 1);
}

function formatByteSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let unitIndex = 0;
	while (value >= 1024 && unitIndex < units.length - 1) {
		value /= 1024;
		unitIndex++;
	}
	return `${value.toFixed(1)} ${units[unitIndex]}`;
}

export function formatSavedOutputReference(savedPath: string, fullOutput: string): SavedOutputReference {
	const absolutePath = path.resolve(savedPath);
	const bytes = Buffer.byteLength(fullOutput, "utf-8");
	const lines = countLines(fullOutput);
	return {
		path: absolutePath,
		bytes,
		lines,
		message: `Output saved to: ${absolutePath} (${formatByteSize(bytes)}, ${lines} ${lines === 1 ? "line" : "lines"}). Read this file if needed.`,
	};
}

export function validateFileOnlyOutputMode(outputMode: OutputMode | undefined, outputPath: string | undefined, context: string): string | undefined {
	if (outputMode === "file-only" && !outputPath) {
		return `${context} sets outputMode: "file-only" but does not configure an output file. Set output to a path or use outputMode: "inline".`;
	}
	return undefined;
}

export function captureSingleOutputSnapshot(outputPath: string | undefined): SingleOutputSnapshot | undefined {
	if (!outputPath) return undefined;
	try {
		const stat = fs.statSync(outputPath);
		return { exists: true, mtimeMs: stat.mtimeMs, size: stat.size };
	} catch {
		// The snapshot is advisory; resolveSingleOutput reports concrete read/write failures.
		return { exists: false };
	}
}

function persistSingleOutput(
	outputPath: string | undefined,
	fullOutput: string,
	allowedRoots?: string[],
): { savedPath?: string; error?: string } {
	if (!outputPath) return {};
	const initialValidation = validateAllowedOutputPath(outputPath, allowedRoots);
	if (initialValidation) return { error: initialValidation };
	try {
		fs.mkdirSync(path.dirname(outputPath), { recursive: true });
		const postMkdirValidation = validateAllowedOutputPath(outputPath, allowedRoots);
		if (postMkdirValidation) return { error: postMkdirValidation };
		const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
		let fd: number;
		try {
			fd = fs.openSync(outputPath, fs.constants.O_WRONLY | noFollow);
		} catch (error) {
			const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
			if (code !== "ENOENT") throw error;
			fd = fs.openSync(outputPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
		}
		try {
			const descriptorValidation = validateOpenedDescriptor(fd, allowedRoots, outputPath);
			if (descriptorValidation) return { error: descriptorValidation };
			fs.ftruncateSync(fd, 0);
			fs.writeFileSync(fd, fullOutput, "utf-8");
		} finally {
			fs.closeSync(fd);
		}
		return { savedPath: outputPath };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

export function resolveSingleOutput(
	outputPath: string | undefined,
	fallbackOutput: string,
	beforeRun: SingleOutputSnapshot | undefined,
	allowedRoots?: string[],
): { fullOutput: string; savedPath?: string; saveError?: string } {
	if (!outputPath) return { fullOutput: fallbackOutput };
	const validationError = validateAllowedOutputPath(outputPath, allowedRoots);
	if (validationError) return { fullOutput: fallbackOutput, saveError: validationError };

	let changedSinceStart = false;
	try {
		const stat = fs.statSync(outputPath);
		changedSinceStart = !beforeRun?.exists
			|| stat.mtimeMs !== beforeRun.mtimeMs
			|| stat.size !== beforeRun.size;
	} catch (error) {
		const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
		if (code !== "ENOENT" && code !== "ENOTDIR") {
			return {
				fullOutput: fallbackOutput,
				saveError: `Failed to inspect output file: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	if (changedSinceStart) {
		try {
			const readValidationError = validateAllowedOutputPath(outputPath, allowedRoots);
			if (readValidationError) return { fullOutput: fallbackOutput, saveError: readValidationError };
			const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
			const fd = fs.openSync(outputPath, fs.constants.O_RDONLY | noFollow);
			try {
				const descriptorValidation = validateOpenedDescriptor(fd, allowedRoots, outputPath);
				if (descriptorValidation) return { fullOutput: fallbackOutput, saveError: descriptorValidation };
				return { fullOutput: fs.readFileSync(fd, "utf-8"), savedPath: outputPath };
			} finally {
				fs.closeSync(fd);
			}
		} catch (error) {
			return {
				fullOutput: fallbackOutput,
				saveError: `Failed to read changed output file: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	const save = persistSingleOutput(outputPath, fallbackOutput, allowedRoots);
	if (save.savedPath) return { fullOutput: fallbackOutput, savedPath: save.savedPath };
	return { fullOutput: fallbackOutput, saveError: save.error };
}

function validateAllowedOutputPath(outputPath: string, allowedRoots: string[] | undefined): string | undefined {
	if (!allowedRoots?.length || isOutputPathSafe(outputPath, allowedRoots)) return undefined;
	return `Refusing to access output path outside allowed directories: ${path.resolve(outputPath)}. Allowed roots: ${allowedRoots.map((root) => path.resolve(root)).join(", ")}`;
}

export function finalizeSingleOutput(params: {
	fullOutput: string;
	truncatedOutput?: string;
	outputPath?: string;
	outputMode?: OutputMode;
	exitCode: number;
	savedPath?: string;
	outputReference?: SavedOutputReference;
	saveError?: string;
}): { displayOutput: string; savedPath?: string; outputReference?: SavedOutputReference; saveError?: string } {
	let displayOutput = params.truncatedOutput || params.fullOutput;
	if (params.exitCode === 0 && params.savedPath) {
		const outputReference = params.outputReference ?? formatSavedOutputReference(params.savedPath, params.fullOutput);
		if (params.outputMode === "file-only") {
			return { displayOutput: outputReference.message, savedPath: params.savedPath, outputReference };
		}
		displayOutput += `\n\n${outputReference.message}`;
		return { displayOutput, savedPath: params.savedPath, outputReference };
	}
	if (params.exitCode === 0 && params.saveError && params.outputPath) {
		displayOutput += `\n\nOutput file error: ${params.outputPath}\n${params.saveError}`;
		return { displayOutput, saveError: params.saveError };
	}
	return { displayOutput };
}
