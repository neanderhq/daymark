"""Publish the required Daymark status from trusted default-branch code."""

import base64
from collections import defaultdict
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

REPO = "neanderhq/daymark"
CONTEXT = "Codex code review"
PRINCIPAL = "daymark-codex-review"
PUBLISHER_USER_ID = 364375185  # neander-clone-lab[bot]
MARKER = re.compile(r"<!-- codex-review-v1 (pass|block) ([A-Za-z0-9+/=]{1,1000}) -->")
REPAIR = re.compile(r"codex/daymark-fix-[0-9a-f]{16}")
GENERATED_SUBJECT = "Apply a Daymark maintenance fix"
SHA = re.compile(r"[0-9a-f]{40}")
PR_NUMBER = re.compile(r"[1-9][0-9]{0,9}")
SIGNERS = Path(__file__).with_name("allowed_signers")
AMBIGUOUS = "Clone repairs require a pull request with a unique head commit."
REPAIR_REQUIRED = "This Daymark repair head requires its own signed Codex review."
WAITING = "Waiting for a signed Codex review of this commit."
APPROVED = "Codex reviewed this Daymark repair commit."
BLOCKED = "Codex found a blocking concern. See the private Clone Lab review."
STALE = "The repair changed and requires a fresh review."
UNAVAILABLE = "A signed Codex review was unavailable. Retry the check."
REPAIR_DESCRIPTIONS = {AMBIGUOUS, REPAIR_REQUIRED, WAITING, APPROVED, BLOCKED, STALE, UNAVAILABLE}


def api(path, payload=None):
    args = ["gh", "api", path]
    if payload is not None:
        args += ["--method", "POST", "--input", "-"]
    result = subprocess.check_output(args, input=json.dumps(payload).encode() if payload else None,
                                     stderr=subprocess.DEVNULL, timeout=30)
    return json.loads(result) if result else None


def is_repair(pr):
    head = pr["head"]
    return (head["repo"] or {}).get("full_name") == REPO and REPAIR.fullmatch(head["ref"]) is not None


def message(number, base, head, verdict):
    return f"codex-review-v1\n{REPO}\n{number}\n{base}\n{head}\n{verdict}\n".encode()


def verified_verdict(reviews, number, base, head):
    accepted = False
    for review in reviews:
        if (review.get("commit_id") != head or review.get("state") != "COMMENTED"
                or (review.get("user") or {}).get("id") != PUBLISHER_USER_ID):
            continue
        match = MARKER.search(review.get("body") or "")
        if not match:
            continue
        verdict, encoded = match.groups()
        with tempfile.TemporaryDirectory() as scratch:
            signature = Path(scratch) / "verdict.sig"
            try:
                signature.write_bytes(base64.b64decode(encoded, validate=True))
            except ValueError:
                continue
            result = subprocess.run(
                ["ssh-keygen", "-Y", "verify", "-f", str(SIGNERS), "-I", PRINCIPAL,
                 "-n", PRINCIPAL, "-s", str(signature)],
                input=message(number, base, head, verdict), stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, check=False,
            )
            if result.returncode == 0:
                if verdict == "block":
                    return "block"
                accepted = True
    return "pass" if accepted else None


def pages(path):
    separator = "&" if "?" in path else "?"
    for page in range(1, 11):
        rows = api(f"{path}{separator}per_page=100&page={page}")
        yield from rows
        if len(rows) < 100:
            return
    raise ValueError("GitHub returned too many records for the gate.")


def set_status(head, state, description):
    api(f"repos/{REPO}/statuses/{head}", {
        "context": CONTEXT, "state": state, "description": description,
        "target_url": f"https://github.com/{REPO}/actions/runs/{int(os.environ['GITHUB_RUN_ID'])}",
    })


def pulls_at(head, state="open"):
    return [pr for pr in pages(f"repos/{REPO}/pulls?state={state}&base=main") if pr["head"]["sha"] == head]


def trusted_status(status):
    return (status.get("context") == CONTEXT
            and (status.get("creator") or {}).get("login") == "github-actions[bot]"
            and (status.get("target_url") or "").startswith(f"https://github.com/{REPO}/actions/runs/"))


def known_repair(head):
    if any(is_repair(pr) for pr in pulls_at(head, "closed")):
        return True
    if any(trusted_status(status) and status.get("description") in REPAIR_DESCRIPTIONS
           for status in pages(f"repos/{REPO}/commits/{head}/statuses")):
        return True
    # GitHub records the repair branch and exact SHA when it queues Project checks.
    history = api(f"repos/{REPO}/actions/workflows/check.yml/runs?head_sha={head}&per_page=100")
    for run in history["workflow_runs"]:
        if (run.get("event") == "pull_request" and run.get("head_sha") == head
                and (run.get("head_repository") or {}).get("full_name") == REPO
                and REPAIR.fullmatch(run.get("head_branch") or "")):
            return True
    if history["total_count"] > len(history["workflow_runs"]):
        raise ValueError("GitHub returned too much workflow history for the gate.")
    return False


