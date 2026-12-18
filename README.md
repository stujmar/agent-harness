# Running local agents

## initial setup

Install ollama

```BASH
export HOMEBREW_CASK_OPTS="--appdir=$HOME/Applications"
```

Install/run LLM

```BASH
ollama run qwen3:14b 
```

Check it is exposed

```BASH
curl http://localhost:11434/api/tags
```

Test it out 

```BASH
curl http://localhost:11434/api/chat \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen3:14b",
    "messages": [
      {
        "role": "user",
        "content": "What is the capital of France?"
      }
    ],
    "stream": false
  }'
```

`brew install ollama && ollama run qwen3:14b`

## running the server

Uses pnpm. `harness/.npmrc` pins Node 22.22.0 (the Strands TypeScript SDK won't run on Node 18), so pnpm runs the server on that version regardless of your shell's Node. Ollama must be running with `qwen3:14b`.

```BASH
cd harness
pnpm install
pnpm start         # http://127.0.0.1:8000
```

Then open `http://127.0.0.1:8000`. Each reply's stats are saved as a timestamped JSON file in the working folder's `logs/` folder (git-ignored). Opening `index.html` directly still works, but nothing gets logged.

Each agent-mode conversation has its own private `.local-agent-chat-<number>.jsonl` log in the
selected working folder. The **+** button next to the folder picker (or **New chat**) starts a
fresh conversation, log, and timing chart without changing project files. Use **Agent
conversations** in Settings to reopen an archived transcript and its chart.

The chart adds up active reply time across the conversation, including work before and after the
router pauses for user input, but excludes time spent waiting for the user. A reply continues if the
browser closes; if the harness stops mid-reply, the partial turn is marked interrupted on restart.
The router resumes with completed text turns, not prior internal tool state. Selecting another
working folder loads that folder's history; folder selection resets on harness restart. Existing
`.local-agent-chat.jsonl` journals remain readable, and the matching older journal in the repo's
`logs/` folder is copied on first access if the workspace has no journals yet.

Journals contain full chat content, including attached text sent to the model. Keep them local; they
are not redacted or automatically pruned. If an active journal is deleted while the harness is
running, its next write restores the transcript held in memory and logs a warning. Other write
failures still require fixing the working folder and restarting the harness. Older diagnostic traces are not imported. Simple mode
still talks directly to Ollama and its transcript is browser-only.

Command-line flags:

- `pnpm start` logs every request that reaches `/api/chat` or `/api/fanout`, with its outcome and timing.
- Every server start creates a private `logs/YYYY-MM-DD_<ULID>.jsonl` diagnostic trace inside the working folder,
  even without `--verbose`. Each log folder is self-contained: the trace and `logs/session.json` travel with the project.
  The date prefix uses UTC, matching trace timestamps, so filenames sort by date.
  Values that stay the same for the whole run are not repeated on every line. `logs/session.json` maps each trace
  file to its session: the pid, start time, working folder, model, verbose flag and each agent's system prompt and
  tool list. Choosing another working folder starts a new session in that folder.
  The traces record request/session IDs, model timings,
  tool inputs/results, replies, command output, plan execution/reviews, retries and stops.
  Large text fields are capped at 12,000 characters and marked as truncated. Errors include stacks;
  file-tool failures returned as text are flagged as failures rather than just successful tool calls.
- `pnpm start -- --verbose` (or `-v`) also prints detailed agent activity to the terminal.
- Successful chat history, plan, ticket and workspace polling is silent in both file and terminal logs; failed requests
  and premature disconnects are still logged.
- Traces redact common credential keys and bearer tokens, but can still contain private project
  content. Keep `logs/` local and inspect/redact before sharing. Files are owner-readable/writable
  only; old trace files are not automatically deleted. The agent file tools, the file list and folder
  clearing skip `logs/`, so it stays out of the project's files and is not archived with them.
- Restart the backend after code or agent-setting changes. Existing sessions do not reload prompts.
- If startup reports `EADDRINUSE`, another process owns port 8000. Inspect it with `lsof -nP -iTCP:8000 -sTCP:LISTEN`, stop the old backend, then restart; only one backend can use that port.
- `node server.js --help` lists the options.

## agent harness (Strands + Express)

The same server also exposes the agent routes below.

Routes:

- `POST /api/chat` with `{ "message": "...", "sessionId": "optional" }`. One router agent per session. It answers directly, or calls the agents listed under `tools` in its settings (see below).
- `POST /api/fanout` with `{ "task": "...", "agents": [{ "name": "...", "systemPrompt": "..." }] }`. Spins up several fresh agents in parallel on the same task. Omit `agents` to run every agent whose settings say `"fanout": true` (at most 8 agents per request).
- `GET /health`

```BASH
curl -s localhost:8000/api/chat -H 'Content-Type: application/json' \
  -d '{"message":"Ask the critic to review: launch with no testing.","sessionId":"demo"}'
```

All agents, including QA, nested agents and fan-out specialists, receive shared read-only workspace tools automatically:

- `get_working_directory`: shows the currently selected working root.
- `list_files`: lists files and folders recursively; omit `folder` or use `"."` for the root. Paths returned are always relative to the working root, including when listing a subfolder. Results are paginated (200 entries); use the returned `start` offset to continue.
- `read_file`: reads a listed path; use `start` to continue beyond 8,000 characters. Empty files, whitespace-only final pages and offsets at or beyond EOF return an explanatory note rather than a blank tool message.
- `search_files`: grep-style literal text search with root-relative file paths and line numbers; optionally set `folder` and `case_sensitive`. Up to 100 matches are returned. Narrow the search when its limit is reached.

Failed listings, reads and searches return Strands tool errors to the model so it can correct the path or try another tool without restarting the invocation. They do not count as successful inspections for QA.

The root starts as `working/` in the repo root, or the `WORK_DIR` environment variable. The folder button beside the chat mode toggle picks another one (a macOS folder chooser; the server remembers the choice until it restarts). Use `index.html`, not `working/index.html`, for a file at the selected root. Tool responses identify the current root, including after a folder change; failed reads tell agents to list it rather than assume the files were not provided. `planning/` holds runner-owned records inside this root; project development and inspection stay in the same root, not outside the working directory.

Hover over the **Working directory** panel (or tab to its trash button) to clear it. After confirmation, files, plans and tickets move to a recovery folder in `~/.local-agent-workspace-trash/`; the panel shows its path. To restore them, move them back to the working folder. Chat history and the working folder itself stay in place. Clearing is blocked while agents are active and for protected directories such as the home folder and Git checkout roots.

Listing/search skip `.git`, `node_modules`, `.venv` and `__pycache__`, do not follow symlinks, and cap traversal at 10,000 entries. Search skips binary files and files over 1 MiB and reports omissions/limits; known files can still be read directly. Paths resolving outside the root, including symlinks, are refused. Read-only access is shared; write and terminal tools remain agent-specific. No additional dependencies or shell grep are needed.

The developer can ask the designer for focused visual guidance and the web search agent for
documentation, then save and verify the work itself. QA retains test-only writes; the planner
retains planning-only writes. QA-to-developer fixes go through the plan runner rather than
recursive agent calls. Each agent is told its actual available tools. The backend verifies
working-root access at startup; it does not elevate OS permissions. Command restrictions are
mistake guards, not a sandbox: commands run with the backend user's OS permissions.

The designer can save text deliverables such as stylesheets, HTML prototypes, design tokens and
design specs with `write_file`. It can also create original assets with `render_png` (local Canvas 2D drawing code
using `ctx`, `width` and `height`) and `write_svg` (self-contained SVG source). PNGs are saved as
binary images, not base64 text. Both tools enforce working-root paths, dimensions of 1-2048 pixels
and visible content. SVGs need explicit integer width/height and cannot reference external resources.
Canvas code is local execution, not a security sandbox. `write_file` refuses binary asset extensions.
Root-level task files such as `06-task.md` and `TASK-1.md` are also refused: plan steps and tickets belong under `planning/` and are managed by the planner and ticket workflow.
Nested designer writes count toward the developer's deliverables.

QA, design QA and the tech lead have `validate_assets`, which decodes PNG/SVG files and reports
dimensions, visible pixels and uniform-colour warnings. The runner independently validates listed,
saved and literal locally referenced PNG/SVG assets and automatically adds independent design QA,
even if the plan omitted it.
A reviewer cannot override an invalid image with `GOOD`. These are structural checks, not a claim
of screenshot-based visual inspection; design QA also reads SVG source and consuming code.

Overlapping requests for the same session are refused with HTTP 409, as are folder changes while
agents are active. A second plan run cannot write over an active one. Wait for the current request
to finish before retrying; unrelated sessions can still make requests.

## agents

Every agent lives in its own folder, `agents/<name>/`, with a `settings.json` and its icon (an `.svg`) next to it. The harness reads the folders when it starts, and the chat page reads the same files through Vite, so each agent is defined in one place. Adding an agent is a new folder, plus its name in the `tools` of whichever agent should call it. Restart the harness after editing a settings file; the page reloads by itself.

| Agent | What it does |
| --- | --- |
| `router` | Answers the user, or calls the agents in its `tools`. |
| `web_search_agent` | Searches the web and reads pages (`web_search`, `fetch_page`). |
| `file_agent` | Lists, reads and writes files in the working folder (`list_files`, `read_file`, `write_file`). |
| `planner` | Breaks a goal into ordered steps, with risks and open decisions up front. |
| `qa-reviewer` | Reads and searches the working folder itself, writes tests and runs them; reports GOOD, NEEDS WORK or BLOCKED with findings and test results. |
| `scrum-master` | Translates validated plans into saved task tickets; also selects an eligible executor for stalled work. |
| `tech-lead` | Reviews and adjusts plans when requested, researches failures, and prepares unfinished legacy steps. |
| `designer` | Makes visual decisions and creates original Canvas PNG and SVG assets. |
| `design-qa` | Independently reviews design work and validates actual PNG/SVG assets. |
| `writer` | Produces prose and saves requested text files outside `planning/`. |
| `researcher`, `critic` | Facts and weaknesses in a draft or plan. |

Built-in `/api/fanout` specialists use read-only workspace tools, including Writer; file-saving
capability applies to Writer when it executes a plan task.

```json
{
  "name": "planner",
  "description": "What it does. The router sees this when it decides whether to call the agent.",
  "systemPrompt": ["One sentence per line,", "joined with a space."],
  "tools": [],
  "fanout": true,
  "steps": { "start": "Working out the steps", "done": "Made the plan" },
  "frontend": {
    "label": "Planner",
    "title": "Let's make a plan.",
    "icon": "icon.svg",
    "colors": {
      "light": { "color": "#8a5cc7", "soft": "#efe7fa" },
      "dark": { "color": "#b99be8", "soft": "#33284a" }
    }
  }
}
```

- Backend: `name` (must match the folder), `description`, `systemPrompt` (a string, or an array of strings joined with a space), `tools` (built-in tools from `TOOLS` in `harness/server.js`, or other agent names), `fanout`, and optional `steps` (the text the chat page shows when a call to the agent starts and finishes).
- The four read-only workspace tools and workspace-discovery instructions are added by the harness, so they do not need to be repeated in each agent's `tools` array. Existing declarations are deduplicated.
- Frontend (optional): `label` in the reply-time chart, `title` and `icon` for its chat panel (leave them out for no panel, like the router), and `colors` for light and dark mode.

## plans

The chat uses one column initially, adds status graphs on the right when agent timing or reply stats
are visible, and shows `planning/plan.md` as sanitized HTML in a left column as soon as it exists.
The chat narrows as columns appear; small screens stack the panels. Each column scrolls independently
on desktop, with the chat composer pinned at the bottom.

Dark mode uses a compact, edge-to-edge workspace with thin panel dividers. Ticket lanes scroll
independently so the composer stays visible even on a long board. The theme follows your system
preference until you choose light or dark mode in the toolbar.

The plan viewer refreshes once a second. Click a markdown step link to read it, then use the back
button to return to the overview. Colored markers beside changed markdown blocks identify their
editing agents (hover for names), using the same theme-aware colors as the status graphs.
While the plan panel is open, a working-directory tree appears below the graphs. Expand folders to
inspect them; the tree refreshes automatically, excludes the root `planning/` folder, and shows
symlinks without following them.
Authorship tracks actual agent and plan-runner writes since the harness started; pre-existing content
and external edits have no inferred author. `GET /api/plan?file=plan.md` returns the selected planning
file's content and per-line authors, or `plan: null` when it does not exist.

The frontend starts in agent mode; the chat-mode toggle can still switch to simple mode.

Ask the router for a plan and the planner saves `planning/plan.md` and its linked step files
in the working folder. If the overview is missing, the harness retries it once with the
original goal, then requests any missing step files individually. If the overview is still
missing or validation fails after repair, chat reports the failure instead of offering to
run the plan. Once the plan is ready, ask the router to carry it out with `run_plan`.

For new software plans, the planner aims for one working end-to-end example first. A short
`Type: verification` step should run the prototype with representative input and check an
observable result before adding refinements. Later iterations improve one behavior at a
time and repeat the check. Recovery must retain explicit `Verify` commands. Unsupported
runtimes need an explicit limitation, not a claim that the prototype ran.

After validation, the scrum master proposes 1–8 ordered, independently
reviewed tickets. Tickets list at most two deliverables each; a setup command such as dependency
installation can be its own verification ticket. The original plan stays in `planning/`, while
the task execution plan and ticket Markdown are saved under `planning/atomic/` only after every
step's breakdown validates. Each ticket
passes its own review before it is marked done. The parent step is marked done only after all its
tickets pass, including the final ticket's review of the original acceptance criteria. Original
deliverables, explicit verification commands and reviews must remain covered. During breakdown,
`node_modules` and `.venv` entries are installation requirements, not files to write. When
the parent lists them, the group must include a `Verify` command and the final review must
confirm installation. Authored files (including manifests) remain required. Invalid breakdowns
receive one correction attempt, followed by tech-lead guidance. If only oversized tickets remain,
Scrum repairs just those tickets instead of regenerating the backlog. Designer proposals that use
`type: "design"` are normalized to `implementation` before validation; the designer assignment and
design review are unchanged. The harness also adds any original reviews the final ticket leaves out,
and strips an echoed `# Step N:` prefix from ticket titles. Ticket generation and local breakdown advice run without tools, using the
supplied context instead of workspace searches or external research. If unsupported
verification commands are missing or unsupported, Scrum gets one command-only repair attempt using
concrete local capabilities, without rewriting the tickets. An exact read-only `npm list`/`npm ls`
check recorded as the entire ticket Context can be used as Verify without an agent retry. Command
repair runs before oversized-ticket repair, so mixed
command and deliverable errors do not prevent splitting. If oversized
tickets remain, Scrum repairs each affected ticket without rewriting the rest, which can add tickets
beyond the initial limit. If a split omits the original ticket's exact `Verify` command, the harness
retains it in a final verification-only ticket after that split's replacements, with the original
acceptance criteria and reviews. Per-ticket subset checks do not replace the combined check.
If an otherwise valid proposal omits the parent's exact `Verify` command (including when it embeds
it in a longer command), the harness retains the standalone check in a final verification ticket
without regenerating the proposal. This extra check may exceed the initial eight-ticket limit.
Missing deliverables still reject the split. Verification-only work may inspect earlier ticket
outputs without claiming to rewrite them: during split recovery, paths already created by earlier
non-verification tickets are retained as inspection requirements rather than new deliverables.
If an implementation or scaffold split is invalid, the harness can partition up to eight listed
deliverables into bounded tickets while retaining the combined check. If a valid-sized proposal
only needs decision checks moved to verification tickets, the harness performs and validates that
split directly; the extra checks do not count against the initial eight-ticket limit.

