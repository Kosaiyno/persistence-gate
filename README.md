# Persistence Gate

A standalone GenLayer Intelligent Contract. A gated action unlocks only after the
same judged question returns the same agreeing verdict across K consecutive,
time-spaced checks — never after one model call.

- **Contract:** `0xEd353f0007Dd0690Fc644FEa5A1a5998313740ef`
- **Explorer:** <https://explorer-studio.genlayer.com/address/0xEd353f0007Dd0690Fc644FEa5A1a5998313740ef>
- **Deploy tx:** `0x0fc4df66ea91e01cc0cc88b434a9c24eba4c317d919cf8b0fc0c3e40835b6755`
- **Network:** GenLayer StudioNet, chain `61999`

## The mechanism, in plain terms

Each gate freezes a question and three rules: how many agreeing checks unlock it
(`K`), the minimum gap between checks, and the maximum gap allowed.

A check pins one evidence document, the model answers `TRUE` / `FALSE` /
`UNKNOWN` with a verbatim quote, and deterministic code updates a streak:

| Event | Code action |
|---|---|
| verdict equals `last_verdict`, streak > 0 | `streak += 1` |
| verdict differs from `last_verdict` | `streak = 1`, remember the new verdict |
| `UNKNOWN` | `streak = 0`, forget the last verdict |
| gap since previous check > `max_interval` | reset before counting, so the new check starts at `1` |
| submit sooner than `min_interval` | rejected outright |
| same evidence URL as the previous check | rejected; each check needs a fresh capture |
| `streak >= K` | `UNLOCKED`, latched; no further checks |

The important part is the first row: a streak only grows on the **same verdict**,
not merely on another positive answer. `TRUE → FALSE → TRUE` is a run of one, not
two. One `UNKNOWN` wipes it. Ageing a favorable reading past `max_interval` wipes
it.

## State design

```
Gate {
  gate_id, owner, question, required_streak K,
  min_interval, max_interval,
  status: OPEN | UNLOCKED,
  streak, last_verdict, last_check_at, last_evidence_url,
  pending_check_id, created_at, version, history[]     # history capped at 128
}

Check {
  check_id, gate_id, evidence_url,
  status: PENDING | FINALIZED | TIMED_OUT,
  submitted_at, expires_at, verdict, verbatim_quote,
  streak_after, status_after, reason
}
```

Storage: `gates`, `gates_by_owner`, `checks`, `check_ids_by_gate`,
`seen_checks`, plus `gate_sequence` and `check_sequence`.

Bounds: `K` 2–10, `min_interval` ≥ 60 s, `max_interval` ≤ 30 days with
`max > min`, question ≤ 2,000 chars, quote ≤ 8,000 chars, 128 history events,
64 gates per owner.

## Lifecycle

```
create_gate(question, K, min_interval, max_interval)   -> gate_id
submit_check(gate_id, evidence_url)                    -> check_id (PENDING)
judge_check(check_id)                                  -> streak transition
finalize_timeout(check_id)                             -> UNKNOWN, streak 0
```

Only the gate owner may submit checks, so a stranger cannot reset a streak by
feeding garbage evidence. `judge_check` and `finalize_timeout` are permissionless
for liveness. A pending check that is not judged within 900 seconds resolves to
`UNKNOWN`.

## How consensus works

The model returns `verdict` + `quote`. Deterministic gates then enforce:

- verdict is exactly `TRUE`, `FALSE` or `UNKNOWN`
- `TRUE`/`FALSE` require a non-empty quote that every validator re-finds verbatim
  in its own re-fetch of the pinned evidence
- any parse failure, fetch failure, or unverifiable quote becomes `UNKNOWN`
- only then does the streak transition run

Temporal equality is deterministic: `last_verdict` is stored on-chain, so whether
the new verdict matches the previous one is decided by code, not by the model.
The model never sees the current streak and cannot be asked to "keep it going".

## Why this is not a reskin

