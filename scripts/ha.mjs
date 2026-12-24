// The high availability test: sends events without pause while it takes
// away, one after the other, a pod of each application process, the RabbitMQ
// node that leads the ready queue, and then a whole Kubernetes node's worth
// of them, a Postgres replica included. No request may fail, not even once:
// unlike the chaos test, nothing here is retried. Deliveries must keep
// leaving while a RabbitMQ node is away.
//
// Then it takes away the Postgres primary, first in order and then with
// SIGKILL. Requests do fail while a replica takes over, so here the test
// measures for how long. In the end every accepted event must have been
// delivered.
//
//   pnpm k8s:up   (any overlay)
//   pnpm k8s:ha-test
import { execFile } from 'node:child_process';
import { clearInterval, setInterval } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { INSTANCE, INSTANCES, PRIMARY } from './postgres.mjs';

const URL_BASE = process.env.HOOKLINE_URL ?? 'http://127.0.0.1:8088';
const RECEIVER_IN_CLUSTER = 'http://test-receiver:4000/hooks/ha';
const APPS = ['api', 'deliver', 'web'];
const SELECTOR = `app.kubernetes.io/name in (${APPS.join(',')})`;
// What leaves a drained node: the application, its RabbitMQ node and its
// Postgres replica.
const DRAINED = `app.kubernetes.io/name in (${[...APPS, 'rabbitmq', 'postgresql'].join(',')})`;
const RABBITMQ_NODES = 3;
const RATE = 20;
// The longest the API may go without accepting events in a failover.
const FAILOVER_SECONDS = 60;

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
    signal: AbortSignal.timeout(30_000),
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
  await waitForRabbitMQ();
  await waitForPostgres();
}

const isReady = ({ metadata, status }) =>
  !metadata.deletionTimestamp &&
  status.conditions?.some(
    ({ type, status }) => type === 'Ready' && status === 'True',
  );

// Counts the pods themselves: right after one is deleted, the StatefulSet's
// status can still say that every replica is ready.
async function waitForRabbitMQ() {
  const deadline = Date.now() + 180_000;
  for (;;) {
    const { items } = JSON.parse(
      await kubectl(
        'get',
        'pods',
        '--selector',
        'app.kubernetes.io/name=rabbitmq',
        '--output',
        'json',
      ),
    );
    if (items.filter(isReady).length === RABBITMQ_NODES) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error('RabbitMQ does not have every node ready');
    }
    await sleep(1000);
  }
}

async function postgresPrimary() {
  const { items } = JSON.parse(
    await kubectl('get', 'pods', '--selector', PRIMARY, '--output', 'json'),
  );
  return items.find(isReady);
}

// Waits until every instance is ready and the primary has recorded that both
// replicas have its confirmed commits. Until it does, the operator promotes
// no one, so taking the primary away again would leave no database.
async function waitForPostgres() {
  const deadline = Date.now() + 240_000;
  for (;;) {
    const [{ items }, primary, quorum] = await Promise.all([
      kubectl('get', 'pods', '--selector', INSTANCE, '--output', 'json').then(
        JSON.parse,
      ),
      postgresPrimary(),
      kubectl(
        'get',
        'failoverquorums.postgresql.cnpg.io',
        'postgres',
        '--ignore-not-found',
        '--output',
        'json',
      ).then((output) => JSON.parse(output || '{}')),
    ]);
    if (
      items.filter(isReady).length === INSTANCES &&
      primary &&
      quorum.status?.primary === primary.metadata.name &&
      quorum.status.standbyNames?.length === INSTANCES - 1
    ) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error('Postgres does not have every instance ready');
    }
    await sleep(1000);
  }
}

