#!/usr/bin/env python3
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import migration_network as network

spec = importlib.util.spec_from_file_location('checkpoint', Path(__file__).with_name('restore-migration-checkpoint.py'))
checkpoint = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checkpoint)


class Checkpoint(unittest.TestCase):
    def fixture(self, root):
        files = root / 'files'
        (files / 'runtime').mkdir(parents=True)
        (files / 'runtime/genesis-shelley.json').write_text('{"networkMagic":42}')
        (files / 'plutus.json').write_text('compiled deployment')
        (files / 'clock-state.json').write_text('{"offset":-5000000,"steps":[]}')
        (files / 'result.json').write_text(json.dumps({'artifacts': '/owned/source',
            'networkRuntime': '/owned/source', 'protocolVersion': {'major': 11, 'minor': 0}, 'blueprintSha256': checkpoint.sha256(files / 'plutus.json')}))
        (files / 'compose.json').write_text('{"volumes":{"cluster-data":{}}}')
        archive = root / 'cluster-data.tar.gz'
        archive.write_bytes(b'actual saved bytes')
        metadata = {'format': 'pr905-real-pre-ibc-checkpoint-v1', 'sourceRuntime': '/owned/source',
            'project': 'cardano-deployment-test-source',
            'genesisSha256': checkpoint.sha256(files / 'runtime/genesis-shelley.json'),
            'clockState': json.loads((files / 'clock-state.json').read_text()),
            'volumes': [{'logical': 'cluster-data', 'file': archive.name, 'sha256': checkpoint.sha256(archive)}]}
        (root / 'checkpoint.json').write_text(json.dumps(metadata))
        return files / 'plutus.json'

    def test_old_or_unrecorded_protocol_is_rejected_before_docker(self):
        for version in [{'major': 10, 'minor': 0}, None]:
            with self.subTest(version=version), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                blueprint = self.fixture(root)
                result = root / 'files/result.json'
                data = json.loads(result.read_text())
                if version is None:
                    del data['protocolVersion']
                else:
                    data['protocolVersion'] = version
                result.write_text(json.dumps(data))
                with patch.object(checkpoint.subprocess, 'run') as run, patch.object(checkpoint.subprocess, 'check_output') as output:
                    with self.assertRaisesRegex(ValueError, 'protocol version 11'):
                        checkpoint.restore(root, checkpoint.ROOT / '.deployment-smoke/new-checkpoint-test',
                                           'cardano-deployment-test-fixture', blueprint, network_only=True)
                    run.assert_not_called()
                    output.assert_not_called()

    def test_corrupt_history_is_rejected_before_any_docker_mutation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            blueprint = self.fixture(root)
            checkpoint.inspect_checkpoint(root, blueprint)
            (root / 'cluster-data.tar.gz').write_bytes(b'changed history')
            with patch.object(checkpoint.subprocess, 'run') as run, patch.object(checkpoint.subprocess, 'check_output') as output:
                with self.assertRaisesRegex(ValueError, 'checksum'):
                    checkpoint.restore(root, checkpoint.ROOT / '.deployment-smoke/new-checkpoint-test',
                                       'cardano-deployment-test-fixture', blueprint)
                run.assert_not_called()
                output.assert_not_called()

    def test_other_contracts_genesis_and_unfinished_clocks_are_rejected(self):
        for changed in ['blueprint', 'genesis', 'clock', 'relayer', 'pending']:
            with self.subTest(changed=changed), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                blueprint = self.fixture(root)
                if changed == 'blueprint': blueprint.write_text('other deployment')
                elif changed == 'genesis': (root / 'files/runtime/genesis-shelley.json').write_text('other chain')
                elif changed == 'clock': (root / 'files/clock-state.json').write_text('{}')
                elif changed == 'relayer': (root / 'files/hermes.toml').write_text('initialized')
                else: (root / 'files/clock-pending.json').write_text('{}')
                with self.assertRaises(ValueError): checkpoint.inspect_checkpoint(root, blueprint)

    def test_existing_runtime_is_never_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            blueprint = self.fixture(root)
            with patch.object(checkpoint, 'ROOT', root):
                runtime = root / '.deployment-smoke/existing'
                runtime.mkdir(parents=True)
                marker = runtime / 'keep'
                marker.write_text('existing state')
                with patch.object(checkpoint.subprocess, 'run') as run:
                    with self.assertRaisesRegex(ValueError, 'overwrite'):
                        checkpoint.restore(root, runtime, 'cardano-deployment-test-fixture', blueprint)
                    run.assert_not_called()
                self.assertEqual(marker.read_text(), 'existing state')

    def test_new_contracts_can_reuse_network_history_without_trusting_a_changed_saved_deployment(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            saved = self.fixture(root)
            fresh = root / 'fresh-blueprint.json'
            fresh.write_text('new reviewed contracts')
            with self.assertRaisesRegex(ValueError, 'selected blueprint'):
                checkpoint.inspect_checkpoint(root, fresh)
            checkpoint.inspect_checkpoint(root, None)
            saved.write_text('changed saved contracts')
            with self.assertRaisesRegex(ValueError, 'compiled deployment has changed'):
                checkpoint.inspect_checkpoint(root, None)

    def test_existing_volume_is_never_reused(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            blueprint = self.fixture(root)
            with patch.object(checkpoint, 'ROOT', root), patch.object(checkpoint.subprocess, 'run') as run, patch.object(
                    checkpoint.subprocess, 'check_output', side_effect=['', 'cardano-deployment-test-fixture_cluster-data\n']):
                with self.assertRaisesRegex(ValueError, 'Docker volume'):
                    checkpoint.restore(root, root / '.deployment-smoke/new', 'cardano-deployment-test-fixture', blueprint)
                run.assert_not_called()
                self.assertFalse((root / '.deployment-smoke/new').exists())


class NetworkCheckpoint(unittest.TestCase):
    def fixture(self, root, certified=True):
        files = root / 'files'
        (files / 'runtime').mkdir(parents=True)
        (files / '.caribic/devkit/clock').mkdir(parents=True)
        (files / '.caribic/devkit/clock/clock.rc').write_text('-500000s')
        (files / 'runtime/genesis-shelley.json').write_text('{"networkMagic":42}')
        (files / 'clock-state.json').write_text('{"offset":-500000,"steps":[]}')
        (files / 'result.json').write_text(json.dumps({'artifacts': '/old/.deployment-smoke/from',
            'networkRuntime': '/old/.deployment-smoke/from', 'protocolVersion': {'major': 11}}))
        services = {name: {} for name in [*network.devkit.NODES, *network.MITHRIL, 'history']}
        config = {'services': services, 'volumes': {'cluster-data': {}}, 'networks': {'default': {}}}
        (files / 'compose.json').write_text(json.dumps(config))
        archive = root / 'cluster-data.tar.gz'
        archive.write_bytes(b'volume')
        (root / 'images.tar').write_bytes(b'images')
        data = {'format': checkpoint.NETWORK_FORMAT, 'sourceRuntime': '/old/.deployment-smoke/from',
                'project': 'cardano-deployment-test-from', 'phase': 'certified' if certified else 'warming',
                'tip': {'epoch': 46 if certified else 0}, 'virtualTime': 1000000,
                'stakeCertificates': {'43': 'a'*64, '44': 'b'*64} if certified else None,
                'genesisSha256': checkpoint.sha256(files / 'runtime/genesis-shelley.json'),
                'clockState': json.loads((files / 'clock-state.json').read_text()),
                'images': {name: 'sha256:' + 'a'*64 for name in services},
                'imagesSha256': checkpoint.sha256(root / 'images.tar'), 'files': checkpoint.file_inventory(files),
                'volumes': [{'logical': 'cluster-data', 'file': archive.name, 'sha256': checkpoint.sha256(archive)}]}
        (root / 'checkpoint.json').write_text(json.dumps(data))
        return data

    def test_offline_time_is_excluded_and_no_deployment_or_cosmos_is_restored(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(checkpoint.time, 'time', return_value=2000000):
            root = Path(temp)
            self.fixture(root)
            fresh = root / 'new-blueprint'
            fresh.write_bytes(b'fresh')
            runtime = root / '.deployment-smoke/restored'
            with patch.object(checkpoint, 'ROOT', root), patch.object(checkpoint.subprocess, 'run') as run, \
                    patch.object(checkpoint.subprocess, 'check_output', return_value=''):
                checkpoint.restore(root, runtime, 'cardano-deployment-test-restored', fresh, network_only=True)
            self.assertEqual(run.call_args_list[0].args[0][:3], ['docker', 'image', 'load'])
            self.assertEqual((runtime / 'runtime/migration-clock.rc').read_text().strip(), '-1000000s')
            self.assertEqual(json.loads((runtime / 'clock-state.json').read_text())['offset'], -1000000)
            self.assertEqual(json.loads((runtime / 'fresh-deployment-required.json').read_text())['selectedBlueprintSha256'],
                             checkpoint.sha256(fresh))
            self.assertNotIn('cosmos', json.loads((runtime / 'compose.json').read_text())['services'])
            self.assertFalse((runtime / 'bridge-manifest.json').exists())
            self.assertEqual(json.loads((root / 'files/clock-state.json').read_text())['offset'], -500000)

    def test_restart_waits_for_live_ogmios_and_kupo_before_genesis_replay(self):
        with tempfile.TemporaryDirectory() as temp:
            net = Mock(root=Path(temp), endpoint=lambda port: 'http://' + port)
            self.fixture(net.root)
            net.root = net.root / 'files'
            point = {'epoch': 0, 'slot': 86468, 'hash': 'saved'}
            net.tip.return_value = dict(point, slot=86490, hash='new')
            health = [ConnectionResetError(), {'connectionStatus': 'disconnected'},
                      {'connectionStatus': 'connected', 'lastKnownTip': {'height': 13}},
                      ConnectionRefusedError(), {'status': 'ok'}]
            with patch.object(network, 'require_profile'), patch.object(network, 'indexed', return_value=True), \
                    patch.object(network, 'capture_epoch'), patch.object(network.time, 'sleep'), \
                    patch.object(network.profile, 'http', side_effect=health) as get, \
                    patch.object(network, 'run', side_effect=lambda *args: self.assertEqual(get.call_count, 5)) as replay:
                network.restart(net, {'phase': 'warming', 'tip': point})
            replay.assert_called_once_with('node', network.HERE / 'migration-genesis-history.cjs', net.root, '--check')
            self.assertEqual([call.args[0] for call in get.call_args_list],
                             ['http://DEVKIT_OGMIOS_PORT/health'] * 3 + ['http://DEVKIT_KUPO_PORT/health'] * 2)

    def test_warming_snapshot_cannot_be_deployed(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            self.fixture(root, certified=False)
            with patch.object(checkpoint, 'ROOT', root), patch.object(checkpoint.subprocess, 'run') as run, \
                    self.assertRaisesRegex(ValueError, 'certified network'):
                checkpoint.restore(root, root / '.deployment-smoke/new', 'cardano-deployment-test-new', None, network_only=True)
            run.assert_not_called()

    def test_reject_incomplete_or_mixed_artifacts(self):
        for corruption in ['images.tar', 'files/compose.json', 'missing certificate', 'old deployment']:
            with self.subTest(corruption=corruption), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                metadata = self.fixture(root)
                if corruption == 'missing certificate':
                    metadata['stakeCertificates'].pop('43')
                    (root / 'checkpoint.json').write_text(json.dumps(metadata))
                elif corruption == 'old deployment':
                    (root / 'files/bridge-manifest.json').write_text('{}')
                else:
                    (root / corruption).write_bytes(b'changed')
                with self.assertRaises(ValueError):
                    checkpoint.inspect_checkpoint(root, None)

    def test_mithril_requires_both_distributions_and_their_linked_certificates(self):
        net = Mock()
        net.mithril_endpoint.return_value = 'http://localhost/aggregator'
        def responses():
            for epoch in (43, 44):
                digest = f'{epoch:064x}'
                yield {'epoch': epoch, 'stake_distribution': {'pool': 100}, 'certificate_hash': digest}
                yield {'hash': digest, 'aggregate_verification_key': str(epoch), 'protocol_message': {
                    'message_parts': {'cardano_stake_distribution_epoch': str(epoch),
                                      'current_epoch': str(epoch + 1), 'next_aggregate_verification_key': str(epoch + 1)}}}
        with patch.object(network.profile, 'http', side_effect=responses()) as get:
            self.assertEqual(network.certificates(net, 46), {'43': f'{43:064x}', '44': f'{44:064x}'})
            self.assertTrue(get.call_args_list[0].args[0].endswith('/epoch/43'))
            self.assertTrue(get.call_args_list[2].args[0].endswith('/epoch/44'))
        for index, field, value in [(0, 'epoch', 42), (2, 'stake_distribution', {}), (3, 'hash', 'other'),
                                    (3, 'aggregate_verification_key', 'wrong key')]:
            entries = list(responses())
            entries[index][field] = value
            with self.subTest(field=field), patch.object(network.profile, 'http', side_effect=entries):
                self.assertIsNone(network.certificates(net, 46))

    def test_all_three_mithril_nodes_need_completed_chunks_before_leaving_epoch_zero(self):
        net = Mock()
        net.tip.return_value = {'epoch': 0, 'block': 426}
        with self.assertRaisesRegex(RuntimeError, 'Continue warming'):
            network.certify(net)
        net.tip.return_value['block'] = 2400
        net.compose.side_effect = ['2', '2', '1']
        with self.assertRaisesRegex(RuntimeError, 'Continue warming'):
            network.certify(net)
        net.compose.side_effect = ['2', '2', '2']
        with patch.object(network, 'jump', side_effect=lambda _, slot: {'epoch': slot // network.EPOCH}) as jump, \
                patch.object(network, 'require_certificates', return_value={'43': 'prev', '44': 'current'}):
            self.assertEqual(network.certify(net)['44'], 'current')
        self.assertEqual([c.args[1] // network.EPOCH for c in jump.call_args_list], [*range(1, 47), 46])
        self.assertEqual(jump.call_args.args[1], network.TARGET)


if __name__ == '__main__': unittest.main()
