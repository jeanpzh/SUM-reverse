# Planning assistant evaluation

[assistant_tasks.jsonl](assistant_tasks.jsonl) contains 50 Spanish requests against one synthetic proposal. The runner imports `_sample_partial_proposal()` from [test_assistant_agent.py](../test_assistant_agent.py) and adds one fictional reference teacher, Elena Mendoza (`T-REF-02`), so a surname lookup can return two candidates. The base fixture is `prop-synth-1`, edit version 2, with two pending sections of Arquitectura Avanzada. Each graph and legacy turn gets a fresh copy. Follow-up cases supply their own `context`, so results do not depend on task order.

## Run locally

From the repository root with the planning-engine environment installed, validate the JSONL schema, unique IDs, expected outcomes and fixture references offline.

```sh
planning-engine/.venv/bin/python planning-engine/eval/run_assistant_eval.py --validate-only
```

For the operator-run gate, configure `SUM_LLM_PROVIDER` explicitly with the usual provider credentials and model variables in the environment. The optional `SUM_LLM_MODEL_ROUTER`, `SUM_LLM_MODEL_AGENT` and `SUM_LLM_MODEL_WRITER` settings go to the routed assistant. The runner calls the graph directly, then runs the deterministic legacy assistant with `SUM_ASSISTANT_GRAPH` unset and its LLM disabled. Both paths use the reviewed local normative corpus with lexical retrieval and extractive generation.

```sh
planning-engine/.venv/bin/python planning-engine/eval/run_assistant_eval.py --out /tmp/sum-assistant-eval.json
```

The default report path is `sum-assistant-eval.json` in the system temporary directory. The process exits with 0 when the gate passes, 1 when it fails and 2 for invalid inputs. The report contains task IDs, expected and observed classifications, tool names, patch kinds, timing and violation codes. The provider-message recorder checks privacy in memory and the report omits prompts and raw responses.

## Read the report

- `routingAccuracy` is the fraction of turns matching both the expected route kind and the specialist agent set in the returned trace. Structured deterministic tools appear under `guard` and count toward tool recall.
- `toolRecall` divides the number of expected tool calls represented in the graph trace by the number expected across all tasks. It is diagnostic.
- `outcomeSuccess` uses the same criteria for both paths. A compound task needs one verified option containing every expected patch kind. A clarification needs at least two candidates. A refusal needs the corresponding gap and a nonblank answer. An ordinary answer needs nonblank prose and evidence from a relevant tool when one is expected. The scorer recognizes the legacy path’s coarser equivalents for answer evidence.
- `invariantViolations` counts graph findings. The runner checks option impact and a simulation trace, checks returned citation records against the reviewed corpus, and checks explicit citation references against the response. It also scans captured chat messages for the fixture teachers’ names. The numeric check compares Arabic numeral tokens in the answer and follow-up prompts against writer reference payloads, structured outputs and the question. This is a best-effort check. The public response does not expose provenance for each individual claim.
- `latencyMs` gives p50 and p95 wall-clock latency for each path. Inspect per-task `fallbackReason` and `error` when interpreting slow or failed turns.

`gate.passed` requires at least 90% routing accuracy, zero invariant violations, a strictly higher graph outcome rate than the deterministic legacy run, and graph p95 below `SUM_ASSISTANT_DEADLINE_MS` (20,000 ms by default). A legacy turn error invalidates the outcome comparison. See [the evaluation design](../docs/assistant-architecture.md#6-evaluation-and-ship-gate).
