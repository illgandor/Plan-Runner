# Plan Runner (VS Code extension)

<img src="media/logo.png" alt="Plan Runner" width="128" />

An agent chat panel that **autonomously drives a master-plan project** — one fresh
context window per step — right inside VS Code. It's the useful core of the standalone
Plan Runner app, minus Electron.

You use the **official** Claude panel (or Codex) for hands-on coding. You switch to
**this** panel when you want the plan to run itself: it runs a step, and when the step's
work is done it tears the session down and starts the next step in a **fresh context
window** — the thing you'd otherwise do by hand with the ＋ new-session button. If a step
needs you (a question, or a command outside the auto-allow list), it asks **in the panel**;
your answer continues the **same** session.

## Where it docks

The panel opens in the activity bar. **Drag the Plan Runner icon to the right-hand secondary
side bar once** and VS Code remembers the spot — so the plan runs alongside your editor
instead of covering it. (VS Code reserves the default secondary-sidebar slot for built-in
chat extensions, so this one-time drag is how a shipped extension gets there.)

## Spec-Driven Development

Plan Runner is the **autonomous execution layer for spec-driven development**: you write the
spec, it drives the build to completion. Point the `master-plan` skill at your spec —
a [Spec Kit](https://github.com/github/spec-kit) or [Kiro](https://kiro.dev) spec, a plan
doc, or any structured intent — and it decomposes it into stepped, window-sized plans; Plan
Runner then executes those steps one fresh context window at a time until the plan is done.

## How it works

- Detects step completion the same way the app does: `PROGRESS.md`'s `NEXT:` pointer
  advancing (the `next-step` skill updates it at close-out).
- Runs on your existing **subscription — no API key**: the Claude **Agent SDK**
  (`@anthropic-ai/claude-agent-sdk`, same as the standalone app) or the **Codex** CLI.
- **Per-workspace toggle** in the status bar: `Plan Runner: On/Off`. On in one project ≠
  on in another. Off means the loop can't start — no surprise autonomous runs.
- **Never advances past stranded work**: a step closes only when its work is committed (and
  pushed, when there's an upstream), and a step won't *start* on a checkout that is **behind
  its remote**, so it can't build on top of someone else's unpulled commits. A clean checkout that
  is only behind is pulled for you (`git pull --ff-only`, with a line in the chat) and the run goes
  on. If the run stops with "Behind the remote", the pull was not safe or did not work, and the
  message says which: commit or discard your changes, rebase or merge a branch that has diverged,
  or fix what git reports. Then Start again.
- **Two-driver (laned) projects** get two more run-start checks: a branch with **no upstream**
  refuses to start and names the fix (`git push -u origin <branch>`), so your work can't strand
  where the other driver can't see it; a branch **behind the trunk** (the remote's default branch)
  gets one warning per run in the chat (never a block) — pull the trunk if the plan or contracts
  changed. Solo projects skip both.
- **The other lanes, in the panel.** On a two-driver project, a line per other lane under the
  status shows that lane's NEXT step, how many steps it has done that your board doesn't show
  (click to list them), and the plan's combined count — read from their pushed branch, so it is
  only as fresh as their last push. Read-only; it refreshes on panel open, after each step, and
  every 10 minutes while idle. Solo projects show nothing.
- **Told when a wait is over.** A run that ends on `WAIT <step>` keeps looking: one quiet `git fetch`
  every 5 minutes, and once that step is done on the default branch or on another lane's branch you
  get one chat line and one notification. It never starts the run for you. It needs no presence
  server; Start, Stop, turning Plan Runner off or closing the window ends it.
- **Owner steps wait for you, not a session.** When `NEXT` is a step whose heading says
  `[owner-gate: yes]`, the run starts no session: it goes to **needs-you** with "<step> is yours".
  Do the step (see `OWNER_TODO.md`), then answer in the panel with what you saw — your answer
  starts the step, with your report at the end of its prompt.
- **A pointer can wait for a time.** `NEXT: <step> — <title> · not before 2026-12-04T15:00Z` (UTC)
  holds that step — no session — until then, and the status says when; Stop cancels the wait.
  A past time runs at once; an unreadable one runs too, and the status says it was ignored.
- At a **plan boundary** the close-out session first audits the finished plan — spot-checking
  each step against the repo and filing a gap step for anything marked done but unmet.
- **Bundles the skills it needs.** The `master-plan` + `next-step` skills are shipped in the
  extension and installed into `~/.claude/skills` (and `~/.codex/skills`) on activation, then
  refreshed once per version. An existing copy is backed up, never clobbered silently; the
  command `Plan Runner: Reinstall master-plan + next-step Skills` forces a refresh.

## A project in a subfolder

One repo can hold several master-plan projects, each in its own folder. The **project folder** is
the one that holds `PROGRESS.md`; the repo's top may be above it. A project at its repo's top works
as it always did.

- **Open Plan Runner on the project folder**, not on the repo's top. In VS Code: *Open Folder*. In
  Orca, add it as a folder, because a plain add takes the repo's top instead:
  `orca repo add --path "C:\path\to\repo\my-project" --kind folder`.
- **One clone or worktree for each running plan.** Two runs in one checkout share a branch and a git
  index. In separate checkouts the projects stay out of each other's way: each has its own step claims
  and its own presence row, and a neighbour's unsaved files or unpushed commits don't hold up your step.
- **The pull is for the whole repo.** Before a step starts, a clean checkout that is only behind is
  pulled, even when the new commits are a neighbour's.
- **The other lanes, and "your wait is over", are read from the default branch**, from this project's
  own `PROGRESS.md`. Work that is only on a lane's branch shows once it lands there.
- **Put the project in the branch name.** Plan numbers repeat between projects, so if you work on
  branches, name the branch `<lane>/<project>/PLAN-NN`. With `<lane>/PLAN-NN`, the second project's push
  is rejected.
- **Both drivers need 0.8.0 or newer.** An older Plan Runner can't see a subfolder project's claims,
  so it could start a step the other driver is on.

## Two engines

Pick the engine in the panel; the rest of the UI stays the same.

- **Claude** (default) — the Agent SDK on your subscription; full model / permission-mode
  selection.
- **Codex** — drives the `codex exec --json` CLI with its own models and reasoning efforts
  (including xhigh), agents, and MCP servers preserved.

The Claude code path is unchanged when Codex isn't selected; the webview and loop are
engine-agnostic, so streaming and the run controls work the same either way. The account
usage meter and its pause gates work on **both** engines — Claude from `claude /usage`, Codex
from the limits it writes to its own session files. Codex has no per-model weekly window, so
that third bar is hidden there and a plain token counter is shown alongside instead.

## Adaptive effort

A plan can pick each step's model and effort itself: `master-plan` asks when it writes the
plan, and on "on" tags every step heading (`[model: sonnet]` `[effort: medium]`). **Tags win**
over the dropdown; an untagged plan runs on the dropdown exactly as before. If a tagged step
errors out or is stuck, Plan Runner retries it **one tier up** — Haiku → Sonnet → Opus → Fable
(Codex tops out at its Opus equivalent) — before it stops for you. A tagged step that just stops
without finishing is **nudged once** on the same model to carry on, and if it stops again it
waits for you; a stop never climbs a tier. Owner-gated steps never escalate or get nudged, and
neither does a step whose last turn ends on a line starting `NEEDS OWNER:` — every step's prompt
tells the session that rule, so a deliberate stop waits for you straight away. Once you reply
during a step (`answer()` sets `ownerReplied`), a turn that then ends without finishing waits on
you for the rest of that step — no nudge.

## Panel features

Basics: engine + model + permission-mode selector, attach-a-file (hands the agent a path to
read), live context-token meter, and streamed thinking + tool calls. Assistant output and
tool results render as **sanitized markdown** — code blocks and **diffs** are colorized with
the editor's own diff theme; long tool output collapses behind a **show more**. The line above
the input shows when Claude is working and how many agents a step has running.

**Ask an agent.** Every agent row has an **Ask** button. It opens a one-line box prefilled with
"What is this agent doing right now, and how far along is it?"; **Send** runs a separate one-shot
Haiku query over that agent's own log (read-only, from Claude Code's projects folder) and shows the
answer under the row. It never interrupts the step or the agent and never touches the step's
session, so it works mid-run, after a run, and on an agent the step is blocked waiting for.