`planning/breakdown-checkpoint.json` stores validated steps and the current unfinished proposal.
Once a batch of tickets is received, the harness atomically saves it before requesting corrections,
including intermediate repairs within the step. On retry it revalidates the saved specifications.
For errors on individual tickets it requests only those replacements and keeps unaffected siblings
in order; errors involving the whole group can require a revised group. Drafts are not executable.
The checkpoint is removed after publication. If the original plan changes, archive the stale
checkpoint before starting a new breakdown.

Existing plans with tickets, run history or non-pending steps retain their original one-ticket-per-step
workflow; they are not automatically migrated or rewritten. Changes to an original plan after
atomic ticketing stop execution explicitly instead of running stale tickets. Approved-plan continuations such as
`proceed`, `resume the plan` and `go ahead` invoke the runner directly, without a standalone
developer call outside ticket tracking.
You can also ask the scrum master explicitly to translate an existing plan into tickets.
Explicit requests such as "Have the tech lead look over the plan and make any needed adjustments"
go directly to that agent, with the result retained in chat context; they do not start execution.
The tech lead can save planning-only adjustments and validate them, but cannot write application code.

The timing graph attributes nested calls to the innermost active agent, then returns to its
parent. Designer and search work inside a developer call therefore have their own live slices.
The total above the chart shows minutes and seconds (`01:30` for 90 seconds), adding an hours
field when the reply reaches an hour (`01:00:00`). Per-agent times stay in seconds.

