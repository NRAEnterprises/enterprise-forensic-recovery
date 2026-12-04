# Live Prometheus and Alertmanager integration harness

This directory contains a local-only Compose environment for validating the complete observability path:

`metrics fixture -> Prometheus scrape -> PromQL alert rules -> Alertmanager routing -> local webhook capture`

The environment uses pinned official Prometheus, Alertmanager, and Node.js images. The fixture is a Node process that exposes deterministic hash-worker metrics and captures Alertmanager webhooks in memory. It never contacts Slack, PagerDuty, a cloud provider, or any external notification service.

## Run

From the repository root, with Docker Engine/Desktop and the Compose plugin installed:

```bash
npm run integration:prometheus-alerts
```

The harness starts the three services, waits for readiness and a healthy scrape target, verifies that the repository alert rules are loaded, changes the fixture to a high-load profile, waits for the real Prometheus rules to become firing, verifies a firing Alertmanager webhook, changes the fixture back to normal, verifies resolved webhooks, and tears the stack down in a `finally` block.

The repository rules intentionally contain production-oriented `for:` windows. The default run can therefore take several minutes. The timeout is one global deadline for the complete integration run, including Compose startup, readiness, alert firing, notification delivery, resolution, and the final Prometheus query. Adjust it when needed:

```bash
INTEGRATION_TIMEOUT_SECONDS=900 npm run integration:prometheus-alerts
```

For debugging, keep the stack running after the assertions:

```bash
npm run integration:prometheus-alerts -- --keep
```

Useful local endpoints while `--keep` is active:

- Prometheus: <http://127.0.0.1:19090>
- Alertmanager: <http://127.0.0.1:19093>
- Fixture health/state: <http://127.0.0.1:19464/state>
- Fixture metrics: <http://127.0.0.1:19464/metrics>

The current sandbox does not include Docker, so container execution has not been claimed or performed here. Syntax and harness checks can still run locally, while the command above is the authoritative live validation on a Docker-capable workstation or CI runner.
