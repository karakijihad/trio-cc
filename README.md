# Trio

**Claude, Codex, and you — reviewing each other's work.**

Trio is a Claude Code plugin that lets Claude consult OpenAI's Codex as a
read-only second opinion, run a bounded audit loop between the two, and show
both agents working side by side in a live browser window.

Three participants, and the third one is you. Trio automates the handoff, not
the judgement.

> Install: `/plugin marketplace add karakijihad/trio-cc` then
> `/plugin install trio@trio-cc`, `/reload-plugins`, `/trio`.
> `/trio:doctor` probes the Codex CLI you actually have and reports version
> drift — Trio tracks that CLI rather than pinning a version of it.

---

## What it does

**Consult** — ask one question, get both answers.

```
you: "ask Codex whether this locking scheme is sound"
```

Claude answers, Codex answers independently, and Trio lays the two side by side
with a table of where they disagree. `trio consult --model astra "…"` runs
that one question on a different Codex model without touching the configured
pair — see `/trio:consult` below.

**Audit loop** — bounded, converging, and honest about it.

```
you: "add feature X"
  Claude implements
    ├─ ping — is the account usable at all? out of usage → nothing spent,
    │         and Claude offers /trio:solo instead
    ├─ pass 1 — Codex audits through parallel lenses
    │   └─ Claude reconciles: confirm · refute · downgrade · escalate · duplicate → fixes
    └─ pass 2 — Codex re-audits, then parks for adjudication like any pass
        └─ Claude reconciles, then one `continue` settles the run
            ├─ clean → audits promoted to Docs/Audit/ → done
            └─ ceiling reached → open findings reported plainly, never as success
```

Two passes by default. Convergence means no live Critical or Major finding —
refuted, duplicate and out-of-scope findings don't count, and a new Minor or
Info doesn't hold a run open.

Five lenses ship, all enabled: auditor, security, tester, simplifier,
consistency (drift between what things claim and what they do). Omit
`--lenses` and all five run — five Codex processes per pass — so Claude (or
you) should narrow the set deliberately per run with
`--lenses <name[,name...]|all>` on `/trio:loop` (or its per-lens shorthand —
`/trio:auditor`, `/trio:security`, `/trio:tester`, `/trio:simplifier`,
`/trio:consistency`). `/trio:lenses` offers that choice as clickable presets;
`/trio:model` picks a lens's model and reasoning effort the same way.