The harness validates agent capabilities before accepting a plan. Application-code steps belong to
the developer; the designer can save design files and assets or make text-only design decisions.
A pending step that lists files but names an agent without write tools is reassigned to the developer
automatically, both after planning and when `run_plan` starts. QA review is added and design review
is kept; `Review: design` uses the independent design QA agent. If other validation
problems remain, the planner receives an explicit repair request that preserves the
existing goal, step order and completed work rather than replacing the plan.

### How a ticket moves through development and QA

1. Scrum gives each ticket a local acceptance criterion. For example, one scaffold ticket can create
   `src/` and `public/`, another can add an `index.html` with a named application container, and a feature
   ticket can implement an interaction with an observable result. The final ticket checks the original
   combined outcome. The runner rechecks earlier paths and stops acceptance if a required parent
   deliverable has disappeared or changed from a directory to a file or vice versa.
2. The executor receives the current ticket, its acceptance criterion, and any incoming handoff.
   The runner checks saved files, directories and the exact required `Verify` command before QA.
   A ticket stays in progress until its reviews pass. This status has no bearing on the evidence.
3. QA receives filesystem observations and recorded checks. Each step's Markdown review preserves
   the evidence for the UI and the planner. The runner gives QA one correction turn if it overlooks
   the supplied evidence. An incomplete review keeps the work saved and unaccepted.
