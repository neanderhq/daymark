# Weekly static security review

This advisory GitHub Actions workflow runs at 05:23 UTC on Mondays. Use
**Actions → Weekly static security review → Run workflow** from the default
branch for a manual run. Every run uses the event SHA, including on reruns.
The workflow and instructions live in this repository. CodeQL and dependency
checks continue to run independently.

The reviewer receives only a bounded selection of tracked text from the pinned
commit. The input prioritizes routes, authorization, data access, jobs and CI
configuration. It excludes common credential files, lockfiles, binaries and
generated snapshots. The private report records every supplied file and
omission, plus the reviewer's coverage gaps. Live scan results are outside
this job. The reviewer has no shell, web search, GitHub token or repository
worktree. CI does not run the application or its scripts.

## Runner enrollment

Enrollment is an operator action. Adopt the workflow through the normal PR
path, then enroll and validate one repository at a time.

1. Use one already signed-in Neander Codex CI runner. If it needs a new GitHub
   registration, drain the runner and keep its existing private `CODEX_HOME`
   with the reassigned service. Give that service exclusive use of the saved
   login. Verify Git, Python 3.10 or later, Codex CLI 0.166.0 and
   `codex login status` from its Linux runner context.
2. Use the shared organization runner group `ci-general`. Its general runners
   carry `codex-general`. Add `clone-review` to the runners that should also
   receive clone review jobs. Start with one runner for the Daymark pilot.
   Restrict group access to selected repositories and their exact protected
   workflows, for example
   `neanderhq/daymark/.github/workflows/static-security-review.yml@refs/heads/main`.
   Only those reviewed workflows should be able to reach the credential-bearing
   runner. Confirm workflow restrictions if the group admits public
   repositories. See [GitHub runner group access](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/manage-access).
   Add another clone by granting its workflow access to this same runner group.
3. Arrange authorized operator access to reports and a retention period. Once
   runner eligibility, authentication and private storage are confirmed, set
   the repository Actions variable `NEANDER_STATIC_REVIEW_ENABLED` to
   `true`. Until then the hosted configuration job reports that the review
   is skipped. Leave the review out of required checks.
4. Dispatch manually from the default branch. Confirm that the event SHA is
   the report SHA, that the runner stored the report with private permissions,
   and that logs, summaries and artifacts contain no report text. Inspect the
   report in the runner's operator context under
   `$CODEX_HOME/clone-security-reports/<repository>/<run>-<attempt>-<sha>.md`.
   Keep findings in the approved private security handling process. Turning off
   the variable skips future review jobs while preserving the schedule.

If the default branch is renamed, update the runner group's exact workflow
allowlist entry before enabling reviews on the new default. Apply CLI version
updates to the workflow and its runner together after validation.
