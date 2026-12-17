import unittest

from rehearse import summarize


class CaptureTest(unittest.TestCase):
    def setUp(self):
        self.txs = {"intent": "a", "proposal": "b", "cancel": "c"}
        self.blocks = [
            dict(height=0, slot=3, hash="x", era="Conway", transactions=["a", "b"]),
            dict(height=1, slot=4, hash="y", parent="x", era="Dijkstra"),
            dict(height=2, slot=6, hash="z", parent="y", era="Dijkstra", transactions=["c"]),
        ]

    def summary(self):
        return summarize(self.blocks, "z", self.txs)

    def test_reports_first_failure_and_total(self):
        self.assertIsNone(self.summary()["first_failure"])
        self.blocks[1]["ibc_error"] = "bad envelope"
        self.blocks[2]["ibc_error"] = "bad envelope"
        report = self.summary()
        self.assertEqual(report["first_failure"]["height"], 1)
        self.assertEqual(report["ibc_failures"], 2)
        self.assertEqual(report["first_dijkstra_height"], 1)

    def test_rejects_broken_chain(self):
        self.blocks[1]["parent"] = "wrong"
        with self.assertRaisesRegex(RuntimeError, "Discontinuous"):
            self.summary()

    def test_rejects_missing_transition(self):
        for block in self.blocks:
            block["era"] = "Conway"
        with self.assertRaisesRegex(RuntimeError, "transition"):
            self.summary()

    def test_rejects_cancellation_before_fork(self):
        self.blocks[0]["transactions"].append("c")
        self.blocks[2]["transactions"] = []
        with self.assertRaisesRegex(RuntimeError, "cancel"):
            self.summary()

    def test_rejects_duplicate_cancellation(self):
        self.blocks[1]["transactions"] = ["c"]
        with self.assertRaisesRegex(RuntimeError, "exactly once"):
            self.summary()