### Run controls

- **Stop after step** — the run toggle, graceful: finishes the current step, then halts cleanly.
  Click it **again** and it becomes **⏹ Stop now** — the escape hatch for a turn that can't
  finish on its own (an unanswered permission card, a wedged stream).
- **Stop now** — halts the whole run immediately, mid-step, without waiting for close-out.
- **Interrupt** — interrupts the turn in progress. Chat only; during a run use **Pause**, which
  is the same interrupt done while holding the step.
- **Pause / Resume** — mid-turn hold on either engine: interrupts the current turn (the session
  or Codex thread is kept) and resumes the same step on demand.

### Leaving it running unattended

- **Usage meter** — live Session, Week (all models) and per-model week account-usage bars, read
  from `claude /usage`; keeps the last good reading rather than blanking on a missing sample.
  The third bar is labelled by whatever model `/usage` names (Fable today), matched by shape so
  a rename can't silently blank it. When a poll fails the bars **dim** and a ⚠ line says why and
  how old the reading is — a frozen meter never passes itself off as a live one.
- **Global pause thresholds** — each bar has its own pause % in ⚙ Settings, and all three apply
  to *every* window/project (VS Code application-scoped settings). The per-model limit is scoped
  to the model you picked — it never holds a run on a different model.
- **Auto pause + resume** — whichever limit crosses first interrupts the current turn (session
  kept) and holds the loop. It resumes only once *every* limit is back under, so a session
  reset doesn't release a weekly hold. (Separate from a manual Pause, which won't auto-resume.)
