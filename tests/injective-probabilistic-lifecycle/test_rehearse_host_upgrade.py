import base64
import io
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import rehearse_host_upgrade as runner


class HostUpgradeTest(unittest.TestCase):
    def setUp(self):
        client = "08-cardano-probabilistic-0"
        self.args = SimpleNamespace(channel="channel-0", client=client, sequence=1)
        self.port = "/ibc/core/channel/v1/channels/channel-0/ports/transfer"
        self.client = {
            "@type": runner.CARDANO_CLIENT_TYPE,
            "latest_height": {"revision_number": "0", "revision_height": "11"},
            # A later rootless checkpoint must not be queried for a proof root.
            "latest_checkpoint_height": {"revision_number": "0", "revision_height": "14"},
            "verification_generation": "1",
        }
        self.consensus = {
            "@type": "/ibc.lightclients.probabilistic.v1.ConsensusState",
            "ibc_state_root": base64.b64encode(b"r" * 32).decode(),
        }
        self.responses = {
            self.port: {"channel": {"state": "STATE_OPEN", "connection_hops": ["connection-0"]}},
            "/ibc/core/connection/v1/connections/connection-0": {
                "connection": {"state": "STATE_OPEN", "client_id": client}
            },
            f"/ibc/core/client/v1/client_states/{client}": {"client_state": self.client},
            f"/ibc/core/client/v1/client_status/{client}": {"status": "Active"},
            f"/ibc/core/client/v1/consensus_states/{client}/revision/0/height/11": {
                "consensus_state": self.consensus
            },
            self.port + "/next_sequence_send": {"next_sequence_send": "2"},
            self.port + "/packet_commitments/1": {"commitment": base64.b64encode(b"p" * 32).decode()},
        }

    def snapshot(self, height):
        def read(path, requested):
            self.assertEqual(requested, height)
            return self.responses[path]

        with patch.object(runner, "query", read):
            return runner.observe_packet("", self.args, height)

    def test_same_proof_height_with_a_newer_rootless_checkpoint(self):
        before = self.snapshot(39)
        runner.check_continuity(before, self.snapshot(40))
        self.assertEqual(before["proof_height"]["revision_height"], "11")

    def test_preserving_the_route_and_client_id_is_insufficient(self):
        before = self.snapshot(39)
        changes = [
            (self.client, "verification_generation", "2", "client_sha256"),
            (self.consensus, "ibc_state_root", base64.b64encode(b"x" * 32).decode(), "consensus_sha256"),
            (self.responses[self.port + "/next_sequence_send"], "next_sequence_send", "3", "next_sequence_send"),
            (self.responses[self.port + "/packet_commitments/1"], "commitment",
             base64.b64encode(b"x" * 32).decode(), "commitment"),
        ]
        for obj, key, value, expected in changes:
            with self.subTest(key), patch.dict(obj, {key: value}):
                with self.assertRaisesRegex(ValueError, expected):
                    runner.check_continuity(before, self.snapshot(40))

    def test_rejects_inactive_or_uninitialized_client(self):
        with patch.dict(self.client, bootstrap_pending=True):
            with self.assertRaisesRegex(ValueError, "initialized"):
                self.snapshot(40)
        self.responses[f"/ibc/core/client/v1/client_status/{self.args.client}"]["status"] = "Frozen"
        with self.assertRaisesRegex(ValueError, "Frozen"):
            self.snapshot(40)

    def test_rejects_sequence_reuse(self):
        self.responses[self.port + "/next_sequence_send"]["next_sequence_send"] = "1"
        with self.assertRaisesRegex(ValueError, "reuse"):
            self.snapshot(40)

    def test_requires_pinned_responses(self):
        for header, actual in [("x-cosmos-block-height", "40"), ("grpc-metadata-x-cosmos-block-height", "40"),
                               ("x-cosmos-block-height", "41"), ("other", "40")]:
            response = io.BytesIO(b"{}")
            response.headers = {header: actual}
            with self.subTest(header=header, actual=actual), patch.object(runner, "urlopen", return_value=response) as send:
                if actual == "41" or header == "other":
                    with self.assertRaisesRegex(ValueError, "expected Cosmos height 40"):
                        runner.query("http://localhost", 40)
                else:
                    self.assertEqual(runner.query("http://localhost", 40), {})
                self.assertEqual(send.call_args.args[0].get_header("X-cosmos-block-height"), "40")
