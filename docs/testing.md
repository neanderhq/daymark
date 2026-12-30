# Verification

Run `pnpm verify` after [development setup](development.md). This preserves the
existing app tests and build, and adds the common repository policy check.
TypeScript is the existing static gate; this migration does not introduce a new lint ruleset.

The email and password-link tests in `tests/booking-emails.test.mjs` run the real
booking code against a database. Point `DAYMARK_EMAIL_TEST_DATABASE_URL` at an empty
local database whose name contains `test`. Without it, those tests are skipped.

## CI gates

- **policy** checks repository identity/files, runtime pins, immutable action pins,
  read-only permissions and the production verification entry point.
- **app** runs the source checks and existing app-specific assertions.
- **Runtime security** (the `production` job) builds the real Docker image,
  scans it with checksum-verified Trivy, initializes a disposable PostgreSQL
  service and runs `pnpm test:production`. The alias preserves `test:template`.
- **Dependency audit**, **Dependency review** and GitHub CodeQL remain required.
  Runtime and dependency scans also run daily. Existing additional deployment
  checks remain in their separate workflow where present.

- **Required clone Codex review** verifies the signed verdict for the exact
  repair pull request, its base and its head. GitHub enforces it through the
  organization ruleset.

### Shared review gate verification

The organization ruleset applies the pinned shared workflow to Daymark's
protected `main` branch. The workflow verifies a signature over the repository,
PR number, base SHA, head SHA and verdict. The workflow's source and pin are
public. [Effective branch rules](https://api.github.com/repos/neanderhq/daymark/rules/branches/main)
· [Pinned verifier](https://github.com/neanderhq/starter-nextjs/blob/1b324e573b3d228c5bba698bdd9bc7643dff12b8/.github/workflows/clone-codex-review.yml)

The [verification evidence](daymark-review-evidence.md) records the exact
pinned workflow, Daymark’s effective rules and the same-commit test results.

On December 11, 2026, GitHub ran the required workflow on two Daymark pull
requests targeting `main`. It waited when the test draft had no verdict, passed
after Clone Lab signed a verdict for that exact draft and commit, and failed on
the migration PR's signed block. The test draft had auto-merge disabled.
[Signed pass](https://github.com/neanderhq/daymark/actions/runs/48691609373)
· [Signed block](https://github.com/neanderhq/daymark/actions/runs/48691154180)

A local replay of the pinned workflow's verification step used disposable test
keys and simulated GitHub responses. Only a valid signature for the full
current tuple produced a pass. No signature, an invalid signature, or a
signature for a different repository, PR, base or head failed. A valid block
took precedence over a valid pass for the same tuple.

The same active ruleset requires `app` as a strict required check
(`strict_required_status_checks_policy: true`). Daymark’s repository ruleset
also uses strict checks. After a merge through GitHub advances `main` beyond a
repair’s branch, GitHub blocks that repair until the branch incorporates the
new base. That update changes the repair head and starts a new required
workflow. Its verifier checks a fresh signature bound to both new commits.
[Daymark’s effective rules](https://api.github.com/repos/neanderhq/daymark/rules/branches/main)
· [GitHub’s strict check requirements](https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-status-checks-to-pass-before-merging)

The shared verifier recognizes the standard Daymark repair branch. Outside
that branch it checks the head and the PR’s commit messages for generated
repair markers. It blocks a review that cannot establish the full history for
the current PR, base and head. In a second live routing test draft, GitHub’s required workflow
rejected an unsigned generated repair marker below the tip of an ordinary
branch. A local replay of the workflow entry point also rejected generated
Daymark and Clone Lab markers on an ordinary branch, and accepted an ordinary
documentation change. [Live routing test](https://github.com/neanderhq/daymark/actions/runs/48692671642)

Two disposable Daymark repair PRs were also opened against `main` at the same
base and head, with auto-merge off. GitHub started a distinct required run for
each branch. After the first received a signed pass and all other required CI
passed, GitHub still reported the second PR as blocked while its required run
waited for a verdict. That second run passed only after Clone Lab signed a
verdict for the second PR itself. GitHub then reported both as mergeable. The
test PRs were closed without merging. [First test PR](https://github.com/neanderhq/daymark/pull/53)
· [Second test PR](https://github.com/neanderhq/daymark/pull/55)
· [First verifier run](https://github.com/neanderhq/daymark/actions/runs/48693052390)
· [Second verifier run](https://github.com/neanderhq/daymark/actions/runs/48693059156)

Clone Lab publishes one valid verdict per repository, PR, base and head. Its
publisher returns when it finds an existing valid verdict for that tuple. A
rerun can recheck the existing verdict. An update to the base or head requires
a new verdict. GitHub rejected an administrator’s attempt to dismiss the
disposable PR’s signed comment review. To stop a passing PR at the same
commit, move it to draft. In the live test, the previously passing test PR
became blocked in draft with its base and head unchanged.
[GitHub review APIs](https://docs.github.com/en/rest/pulls/reviews)
· [Draft PR behavior](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/about-pull-requests#draft-pull-requests)

## Production smoke coverage

Host login, scheduling pages, public bookings/conflicts, seed retries, preserved
edits/deletions/native identities and restart persistence.

The milestone suite migrates a separate empty database for first use. A host
sets the app up with the emailed link, recovers an interrupted sign-in, saves hours, opens an
event type and shares its link. A separate anonymous browser books and cancels. The
test checks a different host's denial, native provider fixtures, 375 px keyboard
use and both accounts of the outcome after restart. Set
`DAYMARK_FIRST_USE_VIDEO=1` to retain raw recordings in the ignored milestone
evidence directory for local review.

`scripts/test-people.mjs` runs on that database next: invitations by email and by
copied link, privacy between colleagues and workspaces, sharing bookings and event
types, the last admin, joining with an existing account, handing work
over to a colleague and cancelling it when somebody leaves.

The same built-image suite also runs `scripts/test-scorecard-browser.mjs` against
its local server and disposable PostgreSQL database. It creates a fictional host,
then checks event editing; own hours, limits and questions of one event type; hours, overrides, buffers, notice, horizon and meeting
limits; UTC/Kolkata/New York displays; booking conflicts; host/invitee rescheduling
and cancellation; poll voting/finalization; one-off link consumption; and truthful
meeting and contact counts. These bookings use event types that do not ask for an
email code. It completes real bookings at a measured 375px viewport and
with only the keyboard, including required-field/email validation and focus.
The test deletes its own host after the run. No reference-account actions occur.

The milestone suite then exercises migration from the prior schema in an isolated
database and starts the same built image with the official Firebase Auth emulator
and native SES/Scheduler request fixtures. It checks session exchange, logout,
booking email delivery state, the optional email code (one use, five tries, a pause
before the next one, limits for each address, host and the whole app), stable reminder creation/rescheduling/cancellation,
and an accepted email whose reply is lost through an owned Toxiproxy instance.
An ambiguous SES send stays unknown and is not automatically resent. Existing
optional Google Calendar authorization, cross-owner access, busy-time conflicts,
outage recovery and 375px keyboard checks remain. All fixtures are fictional;
these tests need Docker and no live cloud credentials.

Screenshots and a per-check JSON report are written to `.cache/scorecard/` (ignored),
or `DAYMARK_SCORECARD_EVIDENCE` when set. The milestone suite uses
`.cache/milestone/` or `DAYMARK_MILESTONE_EVIDENCE`. Those are evidence for the checked states,
not a claim of complete Calendly feature parity or physical-device coverage.

CI starts the pinned official Auth emulator, an owned Toxiproxy container and an
isolated local PostgreSQL service. Missing transport tooling is a setup failure;
the tests do not silently substitute fake outages.
`DATABASE_URL` and `NEANDER_TEMPLATE_TEST_DATABASE_URL` must identify the same
explicitly disposable database. Build the image and apply the existing recipe's
migration/seed commands before invoking the smoke suite. `.github/workflows/check.yml`
is the executable setup reference; test credentials there are CI fixtures.
The suite starts/stops its own local app container and writes synthetic records.
Never copy these commands onto an existing customer database.

Passing this CI establishes the assertions in the existing suites, not complete
product acceptance, physical-device/mobile coverage, managed Neon/Cloud Run
deployment, real email delivery or the desktop Neander Publish path. Keep the
README's product-specific limitations and the [coverage mapping](native-service-test-mapping.md). Add regression tests for behavior changes;
do not replace real app checks with boilerplate-only assertions.
