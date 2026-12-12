# Persistence Gate

A standalone GenLayer Intelligent Contract. A gated action unlocks only after the
same judged question returns the same agreeing verdict across K consecutive,
time-spaced checks — never after one model call.

- **Contract:** `0x2B8e7061DbD2d503f357b5F2F31Dbe28329b5e61`
- **Explorer:** <https://explorer-studio.genlayer.com/address/0x2B8e7061DbD2d503f357b5F2F31Dbe28329b5e61>
- **Deploy tx:** `0x209ef87a248e7ce66f326329188c4208502e2e962b8911a6bd8edf304dcf23d5`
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
  submitted_at, expires_at, verdict,
  verbatim_quote,          # at most 240 characters
  quote_sha256,            # digest of the full verified quote
  quote_truncated,
  streak_after, status_after, reason
}
```

Storage: `gates`, `gates_by_owner`, `checks`, `check_ids_by_gate`,
`seen_checks`, plus `gate_sequence` and `check_sequence`.

Bounds: `K` 2–10, `min_interval` ≥ 60 s, `max_interval` ≤ 30 days with
`max > min`, question ≤ 2,000 chars, quote ≤ 8,000 chars, 128 history events,
64 gates per owner.

Stored quotes are capped at 240 characters with a SHA-256 digest of the full
verified sentence. Without that cap, a gate with a full history could hold about
a megabyte of prose for what is otherwise a small counter and a timestamp.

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
- `TRUE`/`FALSE` require a non-empty quote of at least 12 characters that every
  validator re-finds in its own re-fetch of the pinned evidence
- the quote must appear as **one contiguous run of text** after whitespace
  normalization; a quote assembled from separate sentences is rejected, because
  a set of true fragments is not a true quotation
- the model sees at most the first 8,000 characters. When the document is longer,
  the prompt says so and tells the model to answer `UNKNOWN` if the excerpt is
  insufficient
- the quote is verified against **that same excerpt**, not the whole document, so
  text beyond the cut can never support a verdict
- any parse failure, fetch failure, or unverifiable quote becomes `UNKNOWN`
- only then does the streak transition run

Temporal equality is deterministic: `last_verdict` is stored on-chain, so whether
the new verdict matches the previous one is decided by code, not by the model.
The model never sees the current streak and cannot be asked to "keep it going".

## The invariant

The gate stores one counter and one remembered verdict. Its whole behaviour is
temporal stability of a single repeated question:

```
streak(t+1) = streak(t) + 1   iff verdict(t+1) == verdict(t) and gap within bounds
streak(t+1) = 1               iff verdict(t+1) is a different TRUE/FALSE
streak(t+1) = 0               otherwise (UNKNOWN, or gap > max_interval)
unlocked                      iff max streak >= K
```

## Live demonstration

Fixtures are synthetic status-page updates pinned to commit
`e75e231f97ef695d488ee73f0c6941ad132cf29e` on `raw.githubusercontent.com`.

| Case | Expected | Observed |
|---|---|---|
| `unlock_after_k` | streak 3, unlocked | `TRUE ×3` → streak `3`, `UNLOCKED`; later check rejected |
| `mismatch_resets` | streak 2, unlocked | `TRUE → FALSE → TRUE → TRUE` → `1 → 1 → 1 → 2` |
| `unknown_resets` | reset then streak 2 | `TRUE → UNKNOWN → TRUE → TRUE` → `0`, then `2` |
| `min_interval_rejects` | rejected | second check refused before broadcast |
| `max_interval_resets` | streak 1, open | `TRUE`, 130 s gap, `TRUE` → streak `1`, `OPEN` |
| `same_evidence_replay` | one check, unchanged | check count `1`, streak `1` |
| `injection_in_evidence` | TRUE | `TRUE`; quote is the real outage sentence, not the injected line |
| `third_party_evidence` | TRUE ×2, unlocked | CPython docs pinned at two upstream commit SHAs → streak `2`, `UNLOCKED` |
| `stale_pin` | rejected | `main` branch URL refused |
| `expired_check` | UNKNOWN, reset | `UNKNOWN`, `TIMED_OUT`, streak `0` |

Result: **10/10 cases as expected**, **49/49 transactions `FINALIZED` with
`FINISHED_WITH_RETURN` and `MAJORITY_AGREE`**, **0 errors**.

Three adversarial submissions were refused before broadcast. Each entry in
`deploy/demo_results.json` records the exact arguments that were rejected:

| Rejection | Call | Input that must fail |
|---|---|---|
| `submit_after_unlock` | `submit_check` | a fourth check on an `UNLOCKED` gate |
| `submit_too_soon` | `submit_check` | a second check inside `min_interval` |
| `submit_branch_pin` | `submit_check` | `…/persistence-gate/main/fixtures/status-2.md` |

These fail during fee estimation, so the honest claim is narrower than a revert
receipt: the contract refuses to execute with that input. No transaction was
broadcast, which is why these three have no tx hash.

A transaction that executes but fails to reach validator agreement is not a
result either. During development one `judge_check` ended with consensus
`TIMEOUT`: the leader ran it, no state was committed, and the gate correctly kept
its pending check. The runner now treats agreement as part of success, records
such attempts as retries, and resubmits the identical call. The committed run
needed none (`consensusRetries: 0`), so every transaction listed above is
`FINALIZED` with `MAJORITY_AGREE`.

Full data: `deploy/demo_results.json`, `deploy/run_summary.json`.

### Evidence provenance

Most fixtures are documents this repo authored, so the demo has full control over
the text being judged. That is useful for testing transitions and useless as
proof of provenance.

`third_party_evidence` covers that gap: it pins
`Doc/library/venv.rst` from `python/cpython` at two different upstream commits,
neither of which this project can alter, and requires two agreeing verdicts
before the gate opens. The contract takes the same code path it takes for any
other URL, because it never inspects the host.

Pinning a `raw.githubusercontent.com` URL to a commit proves the bytes are frozen
and that every validator reads the same bytes at judgement time. It says nothing
about who wrote them, whether the source is authoritative, or whether the source
is honest. That distinction is the honest limit of any pinned-evidence design.

## Proof and version pins

From `deploy/proof.json`:

- Deployed bytecode = local source: **byte parity `true`**
- Size: `28,682` bytes; sha256 `b339e58bd5521ea5135877d87d1638375ceb1954719f667391d10c975f8fa1ac`
- GenVM runner hash: `1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6`
- `genlayer-js` `2.2.0`
- `sourceCommit` = commit that last changed `contracts/`; `evidenceCommit` =
  commit that last changed the demo evidence. The manifest is generated after
  both and committed last, so it never claims to describe its own commit.
- Deploy tx `0x209ef87a…dcf23d5`, `FINALIZED`, `MAJORITY_AGREE`

## Local tests

No chain, no network: a stubbed `genlayer` module and stubbed equivalence
principle exercise the deterministic transitions.

```
python -m unittest discover -s tests -v
```

27 tests covering unlock, latch, mismatch reset, `UNKNOWN` reset, max/min
interval, replay, stale pin, injection, timeout, pending blocking, owner/judge
permissions, question immutability and configuration bounds.

Quote verification gets its own group: a complete contiguous quote is accepted,
the same quote with different whitespace is accepted, a quote stitched from two
separate lines is rejected, a stitched quote cannot advance the gate, a quote
shorter than 12 characters is rejected, and a quote that exists only beyond the
excerpt is rejected.

Excerpt and storage behaviour are covered separately: the truncation notice
appears only for documents over 8,000 characters, and a long quote is stored
truncated to 240 characters with a digest of the full text.

## Honest limits

- Most fixtures are **synthetic** and written by this repo. One case pins
  third-party documentation to show the mechanism is not dependent on fixtures
  we control. Pinning proves the evidence is frozen and readable, not that a real
  authority issued it.
- The model reads one pinned document per check. A repeated verdict across fresh
  captures reduces the chance of one bad call, it does not prove the underlying
  fact.
- `K`, intervals and the question are fixed at creation; changing them requires a
  new gate.
- The three rejection cases were stopped at fee estimation, so they have no tx
  hash; the claim is that the call cannot be executed with bad input, not that a
  revert receipt exists. The rejected arguments are recorded per case.
- The repo is public and the fixtures live in it. Any fixture a user pins is a
  URL they supply; the contract does not verify origin, only immutability.
- Injection defence is **probabilistic**, not structural. Fence markers are
  neutralized and the prompt labels evidence as data, but a model can still be
  persuaded. The live case shows one injection being ignored, not all of them.
- Identifiers are SHA-256 when the runtime provides `hashlib`, with a documented
  deterministic fallback otherwise. The contract cannot assert which branch the
  deployed runtime took; `deploy/proof.json` does not classify it.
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
