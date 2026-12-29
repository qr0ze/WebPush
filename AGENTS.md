# WebPush

- Keep browser push and the receive-only native channel distinct. Check `docs/TRANSITION.md` before changing subscriptions, routing or retained state.
- Use disposable state, generated VAPID keys and stub providers. Run the affected Node test or Python unittest. Verify rejected requests never reach delivery.
- Never reuse a real subscription, publish delivery credentials or send test messages to subscribers.