def require_unambiguous(head, matches):
    if len(matches) > 1 and any(is_repair(pr) for pr in matches):
        set_status(head, "failure", AMBIGUOUS)
        raise SystemExit("More than one open pull request points to the repair commit.")


def verify(pr, head):
    number = pr["number"]
    endpoint = f"repos/{REPO}/pulls/{number}"
    if pr["state"] != "open" or pr["base"]["ref"] != "main":
        return
    base = pr["base"]["sha"]
    if not SHA.fullmatch(base) or pr["head"]["sha"] != head:
        raise ValueError("GitHub did not return exact commit identifiers.")
    require_unambiguous(head, pulls_at(head))
    if not is_repair(pr):
        subject = api(f"repos/{REPO}/commits/{head}")["commit"]["message"].split("\n", 1)[0]
        if subject == GENERATED_SUBJECT or known_repair(head):
            set_status(head, "failure", REPAIR_REQUIRED)
            raise SystemExit("A generated repair needs a signed Codex review.")
        set_status(head, "success", "Codex review applies to automated Daymark repair branches.")
        return

    deadline = time.monotonic() + 2700
    set_status(head, "pending", WAITING)
    while True:
        reviews = pages(f"repos/{REPO}/pulls/{number}/reviews")
        verdict = verified_verdict(list(reviews), number, base, head)
        current = api(endpoint)
        if (current["state"], current["base"]["ref"], current["base"]["sha"], current["head"]["sha"]) != (
                "open", "main", base, head) or not is_repair(current):
            set_status(head, "failure", STALE)
            raise SystemExit("The reviewed pull request no longer matches the original commits.")
        require_unambiguous(head, pulls_at(head))
        if verdict or time.monotonic() >= deadline:
            if verdict == "pass":
                # Daymark's strict required checks require an update after main advances.
                # The signed base and head are both checked again for the updated repair.
                set_status(head, "success", APPROVED)
                return
            description = BLOCKED if verdict == "block" else UNAVAILABLE
            set_status(head, "failure", description)
            raise SystemExit(description)
        time.sleep(20)


def reconcile_shared_heads(trigger_head, unmatched_review=False):
    # A normal PR run can move the second PR away from a formerly shared head.
    # Find surviving repairs from GitHub's current PRs and the gate's last status.
    open_heads = defaultdict(list)
    for pr in pages(f"repos/{REPO}/pulls?state=open&base=main"):
        open_heads[pr["head"]["sha"]].append(pr)
    for head, matches in open_heads.items():
        if (head == trigger_head and not unmatched_review) or not SHA.fullmatch(head) or len(matches) != 1 or not is_repair(matches[0]):
            continue
        pr = matches[0]
        statuses = api(f"repos/{REPO}/commits/{head}/status")["statuses"]
        trusted = next((status for status in statuses if trusted_status(status)), None)
        description = trusted.get("description") if trusted else None
        formerly_shared = description == AMBIGUOUS
        previously_approved = description == APPROVED
        needs_review_refresh = False
        if unmatched_review and description in {None, APPROVED, UNAVAILABLE}:
            number, base = pr["number"], pr["base"]["sha"]
            reports = list(pages(f"repos/{REPO}/pulls/{number}/reviews"))
            verdict = verified_verdict(reports, number, base, head)
            needs_review_refresh = verdict != "pass" if previously_approved else verdict is not None
        if formerly_shared or needs_review_refresh:
            # The dispatched verifier holds the concurrency group for the SHA it writes.
            api(f"repos/{REPO}/actions/workflows/codex-review-gate.yml/dispatches", {
                "ref": "main", "inputs": {"pr_number": str(pr["number"]), "expected_head": head},
            })


def main():
    if os.environ.get("GITHUB_REPOSITORY") != REPO or os.environ.get("GITHUB_REF") != "refs/heads/main":
        raise ValueError("The gate must run from protected Daymark main.")
    number, head = os.environ.get("PR_NUMBER", ""), os.environ.get("PR_HEAD", "")
    if not SHA.fullmatch(head):
        raise ValueError("The gate requires an exact pull request head.")
    if os.environ.get("RECONCILE_SHARED_HEADS") == "true":
        reconcile_shared_heads(head, os.environ.get("RECONCILE_REVIEW_UPDATE") == "true")
        return
    if number and not PR_NUMBER.fullmatch(number):
        raise ValueError("The gate requires a pull request or its exact head.")
    # The numbered PR may move or close after the workflow enters the SHA's concurrency group.
    matches = pulls_at(head)
    require_unambiguous(head, matches)
    if matches:
        preferred = next((pr for pr in matches if str(pr["number"]) == number), matches[0])
        verify(next((pr for pr in matches if is_repair(pr)), preferred), head)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.SubprocessError):
        raise SystemExit("The Codex review gate could not verify the pull request.")
