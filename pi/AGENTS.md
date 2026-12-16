# Delta for Pi

`@zed-industries/delta-pi` (v2) is a ground-up rewrite built around a harness-agnostic TypeScript `core/` designed to be shared with Claude Code later, with thin harness adapters (`pi/`, and Claude Code later) handling I/O, UI, and session locks.

## Non-negotiables (why v2 exists)

- **Never block the user's session:** Sync failures, Delta restarts, slow CLI calls, unhealthy checkouts, or active shares must never drop prompts. Harness hooks fail open.
- **Unconditional pause:** Pausing must succeed from every active state, cancel in-flight ops cleanly, and leave mounted folders intact on disk.
- **Eventual automatic recovery:** Transient and self-healable failures (network drops, Delta restarts/updates, stopped mounts) recover on their own without waiting for a prompt or manual command.
- **Strict sequence integrity:** Producer sequences are strictly monotonic, reconciled deterministically from the harness's durable session history, never reset, and never lost or duplicated across crashes or concurrent processes.
- **Conversation completeness:** After sync converges, every eligible conversation entry must be represented in Delta, not merely acknowledged by the recording protocol. Any deliberate exclusion must have an explicit, verifiable reason.
- **Single org-policy gate:** Every checkout attachment path enforces `.delta/settings.json` organization matching through one chokepoint.
- **Low state cardinality:** Model phases with hierarchical discriminated unions instead of flat optional flags or parallel booleans so illegal combinations are unrepresentable.

If investigating a class of bug surfaces a new non-negotiable, suggest adding it here and ask the user first.

## Architecture & coding conventions

- **Fewer concepts, fewer jumps, less state.** Earn every abstraction, type, helper, state, and dependency through present use; collapse types that only rename or mirror an existing shape, and prefer standard/platform primitives over local re-implementations.
- **Plain names matched to generality.** Name things for what they are (no `Machine`, `Domain*`, or legacy `Binding`). Name single-purpose events and helpers for their concrete use. Split functions when a mode argument hides distinct paths.
- **Synchronous transitions, effects as data.** Core classes own encapsulated mutable `#state` (exposed via `get state(): Readonly<State>`), mutate in place inside `step(event)`, prefer `null` over adding/deleting keys, and return `{ effects, notices }`. Inject dependencies like `Clock` at construction. Core decides what to start, cancel, and retry.
- **Adapters own I/O.** Run effects and own their handles. Pass the hook's context through instead of caching it. Only guard against races the host actually allows. Keep persistence and shutdown at the runtime boundary unless domain state depends on them.
- **Discriminated unions use `tag`.** Use `switch (x.tag)` (without `default:`) when branching across multiple variants so ESLint catches missing cases; single-variant early guards can stay `if`.
- **Branded IDs.** Brand distinct identifiers (`core/ids.ts`) with a private `unique symbol` so they cannot be mixed up.
- **Uniform async completions.** Complete async ops with one `*_result` event carrying `Result<T, E>` and a monotonic `opId` to discard stale completions.
- **Errors.** Return `Result` for failures callers are expected to handle. Don't throw from state transitions. Catch unexpected exceptions at the command or hook boundary so the user can keep working.
- **Persistence.** Use async disk I/O. Coalesce saves when only the latest snapshot matters, and flush it on shutdown.
- **No pre-release compatibility paths.** Until Pi v2 ships, read and write only the current saved-state format and require the current recording contract. Don't add migrations, legacy readers, CLI semver checks, or fallback commands for older builds. Required Delta changes can ship before the plugin. Invalid saves still get the normal restore warning and are left untouched. Remove this rule as part of the first v2 release.
- **Top-down file order & spacing.** Lead with the module's main concept, then show the types and helpers it uses. Keep short exit guards inline; brace branches that do work. Use blank lines between `switch` cases, after guards, and between distinct steps.
- **Minimal comments.** Comment only non-obvious constraints (protocol, safety, platform quirks); skip comments that restate code or implementation details.

## Testing & checks

- **Test through public seams.** Never add production APIs or defensive cloning solely for tests; let tests clone (`structuredClone(session.state)`) when capturing `before` snapshots.
- **Prefer `fast-check` invariants over overlapping examples.** Assert per-step invariants and quiescence recovery after transient faults heal. Infer action union types directly from arbitraries (`fc.record({ tag: fc.constant(...) })`), and fuzz realistic failure/time regimes (stale async results, transient vs permanent errors, crash/restart from JSON, and same-ms to multi-hour sleep clock jumps).
- **Test real workflows.** Drive real Pi commands and UI against the real Delta CLI with isolated mock auth and a faux model. Assert observable outcomes through read-only queries when available. Check arguments directly when testing the command contract itself. Skip fixture tests for straightforward CLI parsing.
- **Environment & checks:** Requires Node `>=22.19.0` (`nix develop -c <command>` when Nix is available, otherwise `npm ci`). Run `npm run format` before committing; run `npm run verify` (or targeted `check`, `lint`, `test`) when changes could affect types, lint, or behavior — not mechanically after unrelated edits.

