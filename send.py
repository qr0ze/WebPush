#!/usr/bin/env python3
"""Local send.sh implementation. Credentials never leave memory via argv/logs."""
import http.client
import json
import os
from pathlib import Path
import re
import resource
import stat
import sys

PORT = int(os.environ.get('WEBPUSH_PORT', os.environ.get('PORT', '8093')))
LIMIT = 1024 * 1024
CONFIG = Path(os.environ.get('DATA_DIR', str(Path(__file__).resolve().parent/'data'))).expanduser().resolve()/'config.json'


def identity(info):
    return (info.st_dev,info.st_ino,info.st_uid,info.st_gid,info.st_mode,
            info.st_nlink,info.st_size,info.st_mtime_ns,info.st_ctime_ns)


def read_token(path=CONFIG, *, field='sendToken'):
    if path.resolve(strict=True)!=path:
        raise ValueError('protected configuration required')
    fd=os.open(path,os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd,'rb') as stream:
        before=os.fstat(stream.fileno())
        if (not stat.S_ISREG(before.st_mode) or before.st_uid!=os.getuid()
                or before.st_nlink!=1 or stat.S_IMODE(before.st_mode) not in (0o400,0o600)
                or not 0<before.st_size<=65536):
            raise ValueError('protected configuration required')
        raw=stream.read(65537)
        after=os.fstat(stream.fileno())
        if (identity(before)!=identity(after) or identity(path.lstat())!=identity(after)
                or len(raw)!=after.st_size or path.resolve(strict=True)!=path):
            raise ValueError('configuration changed')
    def unique(pairs):
        values={}
        for key,value in pairs:
            if key in values: raise ValueError('ambiguous configuration')
            values[key]=value
        return values
    config=json.loads(raw,object_pairs_hook=unique)
    token=config.get(field) if isinstance(config,dict) else None
    if not isinstance(token,str) or not re.fullmatch(r'[\x21-\x7e]{1,4096}',token):
        raise ValueError('invalid sender configuration')
    return token


def metadata_arguments(arguments):
    """Optional leading classification flags; positional calls stay unchanged."""
    names={'--source':'source','--event-type':'eventType','--event-label':'eventLabel'}
    metadata={}
    remaining=list(arguments)
    while remaining and remaining[0] in names:
        name=names[remaining.pop(0)]
        if not remaining or name in metadata: raise ValueError('invalid classification')
        metadata[name]=remaining.pop(0)
    if remaining and remaining[0]=='--': remaining.pop(0)
    if metadata:
        if set(metadata)!=set(names.values()): raise ValueError('incomplete classification')
        for name,maximum in (('source',32),('eventType',96)):
            value=metadata[name]
            if not isinstance(value,str) or len(value)>maximum or not re.fullmatch(r'[a-z][a-z0-9._-]*',value):
                raise ValueError('invalid classification')
        label=metadata['eventLabel']
        if (not isinstance(label,str) or not label.strip()
                or len(label.encode('utf-16-le'))//2>120
                or re.search(r'[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]',label)):
            raise ValueError('invalid classification')
    return remaining,metadata


def payload(arguments,stdin):
    arguments,metadata=metadata_arguments(arguments)
    title=arguments[0] if arguments and arguments[0] else 'Notification'
    body=arguments[1] if len(arguments)>1 else ''
    if not body and not stdin.isatty():
        body=stdin.read(LIMIT+1)
        if len(body)>LIMIT: raise ValueError('input too large')
        # Preserve bash command-substitution behavior of the original send.sh.
        body=body.rstrip('\n')
    url=arguments[2] if len(arguments)>2 and arguments[2] else '/'
    category=arguments[3] if len(arguments)>3 else ''
    result={'title':title,'body':body,'url':url}
    result.update(metadata)
    if category: result['category']=category
    encoded=json.dumps(result).encode('utf-8')
    if len(encoded)>LIMIT: raise ValueError('input too large')
    return encoded


def send(arguments,stdin,stdout,*,config=CONFIG,port=PORT,connection=http.client.HTTPConnection):
    data=payload(arguments,stdin)
    token=read_token(config)
    client=connection('127.0.0.1',port,timeout=30)
    try:
        client.set_debuglevel(0)
        client.request('POST','/send',body=data,headers={'X-Token':token,'Content-Type':'application/json'})
        response=client.getresponse()
        body=response.read(LIMIT+1)
        if len(body)>LIMIT: raise ValueError('response too large')
        # Do not let a reflected header become terminal output. Ordinary server
        # responses are unchanged; curl's non-failing HTTP-status behavior stays.
        for secret in (token.encode('ascii'),json.dumps(token)[1:-1].encode('ascii')):
            body=body.replace(secret,b'[redacted]')
        stdout.write(body+b'\n')
        return 0
    finally:
        client.close()


def main():
    resource.setrlimit(resource.RLIMIT_CORE,(0,0))
    try:
        return send(sys.argv[1:],sys.stdin,sys.stdout.buffer)
    except Exception:
        print('Send failed; protected configuration or local service unavailable.',file=sys.stderr)
        return 1


if __name__=='__main__':
    raise SystemExit(main())
