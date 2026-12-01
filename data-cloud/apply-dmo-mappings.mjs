import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { deployCrmStreams, startInitialRefreshes } from './deploy-crm-streams.mjs';

const [mode, targetOrg, ...extraArgs] = process.argv.slice(2);
if (!['--verify', '--apply', '--deploy'].includes(mode) || !targetOrg || extraArgs.length) {
  console.error('Usage: node data-cloud/apply-dmo-mappings.mjs --verify|--apply|--deploy <target-org>');
  process.exit(1);
}

const plan = JSON.parse(await readFile(new URL('./dmo-mappings.json', import.meta.url), 'utf8'));
const authHelper = fileURLToPath(new URL('../scripts/org-auth.cjs', import.meta.url));
const { result: auth } = JSON.parse(execFileSync(process.execPath, [authHelper, targetOrg], { encoding: 'utf8' }));
const service = new URL('/services/data/v66.0/ssot/', auth.instanceUrl);
const dataspace = new URLSearchParams({ dataspace: plan.dataSpace });
const failures = [];

async function request(resource, params, payload, method = payload === undefined ? 'GET' : 'POST') {
  const url = new URL(resource, service);
  url.search = new URLSearchParams(params);
  const response = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${auth.accessToken}`, 'Content-Type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
  const result = response.status === 204 ? null : await response.json();
  if (!response.ok && (response.status !== 404 || method !== 'GET')) {
    throw new Error(`HTTP ${response.status} ${JSON.stringify(result)}`);
  }
  return { status: response.status, result };
}

const canWrite = mode !== '--verify';
let streams;
if (mode === '--deploy') {
  const scope = JSON.parse(await readFile(new URL('./ingestion-scope.json', import.meta.url), 'utf8'));
  streams = await deployCrmStreams(request, scope);
  // Fresh scratch orgs can expose streams before the standard model finishes provisioning.
  const standardDmos = [...new Set(plan.mappings.map(mapping => mapping.targetEntityDeveloperName))]
    .filter(name => name.startsWith('ssot__'));
  const deadline = Date.now() + 20 * 60_000;
  for (const name of standardDmos) {
    let result = await request(`data-model-objects/${name}`, dataspace);
    if (result.status === 404) {
      console.log(`Waiting for Data Cloud to provision ${name}`);
    }
    while (result.status === 404 && Date.now() < deadline) {
      await delay(10_000);
      result = await request(`data-model-objects/${name}`, dataspace);
    }
    if (result.status === 404) {
      throw new Error(`Standard DMO ${name} is unavailable. Check the Standard Data Model provisioning status, then rerun the Data Cloud stage.`);
    }
  }
}

for (const definition of plan.customDmos) {
  const name = `${definition.name}__dlm`;
  try {
    let { result, status } = await request(`data-model-objects/${name}`, dataspace);
    if (status === 404 && canWrite) {
      ({ result } = await request('data-model-objects', '', definition));
    }
    if (result.name !== name || !definition.fields.every(field => result.fields.some(actual =>
      actual.name === `${field.name}__c` && actual.type === field.dataType
      && Boolean(actual.isPrimaryKey) === field.isPrimaryKey
    ))) {
      throw new Error('Expected DMO fields and primary key were not found.');
    }
    console.log(`${name} schema verified`);
  } catch (error) {
    failures.push(`${name} — ${error.message}`);
  }
}

for (const { crmObject, sourceEntityDeveloperName, targetEntityDeveloperName, fieldMapping } of plan.mappings) {
  try {
    const params = new URLSearchParams(dataspace);
    params.set('dloDeveloperName', sourceEntityDeveloperName);
    params.set('dmoDeveloperName', targetEntityDeveloperName);
    const { result } = await request('data-model-object-mappings', params);
    let mapping = result.objectSourceTargetMaps?.find(item =>
      item.sourceEntityDeveloperName === sourceEntityDeveloperName
      && item.targetEntityDeveloperName === targetEntityDeveloperName
    );
    if (!mapping && canWrite) {
      ({ result: mapping } = await request('data-model-object-mappings', dataspace, {
        sourceEntityDeveloperName, targetEntityDeveloperName, fieldMapping,
      }));
    }
    if (!mapping?.fieldMappings || !fieldMapping.every(expected => mapping.fieldMappings.some(actual =>
      actual.sourceFieldDeveloperName === expected.sourceFieldDeveloperName
      && actual.targetFieldDeveloperName === expected.targetFieldDeveloperName
    ))) {
      throw new Error('Expected field mappings were not found.');
    }
    if (mode === '--verify' && mapping.status !== 'ACTIVE') {
      throw new Error(`Mapping status is ${mapping.status}.`);
    }
    console.log(`${crmObject} → ${targetEntityDeveloperName} (${mapping.status})`);
  } catch (error) {
    failures.push(`${crmObject} — ${error.message}`);
  }
}

if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
} else if (streams) {
  await startInitialRefreshes(request, streams);
}
