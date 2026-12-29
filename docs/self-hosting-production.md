# Self-hosting in production

Agent Swarm runs on your own infrastructure. This guide covers what a production install needs: a host, an install path, container isolation, access control, and a backed-up encryption key.

## Host requirements

For a Docker install, plan for at least 4 vCPU, 8 GB RAM and 40 GB free disk. Upgrades leave old images behind, so schedule a prune.

## Install paths

Install with [`install.sh`](https://agent-swarm.dev/install.sh), the example Compose file ([`docker-compose.example.yml`](../docker-compose.example.yml)), or the [Helm chart](../charts/agent-swarm/README.md) for Kubernetes.

## Container isolation

The lead and each worker run in isolated containers. Each agent has a private `/workspace/personal` volume. In the Compose file, all agents also mount `/workspace/shared` and can read each other's files there.

## Roles and approvals

RBAC is on by default, with built-in `admin`, `requester` and `viewer` roles. Admins add custom roles in the dashboard, and an approval request can name the users or roles that may answer it. A request that an agent asks from a private session is visible only to the people who can read that session and to the people it is about. See [Team Collaboration](https://docs.agent-swarm.dev/docs/features/team-collaboration) for the full rule. RBAC gates requests made with user tokens. The shared operator key can always respond, but when a person is picked in the dashboard, only to requests that this person sees.

## SSO

Self-hosted SSO covers sign-in by placing oauth2-proxy and your identity provider in front of the dashboard. Everyone who signs in this way shares the operator key, so SSO does not set per-user roles.

## Secret encryption

Secrets in the config store are encrypted at rest with AES-256-GCM. Generate the key with `openssl rand -base64 32` and set it as `SECRETS_ENCRYPTION_KEY`. Without one, a fresh install generates a key on first boot. Back up the key with the database: encrypted secrets cannot be recovered without it.

## Telemetry

OpenTelemetry traces and metrics ship to your collector when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. They are off by default.

Go deeper: [Host requirements](https://docs.agent-swarm.dev/docs/guides/host-requirements), [Deployment](https://docs.agent-swarm.dev/docs/guides/deployment), [Team collaboration](https://docs.agent-swarm.dev/docs/features/team-collaboration), [Self-hosted SSO](https://docs.agent-swarm.dev/docs/guides/self-hosted-sso), [Secrets encryption](https://docs.agent-swarm.dev/docs/guides/secrets-encryption), [OpenTelemetry](https://docs.agent-swarm.dev/docs/guides/observability-opentelemetry).
