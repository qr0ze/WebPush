"""Disposable local sender tests. Never read production data or send notifications."""
import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('webpush_send',ROOT/'send.py')
sender=importlib.util.module_from_spec(spec)
spec.loader.exec_module(sender)
TOKEN='synthetic-sender-credential-only'


class Sender(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix='webpush-sender-test-')
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        self.config=self.root/'config.json'
        self.config.write_text(json.dumps({'sendToken':TOKEN}))
        self.config.chmod(0o600)

    def test_payload_defaults_stdin_empty_arguments_and_unicode_match_shell(self):
        cases=[([], 'body\n\n',{'title':'Notification','body':'body','url':'/'}),
               (['title'], 'one\ntwo\n',{'title':'title','body':'one\ntwo','url':'/'}),
               (['','', '', ''], 'stdin\r\n',{'title':'Notification','body':'stdin\r','url':'/'}),
               (['t','explicit\n','/path?q=ü','usage','ignored'], 'ignored stdin',
                {'title':'t','body':'explicit\n','url':'/path?q=ü','category':'usage'})]
        for args,body,expected in cases:
            self.assertEqual(json.loads(sender.payload(args,io.StringIO(body))),expected)
        stream=io.StringIO('must not read')
        stream.isatty=lambda:True
        self.assertEqual(json.loads(sender.payload(['title'],stream))['body'],'')

    def test_private_file_type_mode_owner_hardlink_symlink_and_header_injection_refused(self):
        self.assertEqual(sender.read_token(self.config),TOKEN)
        self.config.chmod(0o644)
        with self.assertRaises(ValueError): sender.read_token(self.config)
        self.config.chmod(0o600)
        alias=self.root/'alias'
        os.link(self.config,alias)
        with self.assertRaises(ValueError): sender.read_token(self.config)
        alias.unlink()
        alias.symlink_to(self.config)
        with self.assertRaises(ValueError): sender.read_token(alias)
        with patch.object(os,'getuid',return_value=os.getuid()+1):
            with self.assertRaises(ValueError): sender.read_token(self.config)
        for value in ('bad\r\nHeader: injected',None,{},''):
            self.config.write_text(json.dumps({'sendToken':value}))
            with self.assertRaises(ValueError): sender.read_token(self.config)
        fifo=self.root/'fifo'
        os.mkfifo(fifo)
        with self.assertRaises(ValueError): sender.read_token(fifo)

    def test_additive_classification_flags_preserve_positional_and_stdin_semantics(self):
        fields=['--source','sub-hub','--event-type','claude.usage.reset.weekly.example',
                '--event-label','Claude · Example weekly reset']
        expected={'title':'Title','body':'multi\nline','url':'/','source':'sub-hub',
                  'eventType':'claude.usage.reset.weekly.example',
                  'eventLabel':'Claude · Example weekly reset'}
        self.assertEqual(json.loads(sender.payload([*fields,'Title'],io.StringIO('multi\nline\n'))),expected)
        explicit=json.loads(sender.payload([*fields,'Title','Body','/target','usage'],io.StringIO('unused')))
        self.assertEqual(explicit,{**expected,'body':'Body','url':'/target','category':'usage'})
        self.assertEqual(json.loads(sender.payload(['--','--source','literal body'],io.StringIO()))['title'],
                         '--source')
        emoji=[*fields[:-1],'Claude · Family 👩‍👩‍👧‍👦 reset','Title','Body']
        self.assertIn('👩‍👩‍👧‍👦',json.loads(sender.payload(emoji,io.StringIO()))['eventLabel'])

    def test_invalid_or_partial_classification_is_refused_before_credential_read_or_http(self):
        valid=['--source','sub-hub','--event-type','claude.usage.reset.session',
               '--event-label','Claude · Session reset']
        cases=[['--source'], ['--source','sub-hub','Title'],
               [*valid,'--source','other','Title'],
               ['--source','Sub-Hub',*valid[2:]],
               [*valid[:3],'bad type',*valid[4:]],
               [*valid[:3],'a'*97,*valid[4:]],
               [*valid[:-1], ' '], [*valid[:-1], 'bad\nlabel'],
               [*valid[:-1], '\u202elabel'], [*valid[:-1], '\ud800'],
               [*valid[:-1], '🙂'*61]]
        for args in cases:
            with self.subTest(args=args),patch.object(sender,'read_token') as read:
                with self.assertRaises(ValueError):
                    sender.send(args,io.StringIO('synthetic'),io.BytesIO(),config=self.config)
                read.assert_not_called()

    def test_path_replacement_during_read_refused(self):
        real=Path.lstat
        changed=False
        def lstat(path,*args,**kwargs):
            nonlocal changed
            if path==self.config and not changed:
                changed=True
                replacement=self.root/'replacement'
                replacement.write_bytes(self.config.read_bytes())
                replacement.chmod(0o600)
                os.replace(replacement,self.config)
            return real(path,*args,**kwargs)
        with patch.object(Path,'lstat',lstat):
            with self.assertRaises(ValueError): sender.read_token(self.config)

    def test_bounded_inputs_config_and_response_and_error_redaction(self):
        with self.assertRaises(ValueError): sender.payload([],io.StringIO('x'*(sender.LIMIT+1)))
        self.config.write_text('x'*65537)
        with self.assertRaises(ValueError): sender.read_token(self.config)
        output=io.StringIO()
        with patch.object(sender,'send',side_effect=ValueError(TOKEN)),patch.object(sender.sys,'stderr',output):
            self.assertEqual(sender.main(),1)
        self.assertNotIn(TOKEN,output.getvalue())

    def test_real_shell_helper_http_and_argv_keep_token_private(self):
        got=threading.Event()
        release=threading.Event()
        requests=[]
        class Backend(http.server.BaseHTTPRequestHandler):
            def log_message(self,*_): pass
            def do_POST(self):
                requests.append((self.path,self.headers['X-Token'],json.loads(self.rfile.read(int(self.headers['Content-Length'])))))
                got.set()
                release.wait(5)
                response=json.dumps({'ok':True,'reflection':TOKEN}).encode()
                self.send_response(200)
                self.send_header('Content-Length',str(len(response)))
                self.end_headers()
                self.wfile.write(response)
        server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Backend)
        server.daemon_threads=True
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(release.set)
        shutil.copyfile(ROOT/'send.sh',self.root/'send.sh')
        (self.root/'send.sh').chmod(0o700)
        # Only the fixed port changes in this disposable copy; production helper
        # has no configurable credential destination and is never invoked here.
        source=(ROOT/'send.py').read_text()
        (self.root/'send.py').write_text(source)
        (self.root/'data').mkdir(mode=0o700)
        shutil.copyfile(self.config,self.root/'data/config.json')
        (self.root/'data/config.json').chmod(0o600)
        env=os.environ.copy()
        env.update(WEBPUSH_PORT=str(server.server_port), DATA_DIR=str(self.root/'data'), http_proxy='http://127.0.0.1:9',HTTP_PROXY='http://127.0.0.1:9')
        child=subprocess.Popen(['bash','-x',str(self.root/'send.sh'),
                               '--source','sub-hub','--event-type','claude.session.cache.expiring',
                               '--event-label','Claude · Prompt cache expiring','Title'],stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env)
        self.addCleanup(lambda: child.kill() if child.poll() is None else None)
        child.stdin.write('body ü\n\n'.encode())
        child.stdin.close()
        child.stdin=None
        self.assertTrue(got.wait(5))
        self.assertNotIn(TOKEN.encode(),Path(f'/proc/{child.pid}/cmdline').read_bytes())
        self.assertEqual(Path(f'/proc/{child.pid}/task/{child.pid}/children').read_text().strip(),'')
        release.set()
        out,err=child.communicate(timeout=5)
        self.assertEqual(child.returncode,0)
        self.assertEqual(requests,[('/send',TOKEN,{'title':'Title','body':'body ü','url':'/',
            'source':'sub-hub','eventType':'claude.session.cache.expiring',
            'eventLabel':'Claude · Prompt cache expiring'})])
        self.assertNotIn(TOKEN.encode(),out+err)
        self.assertEqual(json.loads(out),{'ok':True,'reflection':'[redacted]'})
        copied=self.root/'data/config.json'
        for contents,mode in ((json.dumps({'sendToken':TOKEN}),0o644),
                              ('{"sendToken":'+TOKEN+'}',0o600),
                              (json.dumps({'sendToken':TOKEN+'\r\nInjected: bad'}),0o600)):
            copied.write_text(contents)
            copied.chmod(mode)
            refused=subprocess.run(['bash','-x',str(self.root/'send.sh'),'Title','Body'],
                                   stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env,timeout=5)
            self.assertEqual(refused.returncode,1)
            self.assertNotIn(TOKEN.encode(),refused.stdout+refused.stderr)
            self.assertEqual(len(requests),1)

    def test_oversized_response_closes_connection_and_http_refusal_preserves_output(self):
        events=[]
        response_body=b'{"error":"bad token"}'
        class Connection:
            def __init__(self,*args,**kwargs): events.append('connect')
            def set_debuglevel(self,level): assert level==0
            def request(self,*args,**kwargs): events.append('request')
            def getresponse(self):
                class Response:
                    status=401
                    def read(self,limit): return response_body
                return Response()
            def close(self): events.append('close')
        out=io.BytesIO()
        self.assertEqual(sender.send(['t','b'],io.StringIO(),out,config=self.config,connection=Connection),0)
        self.assertEqual(out.getvalue(),response_body+b'\n')
        self.assertEqual(events,['connect','request','close'])
        response_body=b'x'*(sender.LIMIT+1)
        events.clear()
        with self.assertRaises(ValueError):
            sender.send(['t','b'],io.StringIO(),io.BytesIO(),config=self.config,connection=Connection)
        self.assertEqual(events,['connect','request','close'])


if __name__=='__main__': unittest.main()
