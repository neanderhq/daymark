"""Publish the required Daymark status from trusted default-branch code."""

import base64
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
MARKER = re.compile(r"<!-- codex-review-v1 (pass|block) ([A-Za-z0-9+/=]{1,1000}) -->")
REPAIR = re.compile(r"codex/daymark-fix-[0-9a-f]{16}")
GENERATED_SUBJECT = "Apply a Daymark maintenance fix"
SHA = re.compile(r"[0-9a-f]{40}")
PR_NUMBER = re.compile(r"[1-9][0-9]{0,9}")
QUEUE_REF = re.compile(r"(?:refs/heads/)?gh-readonly-queue/main/pr-([1-9][0-9]{0,9})-[0-9a-f]{40}")
SIGNERS = Path(__file__).with_name("allowed_signers")
QUEUE_QUERY = """query($number: Int!) {
  repository(owner: "neanderhq", name: "daymark") {
    pullRequest(number: $number) {
      mergeQueueEntry { baseCommit { oid } headCommit { oid } }
    }
  }
}"""


def api(path, payload=None):
    args = ["gh", "api", path]
    if payload is not None:
        args += ["--method", "POST", "--input", "-"]
    result = subprocess.check_output(args, input=json.dumps(payload).encode() if payload else None,
                                     stderr=subprocess.DEVNULL, timeout=30)
    return json.loads(result)


def is_repair(pr):
    head = pr["head"]
    return (head["repo"] or {}).get("full_name") == REPO and REPAIR.fullmatch(head["ref"]) is not None


def message(number, base, head, verdict):
    return f"codex-review-v1\n{REPO}\n{number}\n{base}\n{head}\n{verdict}\n".encode()


def verified_verdict(reviews, number, base, head):
    accepted = False
    for review in reviews:
        if review.get("commit_id") != head or review.get("state") != "COMMENTED":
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


def pulls_at(head):
    return [pr for pr in pages(f"repos/{REPO}/pulls?state=open&base=main") if pr["head"]["sha"] == head]


def require_unambiguous(head, matches):
    if len(matches) > 1 and any(is_repair(pr) for pr in matches):
        set_status(head, "failure", "Clone repairs require a pull request with a unique head commit.")
        raise SystemExit("More than one open pull request points to the repair commit.")


def verify_queue(number, event_head=None):
    entry = api("graphql", {"query": QUEUE_QUERY, "variables": {"number": number}})["data"]["repository"]["pullRequest"]["mergeQueueEntry"]
    if not entry and event_head is None:
        return
    group = event_head or entry["headCommit"]["oid"]
    if not SHA.fullmatch(group):
        raise ValueError("GitHub did not return the merge queue commit.")

    def require(condition):
        if not condition:
            set_status(group, "failure", "The merge queue entry no longer matches its signed review.")
            raise SystemExit("A current signed review and a unique pull request are required in the queue.")

    require(entry is not None and entry["headCommit"]["oid"] == group)
    endpoint = f"repos/{REPO}/pulls/{number}"
    pr = api(endpoint)
    base, head = pr["base"]["sha"], pr["head"]["sha"]
    require(pr["state"] == "open" and pr["base"]["ref"] == "main" and base == entry["baseCommit"]["oid"])
    related = pulls_at(head)
    if is_repair(pr):
        require([row["number"] for row in related] == [number])
        require(verified_verdict(list(pages(f"{endpoint}/reviews")), number, base, head) == "pass")
    else:
        subject = api(f"repos/{REPO}/commits/{head}")["commit"]["message"].split("\n", 1)[0]
        require(subject != GENERATED_SUBJECT and not any(is_repair(row) for row in related))
    set_status(group, "success", "The current Daymark pull request passed its merge queue review.")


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
        if subject == GENERATED_SUBJECT:
            set_status(head, "failure", "Open generated fixes from their Daymark repair branch.")
            raise SystemExit("A generated repair needs a signed Codex review.")
        set_status(head, "success", "Codex review applies to automated Daymark repair branches.")
        return

    deadline = time.monotonic() + 2700
    set_status(head, "pending", "Waiting for a signed Codex review of this commit.")
    while True:
        reviews = pages(f"repos/{REPO}/pulls/{number}/reviews")
        verdict = verified_verdict(list(reviews), number, base, head)
        current = api(endpoint)
        if (current["state"], current["base"]["ref"], current["base"]["sha"], current["head"]["sha"]) != (
                "open", "main", base, head) or not is_repair(current):
            set_status(head, "failure", "The repair changed and requires a fresh review.")
            raise SystemExit("The reviewed pull request no longer matches the original commits.")
        require_unambiguous(head, pulls_at(head))
        if verdict or time.monotonic() >= deadline:
            if verdict == "pass":
                set_status(head, "success", "Codex reviewed this Daymark repair commit.")
                return
            description = ("Codex found a blocking concern. See the private Clone Lab review."
                           if verdict == "block" else "A signed Codex review was unavailable. Retry the check.")
            set_status(head, "failure", description)
            raise SystemExit(description)
        time.sleep(20)


def main():
    if os.environ.get("GITHUB_REPOSITORY") != REPO or os.environ.get("GITHUB_REF") != "refs/heads/main":
        raise ValueError("The gate must run from protected Daymark main.")
    number, head = os.environ.get("PR_NUMBER", ""), os.environ.get("PR_HEAD", "")
    origin = os.environ.get("RUN_EVENT", "")
    if origin == "merge_group":
        queued = QUEUE_REF.fullmatch(os.environ.get("RUN_REF", ""))
        if not queued or not SHA.fullmatch(head):
            raise ValueError("The merge queue run must identify a single Daymark pull request and commit.")
        verify_queue(int(queued.group(1)), head)
        return
    if origin == "pull_request_review":
        if not PR_NUMBER.fullmatch(number):
            raise ValueError("The review event did not identify its pull request.")
        pr = api(f"repos/{REPO}/pulls/{number}")
        # A new signed block also invalidates any check already posted to the queue.
        try:
            verify(pr, pr["head"]["sha"])
        finally:
            verify_queue(int(number))
        return
    if not SHA.fullmatch(head):
        raise ValueError("The gate requires an exact pull request head.")
    if PR_NUMBER.fullmatch(number):
        verify(api(f"repos/{REPO}/pulls/{number}"), head)
    elif not number:
        matches = pulls_at(head)
        require_unambiguous(head, matches)
        if matches:
            verify(next((pr for pr in matches if is_repair(pr)), matches[0]), head)
    else:
        raise ValueError("The gate requires a pull request or its exact head.")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.SubprocessError):
        raise SystemExit("The Codex review gate could not verify the pull request.")
