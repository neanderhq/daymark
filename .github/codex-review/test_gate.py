import base64
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import gate

BASE, HEAD, GROUP = "a" * 40, "b" * 40, "c" * 40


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

    def queue_response(self):
        entry = {"baseCommit": {"oid": BASE}, "headCommit": {"oid": GROUP}}
        return {"data": {"repository": {"pullRequest": {"mergeQueueEntry": entry}}}}

    def test_later_block_revokes_the_merge_queue_status(self):
        pr = self.fixture()
        with patch.object(gate, "api", side_effect=[self.queue_response(), pr] * 2), patch.object(
                gate, "pulls_at", return_value=[pr]), patch.object(gate, "pages", return_value=[]), patch.object(
                gate, "verified_verdict", side_effect=["pass", "block"]), patch.object(gate, "set_status") as status:
            gate.verify_queue(pr["number"], GROUP)
            with self.assertRaises(SystemExit):
                gate.verify_queue(pr["number"])
        self.assertEqual([call.args[:2] for call in status.call_args_list], [(GROUP, "success"), (GROUP, "failure")])

    def test_queue_rechecks_the_base_and_unique_pr_after_head_check_passed(self):
        pr = self.fixture()
        for current, related in ((pr | {"base": {"sha": "d" * 40, "ref": "main"}}, [pr]),
                                 (pr, [pr, self.fixture(23, "ordinary")])):
            with patch.object(gate, "api", side_effect=[self.queue_response(), current]), patch.object(
                    gate, "pulls_at", return_value=related), patch.object(gate, "set_status") as status:
                with self.assertRaises(SystemExit):
                    gate.verify_queue(pr["number"], GROUP)
                self.assertEqual(status.call_args.args[:2], (GROUP, "failure"))