4. An observed unmet requirement goes back to the developer as `Bug: [blocking] ...` or
   `Bug: [critical] ...`. QA verifies the correction and explicitly reports `Ticket: BUG-N FIXED`
   before the runner closes the bug. Unmet requirements stay on the current ticket.
5. When the current work passes, QA can return `GOOD` with a line such as
   `Follow-up: [low] README.md, document the public folder, check the example path.`
   The runner records it in the existing bug log and an open `BUG-N.md` ticket. High, medium and
   low priorities are non-blocking. The next ticket receives the reference. These follow-ups remain
   backlog items until separately addressed.
6. Accepted tickets stay done on resume. A parent is done only when all its tickets pass.

Each execution allows two more writes than the number of listed paths. Each task has an initial
execution and a direct correction. A persistent developer defect can get one tech-lead diagnosis
and one final correction. On timeout Scrum can break the remaining work into smaller pieces once.
The runner saves partial writes, fingerprints and the shared ten-minute agent time budget in
`run-state.json`. Repeating `proceed` does not reset the budget.

### npm audit follow-ups

For a successful standalone `npm install`, `npm i` or `npm ci` with vulnerability warnings,
the coordinated runner opens a high-priority follow-up and checks the current audit in the
recorded command folder. This requires a local package.json and package-lock.json.
If findings remain, the runner can update the dependency tree and lockfile once using
`npm audit fix --ignore-scripts --no-force`. It repeats the audit after the attempt and
runs `npm ls --depth=0`. Recovery uses up to 90 seconds of the existing task budget.

