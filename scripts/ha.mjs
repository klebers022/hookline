// The high availability test: sends events without pause while it takes
// away, one after the other, a pod of each application process and then a
// whole node's worth of them. No request may fail, not even once: unlike
// the chaos test, nothing here is retried. Then every event must have been
// delivered.
//
//   pnpm k8s:up   (any overlay)
//   pnpm k8s:ha-test
//
// Postgres and RabbitMQ stay where they are: each still has one pod.
import { execFile } from 'node:child_process';
import { clearInterval, setInterval } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const URL_BASE = process.env.HOOKLINE_URL ?? 'http://127.0.0.1:8088';
const RECEIVER_IN_CLUSTER = 'http://test-receiver:4000/hooks/ha';
const APPS = ['api', 'deliver', 'web'];
const SELECTOR = `app.kubernetes.io/name in (${APPS.join(',')})`;
const RATE = 20;

// Never blocks: the events keep going out while a command runs.
async function kubectl(...args) {
  const { stdout } = await promisify(execFile)('kubectl', [
    '--namespace',
    'hookline',
    ...args,
  ]);
  return stdout;
}

// The application's running pods, with the node each one is on.
async function pods() {
  const { items } = JSON.parse(
    await kubectl('get', 'pods', '--selector', SELECTOR, '--output', 'json'),
  );
  return items
    .filter((pod) => !pod.metadata.deletionTimestamp)
    .map((pod) => ({
      app: pod.metadata.labels['app.kubernetes.io/name'],
      name: pod.metadata.name,
      node: pod.spec.nodeName,
    }));
}

async function request(path, { method = 'GET', body, apiKey } = {}) {
  const response = await fetch(`${URL_BASE}${path}`, {
    method,
    headers: {
      ...(body && { 'content-type': 'application/json' }),
      ...(apiKey && { authorization: `Bearer ${apiKey}` }),
    },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }
  return response.json();
}

async function waitForRollouts() {
  for (const app of APPS) {
    await kubectl('rollout', 'status', `deploy/${app}`, '--timeout=120s');
  }
}

const failures = [];
function check(description, ok, detail) {
  if (!ok) {
    failures.push(description);
  }
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${description}: ${detail}`);
}

// ---------------------------------------------------------------------------

await waitForRollouts();
const before = await pods();
for (const app of APPS) {
  const nodes = before.filter((pod) => pod.app === app).map((pod) => pod.node);
  check(
    `${app} runs on two nodes`,
    nodes.length >= 2 && new Set(nodes).size >= 2,
    nodes.join(', '),
  );
}

const created = await kubectl(
  'exec',
  'deploy/api',
  '--',
  'node',
  'dist/scripts/create-project.js',
  `ha-${Date.now()}`,
);
const apiKey = created.match(/API key \(shown only once\): (\S+)/)?.[1];
if (!apiKey) {
  throw new Error('No API key in the output of create-project');
}
await request('/control/ha', { method: 'POST', body: { status: 200 } });
await request('/v1/endpoints', {
  method: 'POST',
  apiKey,
  body: { url: RECEIVER_IN_CLUSTER, event_types: ['ha.event'] },
});

const accepted = [];
const errors = [];
let current = 'before any disruption';
const inFlight = new Set();
let n = 0;
const sender = setInterval(() => {
  const during = current;
  const sent = request('/v1/events', {
    method: 'POST',
    apiKey,
    body: { type: 'ha.event', payload: { n: n++ } },
  })
    .then((event) => accepted.push(event.id))
    .catch((error) => errors.push(`${during}: ${error.message}`))
    .finally(() => inFlight.delete(sent));
  inFlight.add(sent);
}, 1000 / RATE);

// Waits until every process has all of its pods ready again.
async function settle() {
  const deadline = Date.now() + 120_000;
  for (;;) {
    await sleep(1000);
    const [running, { items }] = await Promise.all([
      pods(),
      kubectl('get', 'deploy', ...APPS, '--output', 'json').then(JSON.parse),
    ]);
    const ready = items.every(
      ({ metadata, spec, status }) =>
        status.readyReplicas === spec.replicas &&
        running.filter((pod) => pod.app === metadata.name).length ===
          spec.replicas,
    );
    if (ready) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`Not ready two minutes after: ${current}`);
    }
  }
}

let drained;
try {
  await sleep(3000);
  for (const app of APPS) {
    const pod = (await pods()).find((candidate) => candidate.app === app);
    current = `deleting a pod of ${app}`;
    console.log(`- ${current}: ${pod.name}`);
    await kubectl('delete', 'pod', pod.name, '--wait=false');
    await settle();
  }

  // The node with the most of the application on it. Only the application's
  // pods are evicted, through the disruption budgets.
  const perNode = Map.groupBy(await pods(), (pod) => pod.node);
  const [node, onNode] = [...perNode].sort(
    ([, a], [, b]) => b.length - a.length,
  )[0];
  current = `draining ${node}`;
  console.log(`- ${current}: ${onNode.map((pod) => pod.name).join(', ')}`);
  drained = node;
  await kubectl(
    'drain',
    node,
    '--pod-selector',
    SELECTOR,
    '--delete-emptydir-data',
    '--ignore-daemonsets',
    '--timeout=120s',
  );
  await settle();
  check(
    'The drained node has none of the application',
    (await pods()).every((pod) => pod.node !== node),
    node,
  );
  await sleep(3000);
} finally {
  clearInterval(sender);
  if (drained) {
    await kubectl('uncordon', drained);
  }
}
await Promise.all(inFlight);

const deadline = Date.now() + 60_000;
let pending = [...accepted];
while (pending.length > 0 && Date.now() < deadline) {
  const statuses = await Promise.all(
    pending.slice(0, 50).map(async (id) => {
      const event = await request(`/v1/events/${id}`, { apiKey });
      return [id, event.deliveries[0].status];
    }),
  );
  const done = new Set(
    statuses.filter(([, status]) => status === 'succeeded').map(([id]) => id),
  );
  pending = pending.filter((id) => !done.has(id));
  if (done.size === 0) {
    await sleep(500);
  }
}

check(
  'No request failed',
  errors.length === 0,
  `${accepted.length} accepted, ${errors.length} failed ${errors.slice(0, 5).join('; ')}`,
);
check(
  'Every accepted event was delivered',
  pending.length === 0,
  `${accepted.length - pending.length} of ${accepted.length}`,
);
if (failures.length > 0) {
  process.exitCode = 1;
}
