# Completion and successor route

WebPush is complete for its existing notification backend workflow. No feature
roadmap is promised for this repository. The operator plans to replace or
consolidate this deployment through Tortifications.

The current code already includes a receive-only native WebSocket protocol that
can support a separately managed Tortifications/Android receiver. That is not
proof that the replacement rollout or Android device validation is complete.
The Android app, its signing material, Tor/client-authorization configuration,
provisioning and private deployment inventory are not part of this repository.

An eventual migration must inventory producers and device destinations, deploy
and test the successor with isolated state, move clients explicitly, and verify
delivery before retiring the old service. Keep VAPID identity and subscriptions
for any clients still using Web Push. Never reuse sender or dashboard authority
as a receive-only credential, and do not run duplicate notification receivers
without a deliberate delivery/deduplication plan. Preserve protected state and a
rollback route until the transition has been verified. No cutover, service stop,
key rotation or automatic migration is performed by this source release.

Provider acceptance is not proof of delivery, display or human attention.
History/replay retains at most 300 messages; there is no durable retry outbox or
exactly-once delivery guarantee. Native receiver enrollment and transport setup
require a separately reviewed deployment design.
