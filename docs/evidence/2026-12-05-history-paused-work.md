# Report paused Work in conversation history

On `dev@891a823f`, #1232 supplies dated error, cancellation and interruption evidence for retained requests, #1238 adds calendar boundaries, and #1241 aligns the stepped projection to the next retained request. A recoverable stop follows a different production path. `releaseContinuable` persists `status = 'continuable'`, releases the lease, and returns a diagnostic to the current surface. The next model request previously saw the opening text without a pause status. This can make a status question about that Work look like a new task.

The existing history lookup now reads `continuable` as a fixed lifecycle label, `in pausa`, alongside the attested opening. The lookup stays scoped to the retained IDs, tenant and session, with the existing private admission check at the prompt boundary. Provider details and commands remain outside the label. After an explicit grant and a successful completion, a fresh history projection reads the new durable state. The original checkpoint remains the source of execution evidence for a resume.

The compiled fixture uses a disposable Home and a scripted provider. A real CLI Work yields after bounded recovery. A second CLI process sees the fixed notice beside the original request, and a separate session gets no notice. Reading the status preserves the paused database row field for field. An explicit CLI grant completes the same Work, and the next model request sees the result. The fixture checks the original transcript byte prefix and the absence of the synthetic notice from the transcript file.

## A1 readiness and direct gates

- #1074 remains partial. The integrated patches and the pause projection address distinct lifecycle and calendar cases. A same-day gap policy has no agreed threshold in §4. Late delivery requires the anchored delivery contract in A9, which follows A5. These remain separate from the pause projection.
- A2 (#1075) remains open. `SessionMessage` has no persisted turn annotation, and `ProviderChain.chat()` still resolves its ordered links per call. The pinned Work model alone does not establish the E9 provider-link contract or the E11 evidence for ChatGPT plan.
- A4 (#1077) remains open. The ingestion supersession mechanism exists. Automatic recall in `agent/loop/engine.ts` still queries on the current input alone, and the complete E1 bis proof from an owner correction to retired facts remains a separate gate.
- A5 (#1078) still depends on A1, A2 and A4. A6 (#1079) follows A5. PLAN keeps the existing claim for A1 and its current state.

## Owner recipe for the existing Muffin Test

Use the already installed test instance at the reviewed `dev` SHA. Keep examples fictional and in the test Home. For E1, introduce a fictional detail, correct it explicitly, and use a plain greeting two days later. Pass when the reply leaves the retired detour alone. For E2, after a safe failed Work occurs, ask about that previous request and verify the reply describes a failure. With a paused test Work, the same question should distinguish a pause from completion. Record the SHA, trace and observed reply separately for each case. Mark a case `NOT_RUN` when it has no matching test event. This file records the recipe. The live observations are pending.
