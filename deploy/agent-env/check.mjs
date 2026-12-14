// Health checks for the full-stack instance. Node 22+, no dependencies.
// Env: API_KEY (required), AGENT_ENV_PUBLIC_DOMAIN + INSTANCE, or SWARM_API_URL.
// Exits non-zero on the first failed check. Never prints secret values.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const WORKERS = ['30692eba-4c6e-499f-b698-4f9a7bf5ce01', '9fecf2b1-d716-49ff-9dae-9b7488ceb31a'];
const apiKey = process.env.API_KEY;
assert.ok(apiKey, 'Set API_KEY (the swarm API key you stored with agent-env env set).');
const instance = process.env.INSTANCE ?? 'swarm-full';
const domain = process.env.AGENT_ENV_PUBLIC_DOMAIN;
const api = process.env.SWARM_API_URL ?? (domain && `https://${instance}.${domain}`);
assert.ok(api, 'Set AGENT_ENV_PUBLIC_DOMAIN, or SWARM_API_URL.');
// agent-fs is not published: it is reached only through the API's guarded /agentfs proxy.
const fs = `${api.replace(/\/+$/, '')}/agentfs`;
const taskTimeoutMs = Number(process.env.TASK_TIMEOUT_SECONDS ?? 600) * 1000;

// String join, not new URL(path, base): a root-absolute path would drop the base's /agentfs prefix.
const url = (base, path) => `${base.replace(/\/+$/, '')}${path}`;
async function call(base, path, { method = 'GET', key = apiKey, body } = {}) {
  const res = await fetch(url(base, path), {
    method, signal: AbortSignal.timeout(20000),
    headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  assert.ok(res.ok, `${method} ${path} returned HTTP ${res.status}`);
  return text ? JSON.parse(text) : {};
}
const pass = message => console.log(`PASS ${message}`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 1. API health over the public route.
assert.equal((await call(api, '/health')).status, 'ok');
pass(`API health at ${api}`);

// 2. Both workers registered and not offline.
const { agents } = await call(api, '/api/agents');
for (const id of WORKERS) {
  const agent = agents.find(row => row.id === id);
  assert.ok(agent, `worker ${id} is not registered`);
  assert.notEqual(agent.status, 'offline', `worker ${id} is offline`);
  pass(`worker ${agent.name ?? id} registered, status ${agent.status}`);
}

// 3. The API provisioned its agent-fs org and shared drive, and agent-fs answers through the API proxy.
const config = async key => (await call(api, `/api/config/resolved?key=${key}&includeSecrets=true`)).configs.find(row => row.key === key)?.value;
const orgId = await config('AGENT_FS_DEFAULT_ORG_ID');
const driveId = await config('AGENT_FS_DEFAULT_DRIVE_ID');
const fsKey = (await call(api, '/api/config?includeSecrets=true')).configs.find(row => row.key === 'AGENT_FS_API_KEY' && row.scopeId === WORKERS[1])?.value;
assert.ok(orgId && driveId && fsKey, 'the API has not provisioned agent-fs (org, drive, or key missing)');
assert.equal((await fetch(url(fs, '/health'), { headers: { authorization: `Bearer ${fsKey}` }, signal: AbortSignal.timeout(20000) })).status, 200);
pass(`agent-fs health at ${fs}, swarm org and shared drive provisioned`);

// 4. One trivial task per worker. Worker 2 writes through agent-fs; the check reads it back.
const nonce = `full-stack-${randomUUID()}`;
const path = `/full-stack-check/${nonce}.txt`;
const prompts = [
  'Reply with exactly: full-stack-ok. Do nothing else.',
  `Use the agent-fs CLI to write a file in org ${orgId}, drive ${driveId}, at path ${path}, with exactly this content: ${nonce}. Read it back and reply with only the content you read.`,
];
const tasks = [];
for (const [index, agentId] of WORKERS.entries()) {
  const task = await call(api, '/api/tasks', { method: 'POST', body: {
    task: prompts[index], agentId, routingReason: 'human_pinned', routingNote: 'agent-env full-stack health check',
  } });
  tasks.push({ id: task.id ?? task.task?.id, agentId });
}
const deadline = Date.now() + taskTimeoutMs;
for (const [index, { id, agentId }] of tasks.entries()) {
  let task;
  while (Date.now() < deadline) {
    task = await call(api, `/api/tasks/${id}`);
    if (['completed', 'failed', 'cancelled', 'skipped'].includes(task.status)) break;
    await sleep(5000);
  }
  assert.equal(task?.status, 'completed', `task ${id} on worker ${agentId} ended as ${task?.status ?? 'timeout'}: ${task?.failureReason ?? ''}`);
  // Worker 1 must give the exact reply; worker 2's write is checked in step 5.
  if (index === 0) {
    const output = String(task.output ?? '').trim();
    assert.equal(output, 'full-stack-ok', `task ${id} on worker ${agentId} replied ${JSON.stringify(output.slice(0, 200))}, expected full-stack-ok`);
  }
  pass(`task ${id} completed by worker ${agentId}`);
}

// 5. The file worker 2 wrote is in the swarm's shared drive.
const read = await call(fs, `/orgs/${orgId}/ops`, { method: 'POST', key: fsKey, body: { op: 'cat', driveId, path } });
assert.equal(read.content?.trim(), nonce, 'agent-fs content does not match what the worker was asked to write');
pass(`agent-fs read/write: ${path} holds the nonce worker 2 wrote`);
console.log('ALL CHECKS PASSED');
