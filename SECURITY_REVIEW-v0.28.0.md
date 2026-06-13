# Security Review: Nico upstream `pi-subagents` v0.28.0

Date: 2026-06-13
Base: `v0.28.0` (`ff6f6c1`, Nico upstream latest published tag)
Reviewer focus: re-check the issues previously patched in `ryanh-ai/pi-subagents` before carrying patches forward.

## Summary

The clean upstream `v0.28.0` branch still appears to need the two hardening changes from our fork plus one compatibility fix:

1. **HIGH:** untrusted `output` parameters can resolve to arbitrary absolute filesystem paths and later be written by the subagent result persistence path.
2. **HIGH/MEDIUM:** parallel task agent names are used as path segments without sanitization, allowing path traversal if an attacker can introduce or select an agent with `../` path characters.
3. **COMPAT / POLICY:** extension-provided tool names such as `web_search` are included in the CLI `--tools` allowlist before/independent of extension registration. This can break pidot agents and weakens the intended distinction between core CLI tools and extension tools.

Recommendation: fork from Nico `v0.28.0`, then apply a small patch set for the above, with unit/integration tests. Keep the patch separate from the upstream import commit so it is easy to upstream or drop later.

## Previously patched items

Original fork-only commits reviewed:

- `ac12e0e fix(security): path traversal via agent name and absolute output paths`
- `2a19f10 Fix extension tool availability in subagent sync/async runs`

## Findings

### 1. Arbitrary absolute output path write

Severity: **High** if subagent tool parameters or chain definitions are influenced by prompt/project content; otherwise **Medium** for trusted local configs.

Relevant upstream code:

- `src/runs/shared/single-output.ts:21-32`
  - `resolveSingleOutputPath()` returns absolute `output` paths unchanged.
- `src/runs/shared/single-output.ts:87-95`
  - `persistSingleOutput()` creates parent directories and writes `fullOutput` to `outputPath`.
- Call sites pass user/tool-provided output through without an allowed-root policy:
  - `src/runs/foreground/subagent-executor.ts:1513`
  - `src/runs/foreground/subagent-executor.ts:1535`
  - `src/runs/foreground/subagent-executor.ts:1828`
  - `src/runs/foreground/subagent-executor.ts:2083`
  - `src/runs/background/async-execution.ts:337`
  - `src/runs/background/async-execution.ts:657`

Risk:

A malicious or injected subagent call can request e.g. `output: "/Users/alice/.ssh/config"` or another sensitive path. If the run succeeds, the package may create directories and write assistant output there. This is an arbitrary file write constrained by OS permissions.

Suggested patch:

- Extend `resolveSingleOutputPath()` with optional `allowedRoots`.
- Use a robust containment check based on `path.relative()`, not string prefix matching.
- At tool-call/runtime call sites, allow paths under:
  - parent context cwd;
  - `os.tmpdir()` for intentionally temporary chain/worktree artifacts.
- Do **not** add task/request `cwd` as an allowed root when it is outside the parent context cwd or temp root; otherwise `{ cwd: "/", output: "/etc/passwd" }` reopens the arbitrary-write issue.
- Revalidate the resolved output path immediately before final read/write so a child cannot swap an output directory to a symlink after initial validation.
- Preserve existing behavior for trusted static agent config only if needed, but do not let LLM/tool-call params write arbitrary absolute paths.

Suggested tests:

- Reject `/etc/passwd` or a sibling-prefix path when allowed root is `/repo`.
- Allow absolute paths inside `cwd` and `os.tmpdir()`.
- Verify foreground and async call sites surface a validation error rather than writing.

### 2. Parallel agent name path traversal in output directories

Severity: **High** if project/user agent definitions or chain definitions may be attacker-controlled; otherwise **Medium**.

Relevant upstream code:

- `src/shared/settings.ts:377-379`
  - builds `subdir` with raw `task.agent`:
    - `path.join(`parallel-${stepIndex}`, `${taskIndex}-${task.agent}`)`
- `src/shared/settings.ts:433-441`
  - `createParallelDirs()` builds directories with raw `agentNames[i]`:
    - `path.join(chainDir, `parallel-${stepIndex}`, `${i}-${agentNames[i]}`)`

Risk:

If an agent name contains path separators or traversal segments, output paths and directories can escape the intended `chainDir` namespace. Example: an agent name like `../../evil` can produce a subpath containing `..` segments.

