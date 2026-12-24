// Postgres in the cluster is three pods, and which one is the primary
// changes (ADR 17). The CloudNativePG operator labels them.
import { execFileSync } from 'node:child_process';

export const INSTANCES = 3;
export const INSTANCE = 'cnpg.io/cluster=postgres';
export const PRIMARY = `${INSTANCE},cnpg.io/instanceRole=primary`;

function kubectl(...args) {
  return execFileSync('kubectl', ['--namespace', 'hookline', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// The primary's pod. Throws while there is none, in the middle of a failover.
export function primaryPod() {
  const [pod] = kubectl(
    'get',
    'pods',
    '--selector',
    PRIMARY,
    '--output',
    'jsonpath={.items[*].metadata.name}',
  )
    .split(/\s+/)
    .filter(Boolean);
  if (!pod) {
    throw new Error('Postgres has no primary');
  }
  return pod;
}

// Runs a query on the primary and returns psql's unaligned output. Inside
// the pod only the postgres user gets in without a password.
export function psql(query, separator) {
  return kubectl(
    'exec',
    primaryPod(),
    '--container',
    'postgres',
    '--',
    'psql',
    '--username',
    'postgres',
    '--dbname',
    'hookline',
    '--tuples-only',
    '--no-align',
    '--field-separator',
    separator,
    '--command',
    query,
  );
}
