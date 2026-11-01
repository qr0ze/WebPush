#!/usr/bin/env python3
"""Inspect/copy the local dashboard credential without putting it in argv."""
import argparse
import json
import resource
from pathlib import Path
import subprocess
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from send import CONFIG, read_token

def main():
    resource.setrlimit(resource.RLIMIT_CORE,(0,0))
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--copy',action='store_true',help='copy to the Wayland clipboard using wl-copy')
    args=parser.parse_args()
    value=read_token(CONFIG,field='dashboardToken')
    if args.copy:
        subprocess.run(['wl-copy','--type','text/plain'],input=value.encode(),check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        print('Dashboard credential copied; paste it only into your local dashboard.')
    else:print(json.dumps({'dashboard_credential_available':True,'path':str(CONFIG),'hint':'Use --copy with wl-clipboard, or read this owner-private file locally.'}))
if __name__=='__main__':
    try:main()
    except (OSError,ValueError,subprocess.CalledProcessError):
        print('Cannot use the protected dashboard credential or clipboard.',file=sys.stderr);sys.exit(1)