A clean audit and valid dependency tree close the ticket. Remaining advisories stay open
for review and do not independently block an installation-only task. A failed tree check
or unmet clean-audit requirement prevents acceptance. QA still checks other requirements.
For a previous review paused on npm vulnerabilities, use `proceed` to request one recheck
even at the review limit. Changing the manifest or lockfile allows fresh evidence.
This recovery excludes global installs, prefix/workspace flags and chained commands.

Tickets are named `BUG-N.md` and contain `Priority`, `Status`, `Step`, `Assigned`, `Blocked by`,
`Finding`, and `Technical review`. The MVP assigns QA bugs to `developer`. Dependencies default to
`none`; edit `Blocked by` to links such as `[BUG-2](BUG-2.md), [BUG-3](BUG-3.md)` when needed.
Only tickets whose dependencies are fixed are dispatched. Missing links, cycles, and unresolved
dependencies stop explicitly; cross-step dependencies are not automatically dispatched out of order.
The runner preserves existing ticket edits and closes only tickets QA explicitly verifies. BUG
tickets move through `open`, `in progress`, `review` and `fixed`; failed verification returns them
to `open`. Interrupted in-progress/review tickets are recovered on the next run. TASK tickets track
the active executor, review and tech-lead escalation phases.

A writer-capable executor cannot pass with only a claim of success: it must save files or run
verification commands. QA sees the executor's recorded command results as well as saved files.
Feature tickets, saved JavaScript, TypeScript, Python and Go code on implementation tickets,
or a Done when condition requiring tests,
requires actual QA test runs; saying
`Tests: not applicable` is not enough, and zero discovered tests do not count as verification.
QA gets one verification retry, retaining inspection/search evidence from its first invocation.
The runner builds an inventory from the ticket's `Files` and recorded writes. It checks path types
on disk, lists up to 25 entries per requested directory and records file sizes in the review.
QA can inspect complete UTF-8 text directly in the prompt regardless of extension, including files
like `App.vue`, `.editorconfig` and `bin/start`. The preview budget is 3,000 characters per file
and 9,000 total. For content requirements, inspect each omitted or truncated file separately.
Use a relevant `Verify` command for binary contents. PNG and SVG assets still require validation.
An inventory proves presence and type. QA still checks behavior, test results and bug fixes.
If an earlier version exhausted review attempts over missing inspection evidence, `proceed` can
review the unchanged checkpoint once with the new inventory within the existing time budget.

