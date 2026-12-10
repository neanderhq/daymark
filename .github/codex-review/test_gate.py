import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import call, patch

import yaml

import gate

BASE, HEAD = "a" * 40, "b" * 40


class ReviewGateTest(unittest.TestCase):
    def test_signed_block_takes_precedence_for_the_exact_tuple(self):
        with tempfile.TemporaryDirectory() as directory:
            key = Path(directory) / "key"
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True)
            signers = key.with_name("allowed_signers")
            signers.write_text(f"{gate.PRINCIPAL} {key.with_suffix('.pub').read_text()}")

            def record(verdict):
                signature = subprocess.check_output(
                    ["ssh-keygen", "-Y", "sign", "-f", str(key), "-n", gate.PRINCIPAL],
                    input=gate.message(22, BASE, HEAD, verdict), stderr=subprocess.DEVNULL,
                )
                marker = f"<!-- codex-review-v1 {verdict} {base64.b64encode(signature).decode()} -->"
                return {"commit_id": HEAD, "state": "COMMENTED", "body": marker,
                        "user": {"id": gate.PUBLISHER_USER_ID}}

            accepted, blocked = record("pass"), record("block")
            with patch.object(gate, "SIGNERS", signers):
                self.assertEqual(gate.verified_verdict([accepted], 22, BASE, HEAD), "pass")
                self.assertEqual(gate.verified_verdict([accepted, blocked], 22, BASE, HEAD), "block")
                self.assertEqual(gate.verified_verdict([blocked, accepted], 22, BASE, HEAD), "block")
                self.assertIsNone(gate.verified_verdict([accepted], 23, BASE, HEAD))
                self.assertIsNone(gate.verified_verdict([accepted], 22, "c" * 40, HEAD))
                withdrawn = accepted | {"body": "Codex review withdrawn."}
                copied = accepted | {"user": {"id": 1}}
                self.assertIsNone(gate.verified_verdict([withdrawn, copied], 22, BASE, HEAD))
                with patch.object(gate, "pulls_at", return_value=[self.fixture()]), patch.object(
                        gate, "pages", return_value=[withdrawn, copied]), patch.object(gate, "api", return_value=self.fixture()), patch.object(
                        gate.time, "monotonic", side_effect=[0, 2701]), patch.object(gate, "set_status") as status:
                    with self.assertRaises(SystemExit):
                        gate.verify(self.fixture(), HEAD)
                    self.assertEqual(status.call_args_list, [call(HEAD, "pending", gate.WAITING), call(HEAD, "failure", gate.UNAVAILABLE)])

    def fixture(self, number=22, branch="codex/daymark-fix-0123456789abcdef"):
        return {"number": number, "state": "open", "head": {
            "repo": {"full_name": gate.REPO}, "sha": HEAD, "ref": branch,
        }, "base": {"sha": BASE, "ref": "main"}}

    def test_ambiguous_head_cannot_get_a_passing_status(self):
        for second in (self.fixture(23, "codex/daymark-fix-0123456789abcdee"), self.fixture(23, "ordinary")):
            with patch.object(gate, "set_status") as status:
                with self.assertRaises(SystemExit):
                    gate.require_unambiguous(HEAD, [self.fixture(), second])
                self.assertEqual(status.call_args.args[:2], (HEAD, "failure"))

    def test_close_signal_keeps_a_shared_repair_head_out_of_ordinary_success(self):
        repair, ordinary = self.fixture() | {"state": "closed"}, self.fixture(23, "ordinary")
        environment = {"GITHUB_REPOSITORY": gate.REPO, "GITHUB_REF": "refs/heads/main", "PR_HEAD": HEAD}
        for closed_pulls, previous_status in (([repair], []), ([], [self.trusted_status(gate.BLOCKED)])):
            with self.subTest(closed_pulls=closed_pulls), patch.dict(gate.os.environ, environment, clear=True), patch.object(
                    gate, "pages", side_effect=lambda path: previous_status if path.endswith("/statuses")
                    else closed_pulls if "state=closed" in path else [ordinary]), patch.object(
                    gate, "api", return_value={"commit": {"message": "Update tests for the current branch"}}), patch.object(
                    gate, "set_status") as status:
                with self.assertRaises(SystemExit):
                    gate.main()
            status.assert_called_once_with(HEAD, "failure", gate.REPAIR_REQUIRED)

    def trusted_status(self, description):
        return {"context": gate.CONTEXT, "description": description, "creator": {"login": "github-actions[bot]"},
                "target_url": f"https://github.com/{gate.REPO}/actions/runs/123"}

    def test_github_workflow_history_keeps_a_former_repair_out_of_ordinary_success(self):
        pr = self.fixture(23, "ordinary")
        history_path = f"repos/{gate.REPO}/actions/workflows/check.yml/runs?head_sha={HEAD}&per_page=100"
        repair_run = {
            "event": "pull_request", "head_sha": HEAD, "head_branch": self.fixture()["head"]["ref"],
            "head_repository": {"full_name": gate.REPO}, "conclusion": "cancelled",
        }
        environment = {"GITHUB_REPOSITORY": gate.REPO, "GITHUB_REF": "refs/heads/main", "PR_HEAD": HEAD}

        def api(path):
            if path == history_path:
                return {"total_count": 1, "workflow_runs": [repair_run]}
            self.assertEqual(path, f"repos/{gate.REPO}/commits/{HEAD}")
            return {"commit": {"message": "Routine app change"}}

        with patch.dict(gate.os.environ, environment, clear=True), patch.object(
                gate, "pages", side_effect=lambda path: [pr] if "state=open" in path else []), patch.object(
                gate, "api", side_effect=api), patch.object(gate, "set_status") as status:
            with self.assertRaises(SystemExit):
                gate.main()
            status.assert_called_once_with(HEAD, "failure", gate.REPAIR_REQUIRED)

    def test_reconciliation_dispatches_the_exact_head_without_overwriting_a_signed_block(self):
        repair = self.fixture()
        next_head = "c" * 40
        moved = self.fixture(23, "ordinary")
        moved["head"]["sha"] = next_head
        environment = {"GITHUB_REPOSITORY": gate.REPO, "GITHUB_REF": "refs/heads/main",
                       "PR_HEAD": next_head, "RECONCILE_SHARED_HEADS": "true"}
        dispatch = f"repos/{gate.REPO}/actions/workflows/codex-review-gate.yml/dispatches"

        def api(path, payload=None):
            if path.endswith(f"/commits/{HEAD}/status"):
                return {"statuses": [self.trusted_status(gate.AMBIGUOUS)]}
            if path == dispatch:
                return None
            self.assertEqual(path, f"repos/{gate.REPO}/pulls/{repair['number']}")
            return repair

        with patch.dict(gate.os.environ, environment, clear=True), patch.object(
                gate, "pages", side_effect=lambda path: [repair, moved] if "state=open" in path else []), patch.object(
                gate, "api", side_effect=api) as request, patch.object(
                gate, "verified_verdict", return_value="block") as verdict, patch.object(gate, "set_status") as status:
            gate.main()
            status.assert_not_called()
            verdict.assert_not_called()
            self.assertIn(call(dispatch, {"ref": "main", "inputs": {"pr_number": "22", "expected_head": HEAD}}),
                          request.call_args_list)
            with patch.dict(gate.os.environ, PR_HEAD=HEAD, PR_NUMBER="22", RECONCILE_SHARED_HEADS="false"):
                with self.assertRaises(SystemExit):
                    gate.main()
            self.assertEqual(status.call_args_list, [call(HEAD, "pending", gate.WAITING), call(HEAD, "failure", gate.BLOCKED)])

    def test_approval_is_invalidated_when_the_base_changes(self):
        pr = self.fixture()
        advanced = pr | {"base": {"sha": "c" * 40, "ref": "main"}}
        with patch.object(gate, "pulls_at", return_value=[pr]), patch.object(gate, "pages", return_value=[]), patch.object(
                gate, "verified_verdict", return_value="pass"), patch.object(
                gate, "api", return_value=advanced), patch.object(gate, "set_status") as status:
            with self.assertRaises(SystemExit):
                gate.verify(pr, HEAD)
        self.assertEqual([call.args[:2] for call in status.call_args_list], [(HEAD, "pending"), (HEAD, "failure")])

    def test_unmatched_review_signal_rechecks_an_already_approved_repair(self):
        pr = self.fixture()
        approved = self.trusted_status(gate.APPROVED)
        dispatch = f"repos/{gate.REPO}/actions/workflows/codex-review-gate.yml/dispatches"
        for outcome in ("block", None):
            with self.subTest(outcome=outcome), patch.object(
                    gate, "pages", side_effect=lambda path: [pr] if "state=open" in path else []), patch.object(
                    gate, "api", side_effect=[{"statuses": [approved]}, {}]) as api, patch.object(
                    gate, "verified_verdict", return_value=outcome) as verdict:
                gate.reconcile_shared_heads("c" * 40, unmatched_review=True)
                verdict.assert_called_once_with([], pr["number"], BASE, HEAD)
                self.assertEqual(api.call_args_list[-1], call(dispatch, {"ref": "main", "inputs": {
                    "pr_number": str(pr["number"]), "expected_head": HEAD}}))
        with patch.object(gate, "pulls_at", return_value=[pr]), patch.object(gate, "pages", return_value=[]), patch.object(
                gate, "api", return_value=pr), patch.object(gate.time, "monotonic", side_effect=[0, 2701]), patch.object(
                gate, "set_status") as status:
            with self.assertRaises(SystemExit):
                gate.verify(pr, HEAD)
        self.assertEqual(status.call_args_list, [call(HEAD, "pending", gate.WAITING), call(HEAD, "failure", gate.UNAVAILABLE)])

    def test_refresh_revokes_a_previous_pass_on_the_exact_head(self):
        pr = self.fixture()
        environment = {
            "GITHUB_REPOSITORY": gate.REPO, "GITHUB_REF": "refs/heads/main",
            "PR_NUMBER": str(pr["number"]), "PR_HEAD": HEAD,
        }
        with patch.dict(gate.os.environ, environment), patch.object(
                gate, "api", return_value=pr), patch.object(
                gate, "pulls_at", return_value=[pr]), patch.object(
                gate, "pages", return_value=[]), patch.object(
                gate, "verified_verdict", return_value="block"), patch.object(gate, "set_status") as status:
            with self.assertRaises(SystemExit):
                gate.main()
        self.assertEqual([call.args[:2] for call in status.call_args_list], [(HEAD, "pending"), (HEAD, "failure")])

    def test_unmatched_late_pass_refreshes_an_unavailable_review(self):
        pr = self.fixture()
        unavailable = self.trusted_status(gate.UNAVAILABLE)
        dispatch = f"repos/{gate.REPO}/actions/workflows/codex-review-gate.yml/dispatches"
        with patch.object(gate, "pages", side_effect=lambda path: [pr] if "state=open" in path else []), patch.object(
                gate, "api", side_effect=[{"statuses": [unavailable]}, {}]) as api, patch.object(
                gate, "verified_verdict", return_value="pass"):
            gate.reconcile_shared_heads("c" * 40, unmatched_review=True)
        self.assertEqual(api.call_args_list[-1], call(dispatch, {"ref": "main", "inputs": {
            "pr_number": str(pr["number"]), "expected_head": HEAD}}))

    def test_numbered_refresh_verifies_the_open_repair_at_its_pinned_head(self):
        survivor = self.fixture(23)
        environment = {
            "GITHUB_REPOSITORY": gate.REPO, "GITHUB_REF": "refs/heads/main",
            "PR_NUMBER": "22", "PR_HEAD": HEAD,
        }
        with patch.dict(gate.os.environ, environment, clear=True), patch.object(
                gate, "api", return_value=survivor) as api, patch.object(
                gate, "pulls_at", return_value=[survivor]), patch.object(
                gate, "pages", return_value=[]), patch.object(
                gate, "verified_verdict", return_value="block") as verdict, patch.object(gate, "set_status") as status:
            with self.assertRaises(SystemExit):
                gate.main()
        api.assert_called_once_with(f"repos/{gate.REPO}/pulls/23")
        verdict.assert_called_once_with([], 23, BASE, HEAD)
        self.assertEqual(status.call_args_list, [call(HEAD, "pending", gate.WAITING), call(HEAD, "failure", gate.BLOCKED)])

    def test_refresh_marks_the_exact_head_pending_before_waiting(self):
        pr = self.fixture()
        environment = {
            "GITHUB_REPOSITORY": gate.REPO, "GITHUB_REF": "refs/heads/main",
            "PR_NUMBER": str(pr["number"]), "PR_HEAD": HEAD,
        }

        class WaitingForReview(Exception):
            pass

        with patch.dict(gate.os.environ, environment), patch.object(
                gate, "api", return_value=pr), patch.object(
                gate, "pulls_at", return_value=[pr]), patch.object(
                gate, "pages", return_value=[]), patch.object(
                gate, "set_status") as status, patch.object(
                gate.time, "sleep", side_effect=WaitingForReview):
            with self.assertRaises(WaitingForReview):
                gate.main()
        self.assertEqual([call.args[:2] for call in status.call_args_list], [(HEAD, "pending")])

    def test_workflow_pins_manual_and_review_refreshes(self):
        workflow = Path(__file__).resolve().parents[1] / "workflows" / "codex-review-gate.yml"
        definition = yaml.load(workflow.read_text(), Loader=yaml.BaseLoader)
        job = definition["jobs"]["pin"]
        self.assertIn("github.event.workflow_run.event == 'pull_request_review'", job["if"])
        self.assertIn("github.event.action == 'completed'", job["if"])
        signal = yaml.load(workflow.with_name("codex-review-signal.yml").read_text(), Loader=yaml.BaseLoader)
        self.assertEqual(signal["on"]["pull_request"], {"branches": ["main"], "types": ["closed"]})
        self.assertIn(signal["name"], definition["on"]["workflow_run"]["workflows"])
        self.assertEqual(definition["jobs"]["verify"]["concurrency"]["group"],
                         "daymark-codex-gate-${{ needs.pin.outputs.head }}")
        self.assertEqual(definition["jobs"]["reconcile"]["steps"][-1]["env"]["RECONCILE_SHARED_HEADS"], "true")
        self.assertEqual(definition["jobs"]["reconcile"]["permissions"]["statuses"], "read")
        script = job["steps"][0]["run"]
        reply = json.dumps(self.fixture())
        script = (
            'gh() { if [[ "$2" == "--method" ]]; then printf "%s\\n" "$MATCHES"; '
            'else [[ "$2" == "repos/neanderhq/daymark/pulls/22" ]] && printf "%s\\n" "$PR_REPLY"; fi; }\n'
            + script
        )
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            payload_file = Path(directory) / "event.json"
            # The completed same-repository review signal uses the source head and PR association.
            review_run = {
                "event": "pull_request_review", "head_sha": HEAD,
                "head_branch": self.fixture()["head"]["ref"], "head_repository": {"full_name": gate.REPO},
            }
            for event, payload, matches, pinned_number in (
                ("workflow_dispatch", {"inputs": {"pr_number": "22"}}, "", "22"),
                ("workflow_dispatch", {"inputs": {"pr_number": "22", "expected_head": HEAD}}, "", "22"),
                ("workflow_dispatch", {"inputs": {"pr_number": "22", "expected_head": "c" * 40}}, "", None),
                ("workflow_run", {"action": "completed", "workflow_run": review_run | {"pull_requests": [{"number": 22}]}}, "", "22"),
                ("workflow_run", {"action": "completed", "workflow_run": review_run | {"pull_requests": []}}, "22", "22"),
                ("workflow_run", {"action": "completed", "workflow_run": review_run | {"pull_requests": []}}, "22\n23", None),
                ("workflow_run", {"action": "completed", "workflow_run": review_run | {"pull_requests": [], "head_branch": None}}, "", ""),
                ("workflow_run", {"action": "completed", "workflow_run": review_run | {"pull_requests": [{"number": 22}, {"number": 23}]}}, "", ""),
                ("workflow_run", {"action": "requested", "workflow_run": review_run | {"pull_requests": [{"number": 22}]}}, "", None),
                ("workflow_run", {"action": "completed", "workflow_run": review_run | {"head_repository": {"full_name": "other/daymark"}}}, "", None),
                ("workflow_run", {"action": "completed", "workflow_run": review_run | {"event": "pull_request", "pull_requests": [{"number": 23}]}}, "", ""),
            ):
                with self.subTest(event=event, payload=payload, matches=matches):
                    output.write_text("")
                    payload_file.write_text(json.dumps(payload))
                    env = dict(os.environ, GITHUB_REPOSITORY=gate.REPO, GITHUB_OUTPUT=str(output),
                               GITHUB_EVENT_NAME=event, GITHUB_EVENT_PATH=str(payload_file), PR_REPLY=reply, MATCHES=matches)
                    result = subprocess.run(["bash", "-euo", "pipefail", "-c", script], env=env, capture_output=True)
                    self.assertEqual(result.returncode == 0, pinned_number is not None, result.stderr)
                    expected = f"head={HEAD}\nnumber={pinned_number}\n" if pinned_number is not None else ""
                    if pinned_number == "" and payload.get("workflow_run", {}).get("event") == "pull_request_review":
                        expected += "unmatched_review=true\n"
                    self.assertEqual(output.read_text(),expected)
                    if pinned_number is not None and event == "workflow_run":
                        closed_duplicate = payload["workflow_run"]["event"] == "pull_request"
                        pinned = dict(line.split("=", 1) for line in output.read_text().splitlines())
                        with patch.dict(gate.os.environ, GITHUB_REPOSITORY=gate.REPO, GITHUB_REF="refs/heads/main",
                                        PR_NUMBER=pinned["number"], PR_HEAD=pinned["head"]), patch.object(
                                gate, "api", return_value=self.fixture()), patch.object(
                                gate, "pulls_at", return_value=[self.fixture()]), patch.object(
                                gate, "pages", return_value=[]), patch.object(
                                gate, "verified_verdict", return_value="pass" if closed_duplicate else "block") as verdict, patch.object(gate, "set_status") as status:
                            if closed_duplicate:
                                gate.main()
                            else:
                                with self.assertRaises(SystemExit):
                                    gate.main()
                        verdict.assert_called_once_with([], 22, BASE, HEAD)
                        self.assertEqual([call.args[:2] for call in status.call_args_list], [(HEAD, "pending"), (HEAD, "success" if closed_duplicate else "failure")])

    def test_retargeted_second_pull_request_revokes_a_shared_pr_head_status(self):
        workflow = Path(__file__).resolve().parents[1] / "workflows" / "check.yml"
        events = yaml.load(workflow.read_text(), Loader=yaml.BaseLoader)["on"]["pull_request"]["types"]
        self.assertIn("edited", events)
        repair, retargeted = self.fixture(), self.fixture(23, "ordinary")
        environment = {"GITHUB_REPOSITORY": gate.REPO, "GITHUB_REF": "refs/heads/main", "PR_HEAD": HEAD}
        with patch.dict(gate.os.environ, environment, clear=True), patch.object(
                gate, "pulls_at", return_value=[repair, retargeted]), patch.object(gate, "set_status") as status:
            with self.assertRaises(SystemExit):
                gate.main()
        self.assertEqual([call.args[:2] for call in status.call_args_list], [(HEAD, "failure")])