**Watch it happen** — Codex's stream (every process, the commands it runs, their
exit codes) on one lane, and the Claude ↔ Codex handover (findings out,
Claude's reply back — no Claude diff bodies) on the other. By default an OS
browser window opens itself when the run starts; no setup needed.

![The Trio viewer: a run strip across the top, then one column per lens with
severity-tagged findings](media/viewer-dark.png)

<sub>An example run — five lenses auditing in parallel, Claude's adjudication
in the last column.</sub>

One column per working agent; the run's own events sit in the strip under the
header rather than taking a column, so five or six lenses fit without a sideways
scroll. Dark by default, with a light toggle in the corner that remembers.

---

## Requirements

Trio ships **no credentials and bills nothing**. It drives your own Codex CLI on
your own OpenAI account.

- [Claude Code](https://claude.com/claude-code)
- [OpenAI Codex CLI](https://github.com/openai/codex) — `npm i -g @openai/codex` (on Windows a standalone `codex.exe` on `PATH` works too)
- A Codex login: `codex login` (ChatGPT plan) or an API key
- Node 18.18+

A ChatGPT subscription is the intended path. An API key works, but Trio runs
lenses in parallel, so a pass costs roughly `lenses × audit` — Trio warns you
when it detects API-key mode.

If Codex is missing or logged out, Trio says exactly that and gives you the one
command to fix it. It never fails silently mid-run, and Claude keeps working
without it.

---

## Concepts

What the words mean, each building on the last.

**Codex** — OpenAI's CLI coding agent (`codex`), a separate product on your own
OpenAI or ChatGPT account. Trio drives it as a second reviewer; Trio itself
ships no credentials and bills you nothing — any cost is your own Codex usage.

**Read-only** — every Codex process Trio starts runs with `--sandbox
read-only`, hardcoded into Trio, not a setting you can change. Codex reads
your code and reports on it; it never edits a file. Claude does all the
writing.

**Lens** — one reviewer perspective, sent to Codex as a role brief (a short
instruction file under `lenses/`). Five ship, all enabled by default:

- `auditor` — defects, logic errors, missing or mismatched wiring.
- `security` — exploitable paths, traced from an untrusted source to where it
  lands, not just "this looks risky."
- `tester` — untested critical paths, tests that assert nothing or pass for
  the wrong reason, fixtures that have rotted.
- `simplifier` — duplication, dead code, oversized files and functions
  (production lines only — test code doesn't count against a file).
- `consistency` — drift: two places defining the same thing differently, docs
  or config that contradict the code, half-migrated paths.

Each lens is its own Codex process, so running all five costs five times the
quota and time of one. A project can override any lens's brief in
`.trio/lenses/<name>.md`.

**Finding** — one reported defect: a severity, a file and line, the evidence,
what it would break, and the fix. Severities: `critical` (breaks the system
now, or silently bypasses a safety invariant), `major` (significant risk), `minor` (a worthwhile improvement, not
blocking), `info` (a note). Only `critical` and `major` block convergence by
default.

**Pass** — one full round of the loop: every selected lens audits, findings
come back, Claude reconciles and fixes. `maxIterations` (default 2) caps how
many passes a run takes before Trio stops it and reports what's still open.

**Reconciler** — one of the two Claude agents Trio adds (the other is `trio-lens`, for `/trio:solo`), `trio-reconciler`. Its fifth verdict, `duplicate`, folds one defect reported by two lenses into a single finding. It reads
the real code and rules on each Codex finding: `confirm` (reproduced as
reported), `refute` (wrong — must cite what disproves it), `downgrade` (real
but overstated; severity drops one step), `escalate` (worse than reported, or
it composes with another finding into one bigger defect; severity rises one
step). Codex sounding confident is not evidence — the reconciler has to show
its work too: a `refute` cites what disproves the finding, and a `confirm`
states the failure path — the input or state, then what breaks. If it can't
write that path, the verdict is `downgrade`, not `confirm`. A finding that is
real but outside the change under audit is not a downgrade: it is `confirm`
(or `escalate`) with `outOfScope: true`, keeps its severity, doesn't block,
and is reported under "Outside this change".

Confirmed findings also carry **bounds** — where the defect stops. Where else
the pattern occurs and, as importantly, where it demonstrably does not. That
travels into the promoted audit under **Open findings**, because a confirmed
defect whose blast radius nobody wrote down is the one that gets over-fixed.

Half the findings it rules on are Claude's own, from the Claude lane. They are
adjudicated on the same standard as Codex's — not a softer one for being the
caller's, and not a harder one to compensate.

The adjudication is submitted, not written. Claude pipes the reconciler's
reply through `trio verdicts`, which checks it against the pass it claims to
rule on and writes nothing at all if anything is wrong: an unrecognised
verdict, a finding left without one, a verdict for a finding that pass never
raised, a `refute` that cites nothing. It reports every problem at once and
exits non-zero, so the fix is one resubmission rather than one per round trip.
A malformed adjudication has to be corrected; it cannot be half-accepted.

**Corroboration** — when both lanes raise the same defect it promotes as one
finding carrying both names, because two reviewers agreeing is the strongest
signal the design produces and it would be worth nothing if it read as two
separate problems. Sameness is the same place _or_ the same wording, not both,
so the two lanes describing one line in their own words still merge. The trade
is deliberate: two genuinely different defects reported at one `file:line`
collapse into one, keeping the more severe reading. It is the same rule the
pass-to-pass diff already uses to decide what closed.

**The conversation** — what makes pass 2 different from asking twice: Codex
sees its own prior findings for that lens, a diff of what Claude actually
changed since, and which findings Claude declined and why. It then agrees,
pushes back, or reports what the change broke.

**Convergence** — the loop stops clean when nothing live is at a `blockOn`
severity (`critical` or `major` by default). Refuted, duplicate and
out-of-scope findings don't count, and a new `info` or `minor` finding doesn't
hold a run open.

**Verdict** — how a run ended: `clean` (converged), `ceiling_reached` (hit the
pass limit with findings still open — reported plainly, never as success),
`failed` (something broke before a verdict could be reached), `cancelled`
(you ran `/trio:cancel`). A pass where any lens crashed or returned
unparseable output can never resolve `clean`.

A verdict is never reached on findings nobody has reviewed. **Every** pass
parks for adjudication, the last one included: it comes back with `final: true`
instead of a verdict, and one more `continue` settles the run once the verdicts
are in. Without that the final pass was judged on raw lens output — where every
finding is `unreviewed` and therefore still counts as live — so a single
unreviewed `major` could close a run that the reconciler would have refuted.
`continue` and `extend` refuse to advance past a pass with live findings that
have no verdict in its `verdicts.json`; `--unadjudicated` overrides that, and the pass is then marked
unadjudicated in its record and listed apart from open findings in the
promoted report. Both also check the Codex account first, as `run` does.

**Promotion** — once a run finishes, its audits are written to
`Docs/Audit/codex/YYYY-MM-DD/audit-N.md` (Codex's findings, as reported) and
`Docs/Audit/claude/YYYY-MM-DD/audit-N.md` (the reconciliation, the
disagreement table, the open findings). `N` counts up per day; nothing is
overwritten. If `Docs/Audit` doesn't exist in the project, the run offers to
create it once and promotes itself if you say yes — the raw run sits under
`.trio/runs/` either way.

**The event log** — both agents' steps land in one file,
`.trio/runs/<runId>/events.jsonl`. Codex's are written as they stream. Claude's
are read from the session transcript Claude Code already keeps under
`~/.claude/projects/`, only while a run is open: the viewer reads it about once
a second, and `continue` reads it before each pass, so the next pass's brief
sees every edit Claude made. No hook runs on Claude's tool calls. Only lines
written after the run started are read, and only edits inside the run's target
are recorded. The viewer just tails the log; killing the
viewer doesn't touch the run, because the log — not the viewer — is what the
loop depends on. Secrets (keys, tokens, private-key blocks, email addresses)
are scrubbed before anything is written, in the log and in promoted audits
alike.

**Model and effort** — each lens has its own Codex model and reasoning
effort, both read live from Codex's own model catalogue, so a model OpenAI
ships tomorrow shows up in `/trio` without a Trio update. Use a heavier model
on `security`, a cheaper one on `simplifier` — whatever the run calls for.
Lenses ship unpinned, so the Codex CLI picks until you do; a slug you pin that
later leaves the catalogue is flagged at run start. `/trio:consult` has its
own model and effort (`codex.consult`), and `trio consult [--model NAME]
[--effort LEVEL] [--] <question>` overrides that pair for one call without
saving anything — refused up front, before Codex runs, if the name is
ambiguous, unknown, or the pair it resolves to doesn't hold together, once
the Codex model catalogue actually has something in it; with none cached yet
(a fresh install) the name passes through as typed, the same rule a first
`trio run` already applies to a pinned lens model. Either flag given twice is
refused outright rather than quietly taking the first, and a bare `--` ends
flag parsing so a question containing `--model` or a leading dash still
reaches Codex whole. The Claude side takes aliases too: which model the solo
lenses and the reconciler run on, and which answers a consult.

**Preflight and the drift guard** — before any run, Trio checks that Codex is
installed, that you're logged in, and that the CLI flags Trio depends on
still exist. If any of that is off, Trio refuses to start and names the one
command to fix it, instead of failing partway through a run.

**The ping** — none of those checks can see a spent quota: an account with
no credit left is installed, logged in, and looks perfectly healthy right up
until a lens tries to use it. So the last thing before a run commits to
anything is one trivial read-only call. If it comes back out-of-usage or
credentials-refused, the run is refused there — no lock taken, no run
directory, no browser window, nothing spent — and Claude offers `/trio:solo`
instead. A rate limit or anything the probe cannot read plainly is let
through: the lens wave is the authority, and a probe that could veto every
audit in a project on evidence it did not understand would be the worse
failure.

**Why a lens failed** — a spent quota and a dropped connection used to read
identically (`codex exited 1`). They are classified now, because they call for
opposite responses: transient faults retry themselves once and say so in the
event log, while a spent quota or refused credentials end the run, promote
nothing, release the lock, and hand you the fallback.

---

## Commands

**Everyday**

- `/trio` — the control panel: install and auth state, Codex version and
  drift warnings, the loop ceiling, every lens with its model/effort/on-off,
  view mode, artifact paths. Start here.
- `/trio:on` / `/trio:off` — enable or disable Trio for this project. `off`
  leaves the plugin loaded but dormant: Claude still tells you when something
  _would_ have gone to Codex, instead of silently skipping it.
- `/trio:loop [--max N] [--target PATH] [--lenses a,b|all] [--scope TEXT]` —
  run the audit loop on the current work. Omitting `--lenses` runs all five;
  `--scope` names what to concentrate on, and without it every lens re-reads
  the whole target on every pass.
- `/trio:consult [--model NAME] [--effort LEVEL] [--] <question>` — ask Claude
  and Codex the same question independently and compare the answers,
  disagreements named. Claude answers first, so it doesn't anchor on Codex.
  `--model` takes any part of a slug, matched case-insensitively against the
  live catalogue (`trio models`) — `astra` finds `gpt-6-astra`. An exact slug
  always wins; a fragment matching two models, or none, is refused by name
  before Codex is spawned — once the catalogue actually has models in it; on
  a fresh Codex install with nothing cached yet, the value passes through
  unchecked, the same first-run allowance `trio run` already gives a pinned
  lens model. Either flag given twice is refused (`--model given twice`)
  instead of silently keeping the first. A bare `--` ends flag parsing —
  everything after it is question text as typed, dashes included, so a
  question that mentions `--model` doesn't lose words to the parser. Both
  flags hold for that one call — nothing is written to `.trio/config.json`,
  so the next consult is back on `codex.consult`. Change the pair for good
  with `/trio:model consult`. The result JSON carries the `model` and
  `effort` actually used next to `runId`, `answer`, `failed` — `model: null`
  means the Codex CLI picked, Trio pinned nothing.
- `/trio:cancel` — stop the active run and record it as `cancelled`.
- `/trio:solo [--lenses a,b|all] [--scope TEXT]` — the fallback lane, for
  when Codex cannot be reached at all: no usage left, credentials refused, a
  rate limit that outlived its retry. The same five lens briefs run, but as
  blind Claude subagents rather than Codex processes. It keeps the procedure —
  independent lenses formed apart, Claude's own audit written first,
  adjudication against the code — and gives up the second model, which it says
  out loud rather than reporting in a two-model run's vocabulary. One pass, in
  session, ending in a table. Claude offers it on its own when a run comes back
  `codex_unavailable`; you never have to remember it exists.

**Choosing what runs**

- `/trio:lenses [preset name | lens list]` — interactive picker: which lenses
  run, as a preset (all five / auditor+security / +consistency / custom), for
  this run only or saved as the default.
- `/trio:model [lens|consult] [model] [effort]` — interactive picker: pick a
  lens (or `consult`), pick its model from the live catalogue, pick an effort
  from the levels that model actually supports.
- `/trio:auditor`, `/trio:security`, `/trio:tester`, `/trio:simplifier`,
  `/trio:consistency [--max N] [--target PATH]` — run the loop through that
  one lens only. Fastest, cheapest, most focused.

**Settings**

- `/trio:config get` — print the effective configuration.
- `/trio:config set <key> <value>` — change any setting; rejects invalid
  values with the valid list (see Settings below for every key).
- `/trio:lens <name> [on|off] [model <slug>] [effort <level>]` — the direct,
  non-interactive form of `/trio:model` and `/trio:lenses`, for one lens.

**Health**

- `/trio:doctor` — re-probe Codex now, bypassing the 24-hour cache, and
  report version, auth mode, and any flag drift. The first thing to run when
  something behaves oddly.

**Learn**

- `/trio:help [topic]` — this reference, without leaving the session. No
  topic gives a compact orientation; a topic (a command, `lens`, `verdict`, a
  lens name, a config key…) explains that one thing in depth.

Claude can also reach for three skills on its own, without a slash command —
`trio-audit` when you say things like "have Codex audit this,"
`trio-consult` for "ask Codex what it thinks," and `trio-solo` when Codex
turns out to be unreachable mid-request. The commands above are the explicit,
same-behavior path.

---

## Settings

Every key in `.trio/config.json`, with its default:

| Key                             | Default                | Meaning                                                                                                                                                                |
| ------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                       | `true`                 | Whether Trio runs at all for this project. On everywhere by default; `/trio:off` writes the opt-out here and it persists, `/trio:on` reverses it.                      |
| `maxIterations`                 | `2`                    | Pass ceiling. Hitting it without convergence ends the run `ceiling_reached`.                                                                                           |
| `codex.parallel`                | `5`                    | How many lenses run at once — one wave for the five that ship. Affects wall-clock time only; every enabled lens still runs, so this does not change cost. To spend less, run fewer lenses (`--lenses`). |
| `codex.timeoutMinutes`          | `15`                   | How long one lens may run before Trio stops it. A lens that has stopped producing output looks exactly like one still thinking, and nothing else bounds a Codex process. A stopped lens is recorded as degraded, blocks convergence, and is never retried into a second hang. Typical lens: 1–2 minutes. |
| `codex.lenses[]`                | five entries, all `on` | Each entry: `name`, `model`, `effort`, `on`. All five ship `model: null`/`medium`: `null` defers to the Codex CLI's own default, so no shipped slug can expire under you — at the cost of the run record only being able to say `codex default`. Pin a model with `/trio:model` or `/trio:lens`, or edit `.trio/config.json` directly; `trio models` lists what your CLI actually offers and your choice is validated against that catalogue. A pinned slug that has left the catalogue is flagged at run start, and Claude offers to pick a current one. One that is still listed but marked for retirement is only caught at session start: at session start, any lens or consult that is unpinned, pinned to a model gone from the catalogue, or pinned to one Codex marks for retirement is listed with its replacement (the retiring model's named upgrade, else your `~/.codex/config.toml` default) for Claude to offer; `trio models --apply` writes them. |
| `codex.consult`                 | `{model: null, effort: "high"}` | What `/trio:consult` asks Codex on. Before it asks, the same ping a run makes checks the account, so a spent quota is refused in seconds with the reason. A null field borrows the first enabled lens's (the first lens's when every lens is off), so it follows your lenses until you set it — `/trio:model consult`. `trio config set codex.consult.model null` hands it back. `trio consult [--model NAME] [--effort LEVEL] [--]` overrides this pair for one call only; nothing here changes. |
| `claude.agentModel`             | `null`                 | An alias (`sonnet`, `opus`, `haiku`, `fable`) or a `claude-*` id for the Claude subagents, dispatched as its alias: the `trio-lens` subagents of a solo audit and the `trio-reconciler` in every audit. `null` leaves it to your `CLAUDE_CODE_SUBAGENT_MODEL` setting — its exact id, since no `model` is passed — and asks when that is unset. |
| `claude.consultModel`           | `null`                 | When set to an alias or a `claude-*` id, the Claude half of a consult is answered by a subagent on that model instead of the session model. `null` answers in session. |
| `view.mode`                     | `window`               | `window` (OS browser window, opens itself) · `pane` (starts the viewer and prints `Viewer: <url>` on stderr for you to open — paste it into VS Code's Simple Browser, or any browser) · `off`. A static file is available on demand via `trio render`. |
| `view.port`                     | `4319`                 | Local port the viewer binds.                                                                                                                                           |
| `view.autoOpen`                 | `true`                 | Whether `window` mode opens the browser automatically.                                                                                                                 |
| `converge.blockOn`              | `["critical","major"]` | Severities that must have zero open findings before a run can converge.                                                                                                |
| `artifacts.promoteTo`           | `Docs/Audit`           | Where finished audits are promoted on completion, if the directory exists. Must be a relative path inside the project, on one line, without backticks — it is joined onto the project root and named in every lens brief, so anything else is refused. |
| `artifacts.offerToCreate`       | `true`                 | Whether a finished run offers to create `artifacts.promoteTo` when it is missing. Declining the offer sets this false; nothing asks again.                             |
| `artifacts.archiveAfterDays`    | `7`                    | At session start, runs in `.trio/runs` untouched this many days move to `.trio/archive/<YYYY-Www>/` — moved, never deleted; the active run always stays. `null` turns it off. |

Config lives at `.trio/config.json` in the project root — change it with
`/trio:config set <key> <value>` or by editing the file directly. `.trio/` is
added to `.gitignore` the first time a run starts in a git checkout, or when
you run `/trio:on`.

### Where the audits end up

Everything is per-project, under the repo you ran the audit in — Trio writes
nothing to your home directory and nothing outside the project.

- **`.trio/runs/<runId>/`** — every run's raw record: `events.jsonl` (the
  append-only stream both agents write and the viewer tails), each pass's
  `reconcile.json` and `verdicts.json` (Claude's adjudication of that pass),
  each lens's own JSON, and the final `verdict.json`. This is gitignored,
  because raw event streams can carry command output.
- **`Docs/Audit/codex/YYYY-MM-DD/audit-N.md`** and
  **`Docs/Audit/claude/YYYY-MM-DD/audit-N.md`** — the readable pair promoted
  when a run finishes: Codex's findings, and Claude's adjudication with the
  disagreements. `N` increments; nothing is ever overwritten.

**Promotion needs `Docs/Audit/` to exist, and Trio will not create it behind
your back.** So the first time a run finishes in a project without one, Claude
tells you what the verdict was and then asks once:

```
Nothing was promoted — this project has no Docs/Audit/.
  Create it and write this audit there?   [ yes / no ]
```

**Yes** creates the directory _and_ promotes the run you just watched — you
get that audit, not just the next one. **No** is remembered
(`artifacts.offerToCreate` goes false) and you are never asked again. Either
way the raw run is already on disk under `.trio/runs/<runId>/`, so nothing is
lost by declining.

Changed your mind later? `/trio:config set artifacts.offerToCreate true`, or
just promote any finished run by hand:

```
trio promote                 # the most recent finished run
trio promote <runId> --create   # create the directory too
```

Point promotion somewhere else with
`/trio:config set artifacts.promoteTo <path>`.

---

## A worked example

```
/plugin marketplace add karakijihad/trio-cc
/plugin install trio@trio-cc
/reload-plugins
/trio:on
  → confirms: read-only, artifacts under .trio/ and Docs/Audit/, .trio/ gitignored

you: "add rate limiting to the login endpoint"
  Claude implements the change.

/trio:loop --lenses auditor,security
  → a browser window opens; Codex's two lenses stream on one lane,
    the Claude ↔ Codex handover on the other
  → pass 1: findings come back
  → Claude runs trio-reconciler: some confirmed, some refuted or downgraded
  → Claude fixes what's confirmed, declines the rest with reasons
  → pass 2: Codex sees the diff and the declines, reports nothing new
  → verdict: clean

Docs/Audit/codex/<date>/audit-1.md   — Codex's findings, as reported
Docs/Audit/claude/<date>/audit-1.md  — the reconciliation and disagreements
```

Hit the pass ceiling instead, and Trio says `ceiling_reached` and lists what's
still open — never rounded up to "clean."

---

## Why Trio

**You already have two of the best coding models in the world. Trio is what
makes the second one useful.**

A model is a poor reviewer of its own work and a good reviewer of somebody
else's. Claude reviewing Claude shares a training set, a house style, and a set
of blind spots — it re-derives the reasoning that produced the bug and calls it
verified. Codex fails differently. Point it at the same code and it finds what
Claude cannot see, because the two miss different things.

The catch has always been the friction: a second terminal, re-explaining the
task, pasting findings back, deciding which of them are actually true. Trio
removes exactly that friction — and nothing else. One command, five reviewer
perspectives in parallel, every finding adjudicated against the code, and a
verdict you can trust because it refuses to round itself up.

What you get for it:

- **Bugs a self-review does not catch.** A different vendor's model with
  uncorrelated blind spots — the single highest-yield reviewer you can add.
- **No coordination cost.** Codex is read-only by construction. No worktrees,
  no merge conflicts, no diff-approval queue. Adding a reviewer costs the
  review and nothing more.
- **No false comfort.** A run that hits the pass ceiling with findings open
  reports `ceiling_reached`, and a crashed lens makes the run partial. Green
  means green.
- **No new bill, no new account, no telemetry.** Your Codex, your OpenAI plan,
  your rate limits. Trio ships no credentials and phones nowhere.
- **A record you can hand to somebody.** Every run promotes both sides —
  Codex's findings and Claude's adjudication, disagreements included — to dated
  files in `Docs/Audit/`.

Against the alternatives:

| Instead of…                                    | What you get there                                                                            | What Trio does differently                                                                                              |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| A self-review pass or a reviewer subagent      | Fast and free, but correlated blind spots — the reviewer rationalises what the author decided | A different vendor's model, uncorrelated failure modes                                                                  |
| Multi-agent setups where every agent can write | Competing edits, worktrees, merge conflicts, diff-approval fatigue                            | Exactly one writer. Codex is `--sandbox read-only`, hardcoded — no coordination problem to solve                        |
| Linters, type checkers, SAST in CI             | Deterministic and cheap, but bounded by their rule set                                        | Findings a rule set cannot express — "the README promises this flag and the code ignores it"                            |
| Running Codex yourself in a second terminal    | The same second opinion, if you carry the context by hand each time                           | The handoff is automated: scoped briefs, parallel lenses, a pass-2 conversation that shows Codex its own prior findings |
| One-shot "LLM as judge" review                 | A verdict, with no standard for accepting it                                                  | Every finding is adjudicated — confirm · refute · downgrade · escalate · duplicate — a refutation must cite code, and anything not yet adjudicated reads `unreviewed`, never `confirm` |

Two things make the difference in practice.

**Confidence is not evidence.** A raw second opinion is noisy — plausible,
confident, and sometimes wrong. Trio never hands you that. Claude rules on
every finding against the actual code, and refuting one requires citing what
disproves it. Findings come back confirmed, downgraded, refuted, or merged as
duplicates, so what reaches you is the part that survived scrutiny — not a
list to triage yourself.

**Pass 2 is a conversation, not a re-run.** Codex sees its own prior findings,
the diff of what changed, and which findings were declined and why. It can
agree, push back, or tell you what the fix broke. That is the pass where the
subtle regressions surface, and it is the one you cannot get by asking a fresh
reviewer the same question twice.

---

## Design notes

**Codex is strictly read-only.** `--sandbox read-only`, hardcoded, not a
setting. Codex reads, reasons, and reports; Trio does all writing. Which means
no worktrees, no merge conflicts, and no diff-approval gate to get wrong.

**Nothing about Codex is hardcoded.** Models and reasoning efforts are read from
Codex's own `models_cache.json`, which Codex refreshes from OpenAI. A new model
appears in your control panel without a Trio release. A drift guard checks that
every flag Trio relies on still exists, and refuses to start with a clear warning
rather than failing three minutes into an audit.

**The loop never talks to the view.** Both agents write to one append-only event
log; the pane tails it. Kill the viewer mid-run and the audit carries on.

**Strict where the author is still there, forgiving where they are gone.** The
two ends of adjudication run opposite policies on purpose. Submitting it is
all-or-nothing: refusing costs nothing, because whoever submitted it still has
the data and can send it again. Reading it back is per-entry and salvages what
it can, because by then the author is gone and a rejected verdict is work
nobody can recreate — one bad entry must not discard the sound ones beside it.
Anything that does not survive the read lands on `unreviewed`, never on
agreement.

**No network calls of its own.** The viewer binds `127.0.0.1` only. Codex talks
to OpenAI on your credentials; Claude talks to Anthropic on yours. Trio talks to
nobody, and there is no telemetry.

**One run at a time, and cancel means cancel.** A run claims `.trio/active` by
exclusive creation, so two starts cannot race into the same directory — the
second is told which run is already in flight. `/trio:cancel` writes a
cancellation token, stops the run process, and records the `cancelled`
verdict; the first verdict written wins, so a worker finishing late can never
overwrite it.

---

## Development

No dependencies, no build step. Node 18.18 or later. Tests are split by what
they cost to run:

| Command                    | Runs                                                              |
| -------------------------- | ----------------------------------------------------------------- |
| `npm test`                 | `tests/unit` and `tests/integration` — in-process, the everyday run |
| `npm run test:process`     | `tests/process` — spawns the CLI against a fake Codex; slow        |
| `npm run test:all`         | all three, which is what CI runs on Linux and Windows             |
| `npm run test:live`        | `tests/live` — your real Codex, real tokens; skipped unless `TRIO_E2E=1` |

---

## Credits

Trio is glue. The intelligence belongs to two other teams:

- **[OpenAI Codex CLI](https://github.com/openai/codex)** — the reviewer.
  Every lens is a `codex exec` process
  ([docs](https://learn.chatgpt.com/docs/codex/cli)), on your own account.
- **[Claude Code](https://claude.com/claude-code)** by
  [Anthropic](https://www.anthropic.com) — the author, the adjudicator, and
  the host Trio plugs into
  ([installing plugins](https://code.claude.com/docs/en/discover-plugins)).

Neither project is affiliated with Trio, and Trio ships no credentials for
either. If something here misrepresents what Codex or Claude Code does, that
is a bug — please open an issue.

---

## Licence

MIT — see [LICENSE](LICENSE).
