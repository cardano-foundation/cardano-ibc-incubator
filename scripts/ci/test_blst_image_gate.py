"""Check that the image gate rejects startup and architecture failures."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('check-gateway-blst-portability.sh')

class ImageGateTests(unittest.TestCase):
    def run_gate(self, status, message, architecture='amd64'):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            docker = root / 'docker'
            docker.write_text('''#!/usr/bin/env python3
import os, pathlib, sys
args=sys.argv[1:]
with open(os.environ['CALLS'],'a') as log: log.write(' '.join(args)+'\\n')
if args[:2]==['image','inspect']: print(os.environ['ARCHITECTURE'])
elif args[0]=='create': print('test-container')
elif args[0]=='cp': pathlib.Path(args[-1]).write_text('test executable')
elif args[0]!='rm': sys.exit(1)
''')
            qemu = root / 'qemu'
            qemu.write_text('''#!/usr/bin/env python3
import os, sys
assert sys.argv[1:3]==['-cpu','Nehalem']
assert sys.stdin.read()=='{}\\n'
print(os.environ['RESULT_MESSAGE'],file=sys.stderr)
sys.exit(int(os.environ['RESULT_STATUS']))
''')
            # macOS does not ship timeout. The emulator stub returns immediately.
            timeout = root / 'timeout'
            timeout.write_text('#!/bin/sh\nshift\nexec "$@"\n')
            for executable in (docker, qemu, timeout): executable.chmod(0o755)
            calls = root / 'calls'
            env = dict(os.environ, PATH=str(root)+os.pathsep+os.environ['PATH'], QEMU_X86_64=str(qemu),
                       ARCHITECTURE=architecture, RESULT_MESSAGE=message, RESULT_STATUS=str(status), CALLS=str(calls))
            result = subprocess.run(['bash', str(SCRIPT), 'test-image'], env=env, capture_output=True, text=True)
            return result.returncode, calls.read_text()

    def test_expected_application_error_proves_startup_and_cleans_up(self):
        status,calls=self.run_gate(1,'client preparation requires a Mithril aggregator')
        self.assertEqual(status,0)
        self.assertIn('rm test-container',calls)

    def test_startup_failure_cannot_publish(self):
        for code,message in [(132,'Caught SIGILL in blst_cgo_init'),(1,'missing loader'),
                             (0,'client preparation requires a Mithril aggregator'),(124,'timeout')]:
            with self.subTest(code=code):
                status,calls=self.run_gate(code,message)
                self.assertNotEqual(status,0)
                self.assertIn('rm test-container',calls)

    def test_wrong_architecture_cannot_silently_skip(self):
        status,calls=self.run_gate(1,'client preparation requires a Mithril aggregator','arm64')
        self.assertNotEqual(status,0)
        self.assertNotIn('create',calls)

if __name__=='__main__': unittest.main()