`Type: scaffold` creates initial files or folders for later work. The runner records `node --check`
for each listed JavaScript file and uses Python 3 to compile listed Python files without executing them or writing bytecode. QA checks this task's acceptance criteria without demanding features
assigned to later tickets. Syntax and file existence do not prove browser loading or initialization.
If the scaffold promises runtime behavior, specify a supported `Verify` command that exercises it,
or have QA run a recorded behavioral test; QA must judge whether the check actually covers the
requirement. When a required browser check cannot be performed, QA reports an incomplete review,
not a passed test or an invented product bug. The harness does not provide browser automation.
`Type: feature` delivers specified behavior and requires QA and a nonzero behavioral test run,
including for tasks without listed files. Later features and bug fixes remain tracked separately.
For tasks with no file deliverables or bug tickets, a successful recorded run of the required `Verify`
command counts as inspection evidence regardless of task type. QA still judges whether it covers the
acceptance criteria, and feature tasks still require behavioral tests.
If a file-free implementation ticket uses a single supported command as its entire `Done when`
and has no `Verify`, QA can use the latest matching successful run on that ticket, including an
“up to date” result. The runner never executes acceptance text. A duplicate label or earlier
ticket alone cannot establish completion. Use `proceed` for one fresh QA review if the previous
runner exhausted retries asking to read the step despite this command evidence.
For a simple file-creation
criterion such as `The file is created` or `index.js exists`, QA may use the runner's regular-file
check and report `Evidence: existence only` if the context has no other requirements; existence
does not establish contents or behavior.
In coordinated runs, missing reviewer investigation or test execution produces `review_incomplete`,
not a developer bug. For atomic tasks the runner saves a pending-review checkpoint and keeps the
TASK ticket with the reviewer. `proceed` retries review of unchanged work without rerunning the
executor, escalating to the tech lead or rewriting the plan. The shared time limit still applies.
The runner allows one explicit resume of an unchanged pending review. A missing credential,
decision, user input or unavailable service is a separate external dependency. Neither a missing
review nor an external dependency triggers automatic replanning.