// The ready queue, as any RabbitMQ node sees it.
async function readyQueue() {
  const queues = JSON.parse(
    await kubectl(
      'exec',
      'statefulset/rabbitmq',
      '--container',
      'rabbitmq',
      '--',
      'rabbitmqctl',
      'list_queues',
      'name',
      'leader',
      'members',
      '--quiet',
      '--formatter',
      'json',
    ),
  );
  return queues.find((queue) => queue.name === 'deliveries.ready');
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

const queue = await readyQueue();
check(
  'The ready queue has a copy on every RabbitMQ node',
  queue?.members.length === RABBITMQ_NODES,
  `${queue?.members.length} copies`,
);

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
let current = 'before any disruption';
let n = 0;

// Sends events until the returned function is called. That one waits for the
// last answers and returns when each event was accepted, and the errors.
function startSending() {
  const acceptedAt = [];
  const errors = [];
  const inFlight = new Set();
  const timer = setInterval(() => {
    const during = current;
    const sent = request('/v1/events', {
      method: 'POST',
      apiKey,
      body: { type: 'ha.event', payload: { n: n++ } },
    })
      .then((event) => {
        accepted.push(event.id);
        acceptedAt.push(Date.now());
      })
      .catch((error) => errors.push(`${during}: ${error.message}`))
      .finally(() => inFlight.delete(sent));
    inFlight.add(sent);
  }, 1000 / RATE);
  return async () => {
    clearInterval(timer);
    await Promise.all(inFlight);
    return { acceptedAt, errors };
  };
}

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

// Sends one more event and waits for its delivery.
async function deliversNow(description) {
  const start = Date.now();
  const { id } = await request('/v1/events', {
    method: 'POST',
    apiKey,
    body: { type: 'ha.event', payload: { n: n++ } },
  });
  accepted.push(id);
  let status;
  while (status !== 'succeeded' && Date.now() - start < 30_000) {
    await sleep(250);
    const event = await request(`/v1/events/${id}`, { apiKey });
    status = event.deliveries[0].status;
  }
  check(
    description,
    status === 'succeeded',
    `${status} after ${((Date.now() - start) / 1000).toFixed(1)} s`,
  );
}

const stopSending = startSending();
let steady;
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

  const leader = (await readyQueue()).leader.match(/^rabbit@([^.]+)\./)[1];
  current = 'deleting the RabbitMQ node that leads the ready queue';
  console.log(`- ${current}: ${leader}`);
  await kubectl('delete', 'pod', leader);
  await waitForRabbitMQ();

  // The node with the most of the application on it, other than the Postgres
  // primary's: draining that one changes the primary, which comes later. Only
  // the application, RabbitMQ and Postgres are evicted, through the
  // disruption budgets.
  const primaryNode = (await postgresPrimary()).spec.nodeName;
  const perNode = Map.groupBy(
    (await pods()).filter((pod) => pod.node !== primaryNode),
    (pod) => pod.node,
  );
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
    DRAINED,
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
  // The RabbitMQ and Postgres pods of that node have nowhere else to go, so
  // until the uncordon each runs on the other two.
  await deliversNow(
    'Deliveries leave with a RabbitMQ node and a Postgres replica away',
  );
} finally {
  steady = await stopSending();
  if (drained) {
    await kubectl('uncordon', drained);
  }
}
check(
  'No request failed',
  steady.errors.length === 0,
  `${steady.acceptedAt.length} accepted, ${steady.errors.length} failed ${steady.errors.slice(0, 5).join('; ')}`,
);
await waitForRabbitMQ();

// Takes the Postgres primary away while events are sent, and measures the
// longest time between two accepted ones: requests that wait count as much
// as requests that fail.
for (const [how, flags] of [
  ['in order', ['--wait=false']],
  ['with SIGKILL', ['--force', '--grace-period=0', '--wait=false']],
]) {
  await waitForPostgres();
  const old = (await postgresPrimary()).metadata.name;
  current = `taking the Postgres primary away ${how}`;
  console.log(`- ${current}: ${old}`);
  const stop = startSending();
  let result;
  try {
    await sleep(2000);
    await kubectl('delete', 'pod', old, ...flags);
    // The old primary comes back as a replica of the new one.
    await sleep(5000);
    await waitForPostgres();
    await settle();
    await sleep(2000);
  } finally {
    result = await stop();
  }
  const { acceptedAt, errors } = result;
  acceptedAt.sort((a, b) => a - b);
  const longest =
    Math.max(...acceptedAt.slice(1).map((at, i) => at - acceptedAt[i])) / 1000;
  const primary = (await postgresPrimary()).metadata.name;
  check(
    `A replica took over from a primary taken away ${how}`,
    primary !== old && longest <= FAILOVER_SECONDS,
    `${old} to ${primary}, ${longest.toFixed(1)} s without accepting events, ${acceptedAt.length} accepted, ${errors.length} failed`,
  );
}

// A delivery the worker could not record in the meantime waits for its turn
// to be tried again.
const deadline = Date.now() + 120_000;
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
  'Every accepted event was delivered',
  pending.length === 0,
  `${accepted.length - pending.length} of ${accepted.length}`,
);
if (failures.length > 0) {
  process.exitCode = 1;
}
