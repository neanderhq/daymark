import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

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
                return {"commit_id": HEAD, "state": "COMMENTED", "body": marker}

            accepted, blocked = record("pass"), record("block")
            with patch.object(gate, "SIGNERS", signers):
                self.assertEqual(gate.verified_verdict([accepted], 22, BASE, HEAD), "pass")
                self.assertEqual(gate.verified_verdict([accepted, blocked], 22, BASE, HEAD), "block")
                self.assertEqual(gate.verified_verdict([blocked, accepted], 22, BASE, HEAD), "block")
                self.assertIsNone(gate.verified_verdict([accepted], 23, BASE, HEAD))
                self.assertIsNone(gate.verified_verdict([accepted], 22, "c" * 40, HEAD))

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

    def test_approval_is_invalidated_when_the_base_changes(self):
        pr = self.fixture()
        advanced = pr | {"base": {"sha": "c" * 40, "ref": "main"}}
        with patch.object(gate, "pulls_at", return_value=[pr]), patch.object(gate, "pages", return_value=[]), patch.object(
                gate, "verified_verdict", return_value="pass"), patch.object(
                gate, "api", return_value=advanced), patch.object(gate, "set_status") as status:
            with self.assertRaises(SystemExit):
                gate.verify(pr, HEAD)
        self.assertEqual([call.args[:2] for call in status.call_args_list], [(HEAD, "pending"), (HEAD, "failure")])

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
        script = yaml.load(workflow.read_text(), Loader=yaml.BaseLoader)["jobs"]["pin"]["steps"][0]["run"]
        reply = json.dumps(self.fixture())
        script = (
            'gh() { if [[ "$2" == "--method" ]]; then printf "%s\\n" "$MATCHES"; '
            'else [[ "$2" == "repos/neanderhq/daymark/pulls/22" ]] && printf "%s\\n" "$PR_REPLY"; fi; }\n'
            + script
        )
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            for event, number, reviews, matches, passed in (
                ("", "22", "", "", True),
                ("pull_request_review", "", '[{"number":22}]', "", True),
                ("pull_request_review", "", "[]", "22", True),
                ("pull_request_review", "", "[]", "22\n23", False),
                ("pull_request_review", "", '[{"number":22},{"number":23}]', "", False),
            ):
                with self.subTest(event=event, reviews=reviews, matches=matches):
                    output.write_text("")
                    env = dict(os.environ, GITHUB_OUTPUT=str(output), PR_NUMBER=number, PR_HEAD=BASE,
                               RUN_EVENT=event, REVIEW_PRS=reviews, REVIEW_BRANCH=self.fixture()["head"]["ref"],
                               PR_REPLY=reply, MATCHES=matches)
                    result = subprocess.run(["bash", "-euo", "pipefail", "-c", script], env=env, capture_output=True)
                    self.assertEqual(result.returncode == 0, passed, result.stderr)
                    self.assertEqual(output.read_text(), f"head={HEAD}\nnumber=22\n" if passed else "")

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