Executor and reviewer prompts exclude historical Result, Reviews and Bugs sections while retaining
incoming handoffs. The current Context and Done when override handoff suggestions; the planner must
hand on verified information without replacing the next step's task.
`Files` may also list required directories with a trailing slash (for example `src/`); `.` and `./`
refer to the selected working directory. Mark each directory with a slash, especially when listing
extensionless files alongside folders. QA-reviewed scaffolds and path creation tasks can reuse files
already present on disk. Ordinary implementation tasks still require recorded writes. An unchanged checkpoint stopped by the old root-directory file check
resumes at QA without repeating the executor or resetting its budget. `write_file` with a
trailing-slash path and empty content creates that folder (it refuses if a file already occupies the path).
Folder writes count toward the write budget and are recorded with their trailing slash. For directory-only
tasks the runner's on-disk checks supply QA inspection evidence, including on retry. QA must still approve
the work and any required `Verify` command must still pass.
A plan cannot list the same path as a file in one step and a folder in another, and `Files` only names
paths that must exist afterwards, so never list a path a step removes. Agents run tool calls one at a
time, so dependent operations run in order.
Asset steps should list concrete file paths under `Files`;
`Files: none` does not excuse failing to create required deliverables. Existing plan validation
problems get one automatic planner repair before execution, preserving completed work.

Steps may declare `Type: scaffold`, `Type: feature`, `Type: decision`, `Type: implementation`
(the backwards-compatible default), or `Type: verification`.
A decision step must list a saved rationale document outside `planning/`; reviewers check that
decision's consistency, not whether the selected framework is installed. Verification steps must
declare one `Verify: <command with arguments>` header. Plan validation rejects commands outside the
terminal tool's supported capabilities before any step runs, and execution must record that exact
command succeeding. `npm list` and `npm ls` can verify local installed dependencies; global and
prefix options are not allowed for these commands.

