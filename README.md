# WebPush

> This project may be incomplete.

A self-hosted notification backend with browser Web Push, a protected local
notification dashboard, and an optional receive-only native WebSocket lane.
The Node application uses your own VAPID identity and retained state. Browser
push still transits the browser vendor's push provider; this is not a
provider-free or exactly-once notification system.

Tortifications is the successor to this project. The backend
already supports a native receiver protocol, but this release does not include
an Android app or perform a migration. See [the transition notes](docs/TRANSITION.md).

## Install and try locally

Requires Linux, Git, Node.js 22+ with npm, and Python 3.11+ for sender helpers.
The release is tested on Node 22.22.1 and Python 3.14. No Docker is needed.

```sh
git clone --branch v1.0.0 https://github.com/qr0ze/WebPush.git
cd WebPush
npm ci --ignore-scripts
install -d -m 0700 data
PORT=18093 DATA_DIR="$PWD/data" WEBPUSH_DELIVERY_MODE=disabled npm start
```

Leave that terminal running. This first run binds **127.0.0.1 only**, generates
new owner-private keys/configuration under `data/`, keeps enrollment closed,
and disables all external delivery. Use another unused port if necessary.
Never point a trial installation at an existing service's data directory.

In another terminal, from the same checkout:

```sh
curl --fail http://127.0.0.1:18093/health
WEBPUSH_PORT=18093 ./send.sh 'Demo' 'Hello from a local test'
python3 tools/dashboard_key.py
```

The health response reports `ok: true` and delivery mode `disabled`. The send
request records the synthetic notification without contacting providers/devices.
Open `http://127.0.0.1:18093/dashboard`. The dashboard has its own credential,
separate from sender and receiver authority. On Wayland, install `wl-clipboard`
and run `python3 tools/dashboard_key.py --copy`, then paste into the dashboard's
sign-in field. Alternatively inspect your own private `data/config.json` locally;
never put its contents in issue reports, URLs or command arguments. The dashboard
keeps its credential in page memory, not browser storage.

`DATA_DIR` selects state for the server and Python helpers. `PORT` selects the
server port; `WEBPUSH_PORT` selects the sender helper's port (default 8093).
Stopping the foreground process with Ctrl+C leaves its state in place.

## Live delivery

A real deployment needs deliberate transport and enrollment setup. Browser
notification permission requires a secure context; physical iPhone enrollment
requires a reachable HTTPS origin and a Home Screen installation. This repo
supplies neither TLS/reverse-proxy hosting nor a Tor gateway. Keep the backend
on loopback and review any proxy's origin, authentication and exposure policy.
Set `FQDN`/`WEBPUSH_EXTRA_HOSTS` to the reviewed hostnames and `VAPID_SUBJECT` to a
valid contact URI you control. Do not enable Express trust-proxy implicitly.

To permit external delivery, restart your chosen deployment with
`WEBPUSH_DELIVERY_MODE=live` after transport and destination setup are ready.
Enrollment remains explicitly gated through the authenticated dashboard. Native
receiver provisioning is a separate trusted administrative process, not a
public self-enrollment route. Do not reuse sender/dashboard credentials as
receiver credentials. Sender API authorization uses `X-Token`, never a query
string. `send.sh` reads that credential from the private local file in-process.

An enrolled phone shows its own recent notifications on the app page. Its push
subscription is the credential, so disabling or removing the phone in the
dashboard ends that access. **Clear history** there hides entries on that phone
only; the shared log stays in the dashboard.

Protect and back up the **whole state directory**. VAPID keys bind existing
browser subscriptions: replacing them breaks that identity. Private state also
contains subscriptions, credentials, receiver registrations, forwarding rules
and retained messages. Restore into isolation first; do not merge trial state
into production or regenerate keys to fix a deployment problem.

## Limits and verification

History/native replay is capped at 300 messages. Expired, evicted and sensitive
approval events do not provide durable replay. There is no durable retry outbox.
Provider acceptance, native receipt, notification posting and human attention
are different outcomes; none should be reported as another.

```sh
npm test
python3 -m unittest discover -s tests -p 'test_*.py'
npm audit --omit=dev
```

The tests use disposable state and recorded/stub provider delivery. They do not
read real subscriptions or prove delivery on a physical phone. Real device,
background/battery and remote transport behavior remain deployment-specific.

## Update or remove

Back up protected state, stop only the deployment you own, check out a new
release, run `npm ci --ignore-scripts` and the tests, then restart using the same
reviewed configuration and data directory. Keep a compatible rollback copy;
never roll application data backwards merely to roll code back.

For the foreground trial, Ctrl+C stops it. Delete the checkout/dependencies when
no longer needed. Delete `data/` only if you deliberately want to destroy that
installation's identities, credentials, subscriptions and retained history.
This release installs no service, scheduled job or global configuration.

Bug reports are welcome through GitHub issues, without a response-time promise.
Use GitHub private vulnerability reporting for sensitive reports; omit real
messages, endpoint capabilities, credentials and private deployment inventory.

## License

[MIT](LICENSE). See [NOTICE.md](NOTICE.md) for component/dependency information.
