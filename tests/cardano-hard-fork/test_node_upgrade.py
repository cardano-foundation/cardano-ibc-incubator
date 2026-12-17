import unittest

from node_upgrade import boundary


class NodeUpgradeTest(unittest.TestCase):
    def setUp(self):
        self.first = {"hash": "first", "advertised": "11.1"}
        self.last = {"hash": "last", "advertised": "11.1"}
        self.upgraded = {"hash": "next", "advertised": "11.3"}

    def test_includes_old_blocks_produced_during_shutdown(self):
        blocks = [self.first, self.last, self.upgraded]
        self.assertEqual(boundary([self.first], blocks, "11.1", "11.3"), 2)

    def test_rejects_replacement_chain(self):
        with self.assertRaisesRegex(RuntimeError, "preserve"):
            boundary([self.first], [self.last, self.upgraded], "11.1", "11.3")

    def test_requires_real_transition_after_restart(self):
        for blocks in ([self.first, self.last], [self.first, self.upgraded, self.last]):
            with self.subTest(blocks=blocks), self.assertRaises(RuntimeError):
                boundary([self.first], blocks, "11.1", "11.3")
        with self.assertRaises(RuntimeError):
            boundary([self.first, self.upgraded], [self.first, self.upgraded], "11.1", "11.3")