Commands run directly without a shell. `&&` between commands runs them sequentially, stopping at
the first failure. Every command is checked against the same program and argument restrictions
before any command starts; the whole sequence shares one timeout and capped output. Quoted
arguments may contain literal punctuation (including inline JavaScript); other operators outside
quotes and newlines are rejected. Quoting follows POSIX rules without expansion: single quotes are
fully literal, and inside double quotes `\"`, `\\`, `\$` and `` \` `` are escapes, so a command written
for bash tokenizes the way its author meant. Commands are limited to 1,000 characters everywhere
(plan validation, ticket `Verify` and `run_command`).

Every command passes through one converter before it is validated or run. A command that already
runs is left alone. Otherwise only meaning-preserving rewrites are made: `test -e|-f|-s path`,
`[ -d path ]`, misquoted or over-escaped inline `accessSync` checks, a leading `$ ` and
surrounding backticks become the allowed `node -e` path check, and `ls path…` (no flags) becomes a
`node -e` listing that prints what plain `ls` prints and fails on a missing path. `run_command` reports the converted
form it ran, and a recorded run matches its `Verify` line when both convert to the same command.
Pipes, redirects, `;`, `..` paths, flags such as `ls -la`, other programs and arbitrary JavaScript
are never rewritten and are still rejected. For an
existence check, copy this template and change only the path arguments:

```text
node -e "for (const p of process.argv.slice(1)) require('node:fs').accessSync(p)" index.html style.css script.js
```

For combined file and dependency verification, use a single header such as
`Verify: node -e "for (const p of process.argv.slice(1)) require('node:fs').accessSync(p)" package.json && npm ls three`.
This does not enable shell execution, pipes, redirects or expansion.

Missing paths fail the command. Listed deliverables are already checked by the runner, so
implementation tickets do not need redundant existence commands. `node --test` is for actual
tests, not checking HTML/CSS file existence.

For example:

```markdown
# Step 2: Select browser framework
Agent: developer
Type: decision
Review: qa
Files: docs/framework.md
Status: pending
Done when: One browser-compatible framework and its rationale are documented consistently.
## Context
Compare suitable frameworks and save the selected framework and tradeoffs in docs/framework.md.
```

The runner owns planning records, ticket statuses and run state. Executors and their nested helpers
cannot use file-write tools to change `planning/`; they save project artifacts elsewhere. Changes
to planning metadata do not count as implementation progress. Terminal commands still run with
the backend user's OS permissions; these policies are not an OS sandbox.

Each model call gets up to five minutes for its first nonempty output. Set
`MODEL_START_TIMEOUT_MS` on the backend to change this window (for example,
`MODEL_START_TIMEOUT_MS=360000 pnpm start`). Once output begins, 120 seconds
without another output chunk or tool event triggers the idle timeout. Nested calls
share their activity with the router. The ten-minute task budget and thirty-minute
invocation ceiling still apply. Each response is capped at 2,048 output tokens.

During model silence the chat reports elapsed wait and remaining time every 15 seconds.
These updates never extend the timeout. The trace records first-output latency and
stream progress. Silence alone cannot distinguish loading, queueing and a stalled model.
A first-output timeout pauses the task without asking Scrum to split it. Check
`ollama ps` and the Ollama server logs, then resume with `proceed` if budget remains.
Timeouts abort the model request and cancel the SDK agent. Non-cooperative tools can continue until their own timeout/cancellation
finishes; cancelled invocations retain their cancellation state so later file-tool writes are refused.

Design reviewers receive the step instructions and incoming handoff alongside the agent's reply
and saved-file contents. The planning record is not the deliverable: text-only design steps are
reviewed from their replies, and file-producing steps from their saved work. Missing or unfinished
design work gets actionable `NEEDS WORK` feedback for a retry, not a demand for prior approval.

```markdown
# Plan: Move house

Goal: Move to the new flat by the 20th.

## Steps

1. [ ] Compare three removal firms (agent: web_search_agent)
   Done when: three firms with prices are listed.
   Result:
```

Env vars: `PORT` (default `8000`), `OLLAMA_BASE_URL` (default `http://localhost:11434/v1`), `MODEL_ID` (default `qwen3:14b`).
