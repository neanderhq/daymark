import base64
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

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