Mitigating context:

Agent names are normally known local configs, but project agents are part of the repo/workspace trust boundary and can be influenced by checked-out code. The fix is small and low-risk.

Suggested patch:

- Introduce `sanitizeParallelAgentSegment(agentName)` that replaces anything outside `[A-Za-z0-9_.-]` with `_`, falling back to `agent` for empty results.
- Use it in both `resolveParallelBehaviors()` and `createParallelDirs()`.

Suggested tests:

- `resolveParallelBehaviors([{ agent: "../../evil", output: "result.md" }], ...)` produces `parallel-0/0-.._.._evil/result.md`.
- `createParallelDirs(..., ["../../evil"])` creates a contained directory and does not create a sibling/parent escape.

### 3. Extension tool names passed through CLI `--tools`

Severity: **Operational compatibility / policy correctness**. It can become security-relevant if tool allowlisting semantics drift, but the immediate issue is broken subagent runs for extension tools.

Relevant upstream code:

- `src/runs/shared/pi-args.ts:100-115`
  - treats every non-path/non-`.ts`/`.js` entry as a builtin tool and passes it to `--tools`.
- `src/runs/shared/pi-args.ts:118-129`
  - extensions are registered separately after the `--tools` argument is built.

Pidot examples affected:

- `pidot/agents/researcher.md:4-5`
  - `tools: read, bash, write, web_search, fetch_content, get_search_content`
  - `extensions: .../pi-web-access/index.ts, .../pi-guardrails/src/index.ts`
- `pidot/agents/context-builder.md:4`
  - `tools: read, grep, find, ls, bash, web_search`

Risk:

`web_search`, `fetch_content`, and `get_search_content` are extension-provided. Passing them through `--tools` can cause child Pi invocations to reject them as unknown depending on registration/validation order. The fork patch kept core tools in `--tools` and allowed extension tools to become available via `--extension`.

Suggested patch:

- Maintain a conservative CLI core-tool allowlist for `--tools` (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `mcp`, `todo`, `subagent`, `subagent_status`, `intercom`, `contact_supervisor`).
- Keep MCP direct tools appended to `--tools` after resolving through `resolveMcpDirectToolNames()`.
- Do not include unknown extension tool names in `--tools`; ensure extension paths are still passed through `--extension`.

Suggested tests:

- `tools: ["read", "bash", "web_search", "fetch_content"]` yields `--tools read,bash`.
- Direct MCP tools still append generated MCP names.
- Fanout authorization remains tied only to exact declared `subagent`, not MCP/extension tool names.

## Quick review of adjacent surfaces

These areas looked already intentionally hardened in upstream `v0.28.0` during this focused pass:

- Worktree setup hooks reject bare command names and validate synthetic paths before removal/capture.
- Intercom target names are sanitized before building session targets.
- Nested event/control routes use capability tokens and scoped route resolution.
- Direct MCP tool names are resolved from known MCP config/cache rather than blindly accepting arbitrary user strings.

This was not a full audit of all package-management or MCP code paths.

## Recommended branch plan

1. Keep a clean branch at Nico `v0.28.0` for review: `review/upstream-v0.28.0-security`.
2. Create an implementation branch from `v0.28.0`, e.g. `sync/upstream-v0.28.0-patched`.
3. Apply the small patch set for findings 1-3.
4. Cherry-pick upstream-main-only fix `efa7120` (`fix: return final assistant text part`) if we want the latest code behavior beyond published `v0.28.0`.
5. Run:
   - `npm run test:unit`
   - `npm run test:integration`
   - smoke test pidot `researcher`/`context-builder` agents with extension tools.

## Implementation status

Implemented on branch `sync/upstream-v0.28.0-patched`:

- forked from Nico `v0.28.0`;
- cherry-picked `efa7120` from Nico `upstream/main`;
- applied output-path allowed-root validation at foreground single/parallel, foreground chain, and async call sites;
- limited runtime output roots to parent context cwd plus `os.tmpdir()` so untrusted absolute `cwd` does not widen write access;
- hardened output-path containment against symlink escapes for existing paths and symlinked parents, and revalidates before final output read/write;
- sanitized parallel agent path segments;
- filtered extension-provided tool names out of CLI `--tools` while preserving core and direct-MCP tool allowlisting;
- added targeted tests for these cases.
