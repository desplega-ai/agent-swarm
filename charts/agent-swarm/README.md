# agent-swarm

[Helm](https://helm.sh) chart for [agent-swarm](https://github.com/desplega-ai/agent-swarm) — multi-agent orchestration for Claude Code, Codex, Gemini CLI, and other AI coding assistants.

## TL;DR

```bash
# 1. Create a Secret with at least API_KEY and your provider credential.
kubectl create secret generic agent-swarm-secrets \
  --from-literal=API_KEY=$(openssl rand -hex 32) \
  --from-literal=CLAUDE_CODE_OAUTH_TOKEN=<your-token>

# 2. Install.
helm install swarm oci://ghcr.io/desplega-ai/charts/agent-swarm \
  --set auth.existingSecret=agent-swarm-secrets
```

Omit `--version` for latest, or pin the release you want.

This installs the API and the CLI's **Full Swarm**: one lead plus one each of coder, content-reviewer, content-strategist, content-writer, discoverability-optimizer, forward-deployed-engineer, researcher, reviewer, tester, and ux-principles. agent-fs and litestream are opt-in.

That is the agent roster of the reference deployment, [`docker-compose.example.yml`](https://github.com/desplega-ai/agent-swarm/blob/main/docker-compose.example.yml), with one coder where it runs two (add `--set pools.coder.replicas=2` to match it). Keep every pool by default and remove pools only when you have a reason to.

For a smaller install, use [examples/values-minimal.yaml](examples/values-minimal.yaml) with the Secret created above. From the repository root:

```bash
helm install swarm ./charts/agent-swarm \
  -f charts/agent-swarm/examples/values-minimal.yaml \
  --set auth.existingSecret=agent-swarm-secrets
```

The minimal example deploys only lead + coder. Helm merges `pools` maps, so it explicitly sets the other default pools to `null` to remove them.

### Resource sizing

| Pool | CPU request | Memory request | Memory limit |
|---|---|---|---|
| Lead (one) | 500m | 1Gi | 4Gi |
| Each worker (ten) | 250m | 512Mi | 4Gi |
| All default pools | **3 CPU** | **6Gi** | **44Gi** |

These requests reserve a baseline for agents polling for tasks; harness processes start when work arrives. For example, three nodes with 4 CPU each can place lead + two workers on one node and four workers on each remaining node, requesting **1 CPU / 2Gi per node**. Leave additional allocatable capacity for the API, system pods, and active tasks. The API has no resource requests by default. The default persistent storage requirement is **230Gi** (eleven 20Gi personal PVCs plus the API's 10Gi PVC), using the cluster's default StorageClass.

Set `poolDefaults.workerTokenExchange: true` to make each pool pod trade `auth.apiKey` for its own worker token when it starts. `pools.<name>.workerTokenExchange` overrides it for one pool. The default is `false`. See [Move workers to their own token](https://docs.agent-swarm.dev/docs/ui/configuration#move-workers-to-their-own-token).

Workers inherit `poolDefaults.resources`; a nonempty `pools.<name>.resources` replaces the entire resource map. The lead has its own larger allocation. CPU has no limit so tasks can use spare capacity; memory may grow to the per-pod limit. These are starting requests, not a benchmark or a capacity guarantee for simultaneous builds or browsers. Increase requests and cluster capacity for sustained workloads. The minimal example requests **750m CPU / 1.5Gi** across its two pools, with **50Gi** of PVC storage.

## Connect the dashboard

Follow the [Kubernetes and Helm guide](https://docs.agent-swarm.dev/docs/guides/kubernetes) to enable API ingress, configure DNS and TLS, and connect the hosted or self-hosted dashboard. API ingress defaults to disabled; configure `enabled`, `className`, `host`, `annotations`, and `tls` under `ingress` for your controller. The dashboard calls the API directly from your browser. The API already handles CORS; see the guide’s [CORS diagnostics](https://docs.agent-swarm.dev/docs/guides/kubernetes#cors) before adding proxy CORS settings.

## What this chart deploys

| Component | Always | Notes |
|---|---|---|
| API StatefulSet | yes | Single replica (SQLite single-writer). Chart fails to render if `api.replicas != 1`. |
| Pool StatefulSets | yes | One per entry in `.Values.pools`. Each pod persists its `AGENT_ID` to its personal PVC on first boot — scaling up just bumps `replicas`. |
| API Service | yes | ClusterIP by default. |
| Auth Secret | conditional | Created from `auth.*` inline values, or skipped when `auth.existingSecret` is set. |
| ServiceAccounts | conditional | `serviceAccount` (API and agent-fs) and `poolServiceAccount` (every pool pod), both `create: true` by default. Put workload identity annotations on the one whose pods need the cloud role. |
| Ingress | opt-in | `ingress.enabled: true`. Standard `networking.k8s.io/v1` Ingress. |
| Litestream sidecar | opt-in | `litestream.enabled: true`. Streams the SQLite WAL to S3-compatible object storage. |
| agent-fs | opt-in | `agentFs.enabled: true`. Cross-agent searchable filesystem service. |
| RWX shared volume | opt-in | `sharedVolume.existingClaim`. Mount a pre-existing RWX PVC at `/workspace/shared` on every pool pod. |

## Identity model

Every pool pod (workers and the lead) uses `volumeClaimTemplates` for a per-pod PVC at `/workspace/personal`. On first boot, the pod's entrypoint:

1. Reads `/workspace/personal/.agent-id` if it exists → reuses that UUID
2. Otherwise mints a fresh UUID, writes it to the PVC, registers via `join-swarm`

This makes scaling boring: bump `replicas`, new pods come up with new identities. Scaling down leaves the PVC behind, so the agent can be re-introduced if you scale back up. Decommissioning an agent is a manual operation (delete the PVC + delete the agent record via the API).

## Pool roles

Pools are differentiated by the optional `role` field:

```yaml
pools:
  lead:
    replicas: 1
    role: lead          # Marks this pool as the swarm coordinator
    templateId: official/lead
  coder:
    replicas: 4
    role: coder
    templateId: official/coder
```

Constraints (enforced at `helm template` time):

- At most one pool may have `role: lead`
- The lead pool, if present, must have `replicas: 1`

The API also enforces single-lead at runtime via the `join-swarm` tool.

## Cross-agent shared filesystem

The swarm runs by default with **isolated agents** — each pod operates on its personal PVC and an in-pod `/workspace/shared` emptyDir. This is enough for many workflows: tasks, channels, messaging, scheduling, profiles, services, and tracker integrations are all API-DB-backed and work regardless.

Two opt-in patterns for cross-agent file sharing:

### Option 1 — agent-fs (recommended)

Deploys the [agent-fs](https://github.com/desplega-ai/agent-fs) HTTP service alongside the swarm. Provides full-text and semantic search, comments, threads, and conflict-aware writes. When disabled, the swarm uses the built-in `local-fs` provider and files stay local to the API process.

```yaml
agentFs:
  enabled: true
  image:
    tag: 0.18.64
  bucket: my-agent-fs-bucket
  # Optional. When blank, the API boot seeder registers a service user with
  # agent-fs and stores the generated bootstrap key in encrypted swarm_config.
  apiKey: ""
  s3:
    existingSecret: my-agent-fs-s3-creds   # Or inline accessKeyId/secretAccessKey
    endpoint: https://s3.amazonaws.com     # Optional — for S3-compatible providers
    region: us-east-1                      # Optional
  embedding:
    provider: local                         # Or openai/gemini + apiKey
```

The chart defaults `agentFs.proxy` to `true` and serves agent-fs through the API at `/agentfs`. This also exposes public `/share/*` and `/site/*` pages on the API origin. Files (Comb) requires a browser-reachable API URL, derived from `ingress.host` or set through `PUBLIC_MCP_BASE_URL`. Set `agentFs.proxy: false` to disable the proxy. With the proxy disabled, Files requires a public agent-fs URL. The chart derives that URL from `agentFs.publicUrl` or `agentFs.ingress.host` when the agent-fs ingress is enabled.

Local-disk variant (no bucket; objects live on the agent-fs PVC, so keep that PVC backed up):

```yaml
agentFs:
  enabled: true
  storageProvider: local
  storage:
    size: 50Gi
```

### Option 2 — RWX shared volume

If your cluster has a `ReadWriteMany`-capable storage class (NFS, EFS, Filestore, Azure Files, or any CSI driver advertising RWX), pre-create a PVC and point the chart at it:

```yaml
sharedVolume:
  existingClaim: my-rwx-pvc
```

Every pool pod mounts that claim at `/workspace/shared`. Simpler than agent-fs but lacks search, comments, and conflict primitives — and the upstream agents won't automatically know about the shared mount unless you configure them to.

## HTTPS

The hosted dashboard at app.agent-swarm.dev is served over HTTPS, so browsers refuse a plain-HTTP API (mixed content). OAuth callbacks, webhooks, and page links also need a public HTTPS origin. Pick one path:

**cert-manager (recommended).** Install [cert-manager](https://cert-manager.io/docs/installation/), create a ClusterIssuer, then name it in the chart. The chart adds the annotation, requests the certificate, and derives `PUBLIC_MCP_BASE_URL=https://<host>`:

```yaml
ingress:
  enabled: true
  className: nginx
  host: swarm-api.example.com
  certManager:
    clusterIssuer: letsencrypt-prod
agentFs:
  ingress:
    enabled: true
    className: nginx
    host: files.example.com
    certManager:
      clusterIssuer: letsencrypt-prod
```

**Ingress controller with built-in ACME (Traefik, Caddy ingress controller).** Set the controller's annotations under `ingress.annotations` and set `config.publicMcpBaseUrl: https://<host>` explicitly. An empty `ingress.tls` otherwise derives an `http://` public URL.

**TLS terminated outside the cluster (Caddy or a cloud load balancer in front).** Keep `ingress.tls` empty and set `config.publicMcpBaseUrl: https://<host>` explicitly.

Verify with `curl -fsS https://<host>/health` and check `PUBLIC_MCP_BASE_URL` in the API ConfigMap.

### Load balancer health checks

The API answers `401` on `/` (unknown paths are fail-closed), so a load balancer that probes `/` marks every target unhealthy and the ingress never forwards traffic. Probe the unauthenticated `/health` instead. With `ingress.className: alb` the chart sets `alb.ingress.kubernetes.io/healthcheck-path: /health` for you (same for the agent-fs ingress; agent-fs also serves `/health`). Other controllers that probe a path need the equivalent under `ingress.annotations`, for example GKE via a `BackendConfig` with `healthCheck.requestPath: /health`. ingress-nginx and Traefik do not probe a path and need nothing.

## Authentication

Two paths:

### Inline (dev / quickstart only)

```yaml
auth:
  apiKey: super-secret
  claudeCodeOauthToken: sk-ant-oat...
  githubToken: ghp_...
```

The chart creates a Secret from these values. Don't check inline secrets into source control for production.

### existingSecret (recommended for production)

Pre-create a Secret with the keys you need (any combination of `API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GITHUB_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_SIGNING_SECRET`, `SECRETS_ENCRYPTION_KEY`):

```bash
kubectl create secret generic my-swarm-creds \
  --from-literal=API_KEY=... \
  --from-literal=CLAUDE_CODE_OAUTH_TOKEN=...
```

Then point the chart at it:

```yaml
auth:
  existingSecret: my-swarm-creds
```

Compatible with [External Secrets Operator](https://external-secrets.io), HashiCorp Vault, [SOPS](https://github.com/getsops/sops), [sealed-secrets](https://github.com/bitnami-labs/sealed-secrets), or any other secret-management tooling that produces a regular Kubernetes Secret.

## Backups (litestream)

`litestream.enabled: true` deploys a sidecar that streams the SQLite WAL to S3-compatible object storage:

```yaml
litestream:
  enabled: true
  bucket: my-swarm-backup
  endpoint: https://s3.amazonaws.com
  region: us-east-1
  s3:
    existingSecret: my-litestream-creds   # keys: LITESTREAM_ACCESS_KEY_ID, LITESTREAM_SECRET_ACCESS_KEY
```

Restore procedure: see the [litestream docs](https://litestream.io/guides/restore/).

## Sandboxed-script pids containment

The API pod (not a pool pod — see "What this chart deploys") spawns a subprocess sandbox for every script/workflow run (`src/utils/sandboxed-process.ts`). That sandbox's own `ulimit -u` (`JAVASCRIPT_RUNTIME_SANDBOX_MAX_PROCS`, 4096) is a per-real-UID limit shared by the API process itself *and* every concurrently running sandboxed script in that pod — it is headroom for an interpreter's own thread-pool startup, not independent containment against a runaway or malicious script exhausting that shared budget ([issue #1332](https://github.com/desplega-ai/agent-swarm/issues/1332)).

Kubernetes' native pod spec has no per-pod pids field — `resources.limits` only supports `cpu`/`memory`/`ephemeral-storage`. The [RuntimeClass API](https://kubernetes.io/docs/concepts/containers/runtime-class/) doesn't fill that gap either: a `RuntimeClass` object only selects a CRI runtime handler by name and optionally sets `overhead`/`scheduling` — it has no field for OCI PID resources, so pointing a pod at *any* RuntimeClass (an ordinary `runc` one included, and gVisor/Kata by default) applies no `pids.max` on its own. Two ways to add independent containment, neither of which this chart can fully own:

1. **Cluster-wide (works today, no chart change needed):** set the kubelet flag `--pod-max-pids` on the nodes that run the API pod (GA since Kubernetes 1.20, feature gate `SupportPodPidsLimit`). This caps every pod on that node, not just the API pod — coordinate with whoever owns your node pools/kubelet config, since it's out of this chart's control. This is the mechanism to reach for; it demonstrably works with no further provisioning.
2. **Per-pod, via `api.runtimeClassName`:** this field only wires the pod spec to reference a RuntimeClass by name — it does not, by itself, apply any pids ceiling. It's a containment mechanism only if the cluster administrator provisions a **specifically customized runtime handler that demonstrably injects `pids.max`** — e.g. a `runc` handler whose `config.toml` sets `[runtimes.<name>.options] SystemdCgroup` resources with a `pids.max`, or an equivalently configured gVisor/Kata handler — and confirms it (`cat /sys/fs/cgroup/.../pids.max` inside a pod using that handler). A stock/default handler under any of these runtimes gives you none of this:

   ```yaml
   api:
     runtimeClassName: swarm-api-pids-limited
   ```

   Empty (the default) sets no `runtimeClassName` — zero behavior change from before this field existed.

Docker Compose deployments get `pids_limit` directly on the `api` service — see the sizing arithmetic in `docker-compose.example.yml`'s `api.pids_limit` comment. That number was derived from process/thread measurements in a container, not validated against a live compose stack under real load; treat it as a documented starting point and tune it against your own traffic.

### Linux capabilities for dropped-privilege scripts

When the API container runs as `root` (`euid=0`), `setpriv` drops native script and durable script-workflow subprocesses to `nobody:nogroup` (`65534:65534`). If you harden the API container with `securityContext.capabilities.drop: [ALL]`, add back `KILL` alongside the privilege-drop and run-dir ownership capabilities so the API can terminate timed-out or aborted children (`SIGTERM`/`SIGKILL`) instead of hitting `EPERM`:

```yaml
securityContext:
  allowPrivilegeEscalation: false
  capabilities:
    drop: [ALL]
    add: [SETUID, SETGID, CHOWN, DAC_OVERRIDE, FOWNER, KILL]
```

## Configuration

See [`values.yaml`](./values.yaml) for the full configuration surface. Every field is documented inline.

## Development

```bash
helm lint .
helm template .
helm template . --set agentFs.enabled=true --set litestream.enabled=true
```

## License

MIT — see the [agent-swarm repository](https://github.com/desplega-ai/agent-swarm) for full license text.