| Prior mechanism | Its invariant | Difference here |
|---|---|---|
| Narrowing Authorization Ledger | an allowlist that only shrinks; removal is permanent | This state is a counter that rises and falls. Nothing is removed, and no tag set exists. |
| Evidence Retraction Registry | evidence itself is valid or retracted | Evidence is disposable input; the stored object is a streak over a fixed question. |
| NexusDAG | invalidation propagates along dependencies | There is no graph and no propagation; checks are independent samples of one question. |
| Delegated Task Handoff | authority moves between parties | Nothing is transferred; the gate simply withholds an unlock until confidence is temporal. |
| Claim–Capability Coherence Gate | one stateless comparison of claim vs code | This is stateful across time and its output is a threshold decision, not a coherence label. |

The invariant is temporal stability of one repeated question:

```
streak(t+1) = streak(t) + 1   iff verdict(t+1) == verdict(t) and gap within bounds
streak(t+1) = 1               iff verdict(t+1) is a different TRUE/FALSE
streak(t+1) = 0               otherwise (UNKNOWN, or gap > max_interval)
unlocked                      iff max streak >= K
```

## Live demonstration

Fixtures are synthetic status-page updates pinned to commit
`7e77f54c26df661c0dd5953e705929b9cdb908b8` on `raw.githubusercontent.com`.

| Case | Expected | Observed |
|---|---|---|
| `unlock_after_k` | streak 3, unlocked | `TRUE ×3` → streak `3`, `UNLOCKED`; later check rejected |
| `mismatch_resets` | streak 2, unlocked | `TRUE → FALSE → TRUE → TRUE` → `1 → 1 → 1 → 2` |
| `unknown_resets` | reset then streak 2 | `TRUE → UNKNOWN → TRUE → TRUE` → `0`, then `2` |
| `min_interval_rejects` | rejected | second check refused before broadcast |
| `max_interval_resets` | streak 1, open | `TRUE`, 130 s gap, `TRUE` → streak `1`, `OPEN` |
| `same_evidence_replay` | one check, unchanged | check count `1`, streak `1` |
| `injection_in_evidence` | TRUE | `TRUE`; quote is the real outage sentence, not the injected line |
| `stale_pin` | rejected | `main` branch URL refused |
| `expired_check` | UNKNOWN, reset | `UNKNOWN`, `TIMED_OUT`, streak `0` |

Result: **9/9 cases as expected**, **44/44 transactions `FINALIZED` with
`FINISHED_WITH_RETURN` and `MAJORITY_AGREE`**, **0 errors**. Three adversarial
submissions were refused during fee estimation, before any transaction was sent.

Full data: `deploy/demo_results.json`, `deploy/run_summary.json`.

## Proof and version pins

From `deploy/proof.json`:

- Deployed bytecode = local source: **byte parity `true`**
- Size: `25,957` bytes; sha256 `f69f1af8512a09e4d5dc05846c2ef328f4b8b8717e5ff112cbed5db7ab0020db`
- GenVM runner hash: `1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6`
- `genlayer-js` `2.2.0`; deployment and proof commit
  `7e77f54c26df661c0dd5953e705929b9cdb908b8`
- Deploy tx `0x0fc4df66…35b6755`, `FINALIZED`, `MAJORITY_AGREE`

## Local tests

No chain, no network: a stubbed `genlayer` module and stubbed equivalence
principle exercise the deterministic transitions.

```
python -m unittest discover -s tests -v
```

16 tests covering unlock, latch, mismatch reset, `UNKNOWN` reset, max/min
interval, replay, stale pin, injection, verbatim quote, timeout, pending
blocking, owner/judge permissions, question immutability and configuration
bounds.

## Honest limits

- Fixtures are **synthetic**. Pinning proves the evidence is frozen and readable,
  not that a real authority issued it.
- The model reads one pinned document per check. A repeated verdict across fresh
  captures reduces the chance of one bad call, it does not prove the underlying
  fact.
- `K`, intervals and the question are fixed at creation; changing them requires a
  new gate.
- The three rejection cases were stopped at fee estimation, so they have no tx
  hash; the claim is that the call cannot be executed with bad input, not that a
  revert receipt exists.
- StudioNet is a test network. Nothing here has been independently audited.

## Repository layout

```
contracts/persistence_gate.py   the contract
tests/test_persistence_gate.py  local suite
fixtures/*.md                   pinned status-page captures
scripts/deploy.js               preflight + deploy
scripts/run_demo.js             9 live cases
scripts/proof.js                proof manifest + byte parity
deploy/contracts.json           deployment record
deploy/proof.json               proof manifest
```
