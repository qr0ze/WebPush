"""Check credential helper privacy with a fake clipboard and private scratch state."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT=Path(__file__).resolve().parents[1]

class DashboardKey(unittest.TestCase):
    def test_status_copy_and_error_never_print_credentials(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);data=root/'data';data.mkdir(mode=0o700)
            secret=os.urandom(32).hex()
            config=data/'config.json';config.write_text(json.dumps({'dashboardToken':secret,'sendToken':'sender-only'}));config.chmod(0o600)
            clipboard=root/'wl-copy'
            clipboard.write_text('#!/usr/bin/env python3\nimport os,sys\nfrom pathlib import Path\nPath(os.environ["CAPTURE"]).write_bytes(sys.stdin.buffer.read())\nPath(os.environ["ARGS"]).write_text(repr(sys.argv))\nprint("untrusted clipboard output")\n')
            clipboard.chmod(0o700)
            env={**os.environ,'DATA_DIR':str(data),'PATH':str(root)+':'+os.environ['PATH'],'CAPTURE':str(root/'capture'),'ARGS':str(root/'args')}
            def run(*args):
                r=subprocess.run(['python3',str(ROOT/'tools/dashboard_key.py'),*args],env=env,capture_output=True,text=True)
                self.assertNotIn(secret,r.stdout+r.stderr)
                self.assertNotIn('sender-only',r.stdout+r.stderr)
                return r
            r=run();self.assertEqual(r.returncode,0);self.assertTrue(json.loads(r.stdout)['dashboard_credential_available']);self.assertFalse((root/'capture').exists())
            r=run('--copy');self.assertEqual(r.returncode,0);self.assertEqual((root/'capture').read_text(),secret);self.assertNotIn(secret,(root/'args').read_text());self.assertNotIn('untrusted',r.stdout)
            config.chmod(0o644);self.assertNotEqual(run('--copy').returncode,0)