- **Run caps** — optional, off by default: `maxTurns`, `maxStepsPerRun`, and a `stopAtTime`
  (`HH:MM`) wall-clock cutoff, so a run can bound itself.
- **Needs-you notification** — when a step blocks on a question or a non-allowed command,
  you get an OS notification so you don't have to watch the panel.
- **Stall watchdog** — optional, off by default: a live turn that goes silent for
  `stallNotifySeconds` fires one notification + panel line, so a hung stream is visible before
  morning. Notify-only — the turn is never killed or altered.
- **Auto-skip a question** — optional, off by default: `autoSkipQuestionSeconds` gives an
  unattended question card a countdown and Skips it at zero, so an overnight run doesn't
  strand on one. Questions only, **never** a permission prompt; any interaction cancels it.
- **Run ledger** — one append-only JSON line per completed step at
  `.plan-runner/runs.jsonl` (step id, engine, model, effort, timings). Best-effort: a failed
  write never stalls the loop.
- **MCP button** — lists the servers in your `~/.claude` config with their last-init status;
  authorize, add, remove, or reconnect them via `claude mcp`.
- **Self-update** — polls GitHub Releases and side-loads a newer `.vsix` in place, then
  prompts a reload (stock VS Code won't auto-update a side-loaded extension).

## Presence — who else is on this project (optional, off by default)

An advisory light under the status line: `● sam · P03-S04 · 2m ago`, or "only you on this
project". It talks to a **presence server you host yourself** — a small Node-stdlib service
(no deps, no database) that lives in [presence-server/](presence-server/) and is never bundled
into the `.vsix`.

- **Off unless *you* configure it.** There is no default server and no default token. With
  `planRunner.presenceUrl` / `planRunner.presenceToken` empty — how it ships — presence opens no
  socket at all. Nothing in this repo points at anyone's server.
- **Nothing about it is load-bearing.** Every call has a 5s timeout and every failure is
  swallowed: a dead, slow, or misconfigured server can't block, delay, or fail a step. The worst
  case is a light that shows nothing.
- **Identity is your git remote**, normalized to `github.com/owner/repo`, so two clones on two
  machines agree which project they're on. No remote → `local/<folder-name>`; not a repo → no
  presence.
- **It heartbeats only while the panel is visible** (60s during a live run, 300s otherwise), so
  last-seen always under-reports. An empty row means "no evidence here", never "nobody worked
  on it".
- **"Running" means a turn is actually in flight.** A step that stops to ask you something reads
  *waiting*, and one held on the usage gate reads *paused* — so a run that stalled overnight never
  looks like one still working.
- **Dashboard**: open the server's own URL in a browser for every project it has heard about,
  plus an **Account usage** row per person — session and week %, their pause limit, and how old
  the reading is. Useful when two people share one plan.
- **The shared token is the whole boundary.** Anyone who has it sees every repo name and every
  usage row on that server. Keep the port on a private network (Tailscale or WireGuard);
  exposing it to the public internet is unsupported.

Setup, the systemd unit, the state file, and the wire protocol:
[presence-server/README.md](presence-server/README.md).

## Run it (development)

```
cd "Plan Runner Extension"
npm install
```

Then open this folder in VS Code and press **F5** — that launches an Extension
Development Host. Open a master-plan project folder in it, click the Plan Runner icon in
the activity bar, toggle it **On** (status bar), and hit **Start**.

Requires the `claude` CLI logged in (same as the standalone app); the `master-plan` /
`next-step` skills are bundled and installed for you on activation. For the Codex engine, the
`codex` CLI logged in.

Gates before you ship anything: `npm test` (unit — never bare `node --test`),
`npm run check:syntax`, `npm test --prefix presence-server` (the server is its own package),
and `npx vsce package`.

## Install as a real extension (no F5)

Build a `.vsix` and side-load it, so it loads in every VS Code window automatically:

```
npx vsce package                                        # -> plan-runner-<version>.vsix (~7 MB)
code --install-extension plan-runner-<version>.vsix --force
```

Then **Reload Window**, open any project, and click the Plan Runner icon (see
[Where it docks](#where-it-docks) to move it to the secondary side bar).

**Update after code edits:** re-run the two commands (`--force` overwrites), Reload Window.
For released builds the panel **self-updates** — it polls GitHub Releases and offers to
side-load the newer `.vsix`. It's a **Windows-only** build right now (the `claude` binary is
resolved from your PATH install, not bundled); cross-platform is a non-goal.

## Plan Runner on Orca

The same panel also runs as an [Orca](https://github.com/stablyai/orca) plugin (Orca
1.4.315 or newer, below 1.5). One plugin drives every workspace you have open in Orca.

**Install** from the `orca` branch of this repo:

```
orca plugin install illgandor/Plan-Runner --ref orca
```

Orca prints the plugin's permissions and a fingerprint. **Approve it in Orca** (Settings →
Plugins, or re-run the command with `--approve <fingerprint>`). Then open the Plan Runner
panel and toggle a master-plan workspace **On**.

- **Updates.** The plugin updates itself from GitHub, only between steps: it lets the
  current step finish, installs, and resumes the runs it stopped. Set **Updates** to
  *Notify only* in the plugin's settings to get an **Update now** button instead. If a new
  version asks for more permissions, it waits for you to approve it in Orca.
- **Keep Orca's own Update behavior on Check** (Settings → Updates), not Install. Install
  mode restarts Orca on its own, which kills a step mid-turn; that project then waits for
  you with "the worker restarted mid-step".
- **Either runtime works** — Orca's built-in Node or its Bun runtime.
- **Settings are imported once from VS Code** the first time the plugin starts (the panel
  says which). After that the two hosts keep separate settings. The presence token comes
  across only when Orca keeps secrets in the OS keyring; otherwise the panel asks for it.
- **Environment overrides are not read** on Orca: `PLANRUNNER_CLAUDE`, `PLANRUNNER_CODEX`,
  `CLAUDE_CONFIG_DIR` and `CODEX_HOME` only work in the VS Code build. The `claude` and
  `codex` CLIs are found on your PATH as usual.

## License

[Apache-2.0](LICENSE) — repo source only. The `claude` binary is external (resolved from your
PATH install, not bundled or redistributed). See [NOTICE](NOTICE).
