"""Exercise both QEMU diagnostics without weakening CPU or exit controls."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('check-blst-portability.sh')


class PortabilityTests(unittest.TestCase):
    def run_gate(self, status, message):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root/'go').write_text('#!/bin/sh\nexit 0\n')
            (root/'qemu').write_text('''#!/usr/bin/env python3
import os, sys
with open(os.environ['CALLS'], 'a') as log:
    log.write(' '.join(sys.argv[1:])+'\\n')
if 'nonportable.test' in sys.argv[3] and sys.argv[2] == 'Nehalem':
    print(os.environ['MESSAGE'])
    sys.exit(int(os.environ['STATUS']))
''')
            for name in ('go', 'qemu'):
                (root/name).chmod(0o755)
            calls = root/'calls'
            env = dict(os.environ, PATH=str(root)+os.pathsep+os.environ['PATH'],
                       QEMU_X86_64=str(root/'qemu'), CALLS=str(calls),
                       MESSAGE=message, STATUS=str(status))
            result = subprocess.run(['bash', str(SCRIPT)], env=env,
                                    capture_output=True, text=True)
            return result.returncode, calls.read_text()

    def test_sigill_diagnostics_reach_portable_tests(self):
        for message in ('Caught SIGILL in blst_cgo_init',
                        'qemu: uncaught target signal 4 (Illegal instruction) - core dumped'):
            with self.subTest(message=message):
                status, calls = self.run_gate(132, message)
                self.assertEqual(status, 0)
                self.assertIn('-cpu Nehalem', calls)
                self.assertIn('-adx=false -bmi2=false', calls)
                self.assertIn('-adx=true -bmi2=true', calls)
                self.assertEqual(calls.count('portable-crypto.test'), 2)
                self.assertEqual(calls.count('portable-mithril.test'), 2)

    def test_other_failures_do_not_reach_portable_tests(self):
        for status, message in ((1, 'missing loader'), (132, 'other failure'),
                                (0, 'Caught SIGILL in blst_cgo_init'),
                                (139, 'qemu: uncaught target signal 11 (Segmentation fault)')):
            with self.subTest(status=status, message=message):
                code, calls = self.run_gate(status, message)
                self.assertNotEqual(code, 0)
                self.assertNotIn('portable-crypto.test', calls)


if __name__ == '__main__':
    unittest.main()
