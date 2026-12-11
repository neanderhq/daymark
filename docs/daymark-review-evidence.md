# Daymark shared review verification evidence

This record captures the organization workflow and effective Daymark branch
rules used for the December 11, 2026 migration verification.

## Pinned workflow source

The workflow comes from `neanderhq/starter-nextjs` at `1b324e573b3d228c5bba698bdd9bc7643dff12b8`. [Source](https://github.com/neanderhq/starter-nextjs/blob/1b324e573b3d228c5bba698bdd9bc7643dff12b8/.github/workflows/clone-codex-review.yml)

```yaml
name: Required clone Codex review

on: pull_request

permissions:
  contents: read
  pull-requests: read

jobs:
  verify:
    name: Codex code review
    runs-on: ubuntu-24.04
    timeout-minutes: 50
    steps:
      - name: Check the signed review of the current commit
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          python3 - <<'PY'
          import base64
          import json
          import os
          from pathlib import Path
          import re
          import subprocess
          import tempfile
          import time

          PRINCIPAL = "daymark-codex-review"
          PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJSEhzIfdxLtF3pXw67u23WW6oZR+srfFYdLd8iXzezf"
          REPOSITORY = re.compile(r"neanderhq/[a-z0-9][a-z0-9-]*")
          BRANCH = re.compile(r"codex/clone-fix-[0-9a-f]{16}")
          DAYMARK_BRANCH = re.compile(r"codex/daymark-fix-[0-9a-f]{16}")
          GENERATED_SUBJECTS = {"Apply a Clone maintenance fix", "Apply a Daymark maintenance fix"}
          SHA = re.compile(r"[a-f0-9]{40}")
          MARKER = re.compile(r"<!-- codex-review-v1 (pass|block) ([A-Za-z0-9+/=]{1,1000}) -->")

          def api(path):
              data = subprocess.check_output(["gh", "api", path], stderr=subprocess.DEVNULL, timeout=30)
              return json.loads(data)

          def pages(path, name, limit=10):
              items = []
              for page in range(1, limit + 1):
                  rows = api(f"{path}/{name}?per_page=100&page={page}")
                  items.extend(rows)
                  if len(rows) < 100:
                      return items
              raise ValueError(f"Too many {name} records.")

          def verdict(repository, number, base, head, reports, scratch):
              signature = scratch / "verdict.sig"
              passed = False
              for report in reports:
                  if report["commit_id"] != head or report["state"] != "COMMENTED":
                      continue
                  marker = MARKER.search(report["body"] or "")
                  if not marker:
                      continue
                  result, encoded = marker.groups()
                  try:
                      signature.write_bytes(base64.b64decode(encoded, validate=True))
                  except ValueError:
                      continue
                  message = f"codex-review-v1\n{repository}\n{number}\n{base}\n{head}\n{result}\n".encode()
                  check = subprocess.run(
                      ["ssh-keygen", "-Y", "verify", "-f", str(scratch / "allowed_signers"),
                       "-I", PRINCIPAL, "-n", PRINCIPAL, "-s", str(signature)],
                      input=message, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
                  )
                  if check.returncode == 0:
                      if result == "block":
                          return result
                      passed = True
              return "pass" if passed else None

          def main():
              event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
              repository, number = os.environ["GITHUB_REPOSITORY"], int(event["number"])
              head = event["head"]["sha"]
              if (not REPOSITORY.fullmatch(repository) or event["base"]["repo"]["full_name"] != repository
                      or not SHA.fullmatch(head)):
                  raise ValueError("Unexpected pull request scope.")
              path = f"repos/{repository}/pulls/{number}"
              branch = event["head"]["ref"]
              repair_branch = BRANCH.fullmatch(branch) or (
                  repository == "neanderhq/daymark" and DAYMARK_BRANCH.fullmatch(branch)
              )
              if (event["head"]["repo"] or {}).get("full_name") != repository or not repair_branch:
                  subject = api(f"repos/{repository}/commits/{head}")["commit"]["message"].split("\n", 1)[0]
                  if subject in GENERATED_SUBJECTS:
                      raise SystemExit("Open the generated fix from its Clone Lab repair branch.")
                  if repository == "neanderhq/daymark":
                      commits = pages(path, "commits", limit=3)
                      current = api(path)
                      if (current["head"]["sha"], current["base"]["sha"], current["state"]) != (
                          head, event["base"]["sha"], "open"
                      ) or len(commits) != current["commits"]:
                          raise SystemExit("Could not verify the complete Daymark pull request history.")
                      if any(item["commit"]["message"].split("\n", 1)[0] in GENERATED_SUBJECTS
                             for item in commits):
                          raise SystemExit("Open the generated fix from its Clone Lab repair branch.")
                  return

              with tempfile.TemporaryDirectory() as directory:
                  scratch = Path(directory)
                  (scratch / "allowed_signers").write_text(f"{PRINCIPAL} {PUBLIC_KEY}\n")
                  deadline = time.monotonic() + 2700
                  while time.monotonic() < deadline:
                      pr = api(path)
                      base = pr["base"]["sha"]
                      if (pr["state"] != "open" or pr["head"]["sha"] != head or pr["head"]["ref"] != branch
                              or pr["base"]["ref"] != pr["base"]["repo"]["default_branch"] or not SHA.fullmatch(base)):
                          raise SystemExit("The repair changed while waiting for review. Check its current commit.")
                      result = verdict(repository, number, base, head, pages(path, "reviews"), scratch)
                      if result:
                          current = api(path)
                          if (current["head"]["sha"], current["base"]["sha"], current["state"]) != (head, base, "open"):
                              continue
                          if result == "block":
                              raise SystemExit("Codex blocked the repair. See the private Clone Lab review.")
                          print("Codex reviewed this exact repair commit.")
                          return
                      time.sleep(25)
              raise SystemExit("A signed Codex review was unavailable. Retry the review and check.")

          try:
              main()
          except (ValueError, KeyError, OSError, subprocess.SubprocessError):
              raise SystemExit("The required Codex review could not be verified.") from None
          PY
```

## Effective rules on Daymark main

The record includes the active organization ruleset, Daymark’s enrollment,
and the parameters returned for that ruleset on Daymark’s protected branch.

```json
{
  "repository": "neanderhq/daymark",
  "protected_branch": "main",
  "effective_ruleset_id": 28644612,
  "effective_ruleset_enforcement": "active",
  "ruleset_bypass_actors": [],
  "repository_enrollment": {
    "clone_lab_review": "true"
  },
  "conditions": {
    "ref_name": {
      "exclude": [],
      "include": [
        "~DEFAULT_BRANCH"
      ]
    },
    "repository_property": {
      "exclude": [],
      "include": [
        {
          "name": "clone_lab_review",
          "source": "custom",
          "property_values": [
            "true"
          ]
        }
      ]
    }
  },
  "effective_rule_parameters": {
    "workflows": {
      "do_not_enforce_on_create": false,
      "workflows": [
        {
          "repository_id": 1362186329,
          "path": ".github/workflows/clone-codex-review.yml",
          "sha": "1b324e573b3d228c5bba698bdd9bc7643dff12b8"
        }
      ]
    },
    "required_status_checks": {
      "strict_required_status_checks_policy": true,
      "do_not_enforce_on_create": false,
      "required_status_checks": [
        {
          "context": "app",
          "integration_id": 15368
        }
      ]
    }
  }
}
```

## Complete commit history

The current verifier compares the number of commits it receives with GitHub’s
commit count for the same open PR, base and head. The Starter CI job executed
these cases through the pinned verifier’s workflow entry point.

| GitHub reports | Commits returned | Result |
| --- | --- | --- |
| 250 commits | 250 ordinary commits | Pass |
| 251 commits | 250 commits | Blocked because the history is incomplete |
| 2 commits | A generated repair followed by an ordinary commit | Blocked because the repair needs a signed verdict |

[App Starter fix](https://github.com/neanderhq/starter-nextjs/pull/6)
· [Verifier test job](https://github.com/neanderhq/starter-nextjs/actions/runs/48695873563/job/149682748888)

## Separate verdicts at the same commit

The original migration tests used the initial verifier at
`bd1b78f22bbfd777184b28ca3af270914f7ef8d3`. The second test PR was ready for review with all other required CI passing.
Its Codex job was pending and GitHub reported the PR as blocked while the
first PR already had a signed pass for the same head and base. The second
job passed after it received its own signed verdict. The test PRs were closed.

```json
{
  "signed_pr": 53,
  "unsigned_pr": 55,
  "signed_run": "https://github.com/neanderhq/daymark/actions/runs/48693052390",
  "unsigned_run": "https://github.com/neanderhq/daymark/actions/runs/48693059156",
  "head": "6c7f22842739c326983ec3565ef0b1872813dd00",
  "base": "72910b8461fd5eab1e41665cbf2628898358ed58",
  "green_ci": [
    "CodeQL",
    "Dependency audit",
    "Dependency review",
    "Runtime security",
    "app",
    "deployment-examples",
    "policy"
  ],
  "unsigned_merge_state": "BLOCKED",
  "second_verifier_conclusion_after_its_own_signed_pass": "success"
}
```
