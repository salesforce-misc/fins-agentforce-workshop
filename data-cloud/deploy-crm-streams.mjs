import { setTimeout as delay } from 'node:timers/promises';

const fscPermissions = [
  'PermissionsFSCInsurancePlatformUser',
  'PermissionsFSCInsPolicyAdminPlatformUser',
  'PermissionsFSCInsClaimMgmtPlatformUser',
  'PermissionsFscPlansAndGoalsUser',
  'PermissionsInterestTaggingUserAccess',
];
const fscObjects = new Set(['Claim', 'InsurancePolicyAsset', 'InsurancePolicyCoverage', 'InsurancePolicyParticipant']);

const normalize = name => name.replace(/__c$/, '_c').replace(/__+/g, '_');

export async function deployCrmStreams(request, scope) {
  const connectorType = 'SalesforceDotCom';
  const connectionName = 'SalesforceDotCom_Home';
  const { result: { connections } } = await request('connections', { connectorType });
  const connector = connections.find(connection => connection.name === connectionName);
  if (!connector) throw new Error('The local Salesforce CRM connection is unavailable.');

  const { result: { dataStreams } } = await request('data-streams', { limit: '200' });
  const existing = new Map(dataStreams.map(stream => [stream.name, stream]));
  const definitions = scope.crmStreams.map(stream => ({
    ...stream, name: `FINS_${normalize(stream.sourceObject)}`,
  }));

  if (definitions.some(({ name, sourceObject }) => fscObjects.has(sourceObject) && !existing.has(name))) {
    const query = `SELECT Id, ${fscPermissions.join(', ')} FROM PermissionSet WHERE Name = 'sfdc_a360_sfcrm_data_extract'`;
    const { result: { records } } = await request('../query', { q: query });
    if (records.length !== 1) throw new Error('Expected one Data Cloud Salesforce Connector permission set.');
    const [permissions] = records;
    const missing = fscPermissions.filter(permission => !permissions[permission]);
    if (missing.length) {
      await request(`../sobjects/PermissionSet/${permissions.Id}`, '',
        Object.fromEntries(missing.map(permission => [permission, true])), 'PATCH');
    }
  }

  for (const { sourceObject, category, primaryKey, fields, name } of definitions) {
    const current = existing.get(name);
    if (current) {
      if (current.connectorInfo?.connectorDetails?.name !== connectionName
          || current.connectorInfo?.connectorDetails?.sourceObject !== sourceObject
          || current.dataLakeObjectInfo?.name !== `${name}__dll`
          || ![primaryKey, ...fields].every(field =>
            current.dataLakeObjectInfo.fields?.some(actual => actual.name === normalize(field)))) {
        throw new Error(`Existing stream ${name} differs from the workshop definition.`);
      }
      continue;
    }

    const resource = `connections/${connector.id}/objects/${sourceObject}/fields`;
    const { result: schema } = await request(resource, '', { advancedAttributes: {} });
    const byName = new Map(schema.fields.map(field => [field.name, field]));
    const requiredFields = [primaryKey, ...fields];
    const missing = requiredFields.filter(field => !byName.has(field));
    if (missing.length) throw new Error(`${sourceObject} connector fields unavailable: ${missing.join(', ')}`);
    const hasModstamp = byName.has('SystemModstamp');
    const selected = [...new Set([...requiredFields, ...(hasModstamp ? ['SystemModstamp'] : [])])]
      .map(field => byName.get(field));

    await request('data-streams', '', {
      name, label: name, datasource: connectionName, datastreamType: 'SFDC', dataAccessMode: 'Ingest',
      connectorInfo: { connectorType, connectorDetails: { name: connectionName, sourceObject } },
      dataLakeObjectInfo: {
        name: `${name}__dll`, label: name, category, dataspaceInfo: [{ name: scope.dataSpace }],
        ...(hasModstamp && { recordModifiedFieldName: 'SystemModstamp' }),
        dataLakeFieldInputRepresentations: selected.map(field => ({
          name: normalize(field.name), label: field.label, dataType: field.type,
          isPrimaryKey: field.name === primaryKey,
        })),
      },
      sourceFields: selected.map(field => ({ name: field.name, dataType: field.type })),
      mappings: [],
      refreshConfig: { refreshMode: 'UPSERT', frequency: { frequencyType: 'BATCH' } },
    });
    console.log(`Submitted CRM stream ${name}`);
  }

  const names = new Set(definitions.map(({ name }) => name));
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const { result } = await request('data-streams', { limit: '200' });
    const streams = result.dataStreams.filter(stream => names.has(stream.name));
    if (streams.length === names.size && streams.every(stream => stream.status === 'ACTIVE')) return streams;
    const failed = streams.filter(stream => ['ERROR', 'FAILED', 'FAILURE'].includes(stream.status));
    if (failed.length) throw new Error(`Data Cloud rejected streams: ${failed.map(stream => stream.name).join(', ')}`);
    await delay(5_000);
  }
  throw new Error('The workshop CRM streams did not all become active within three minutes.');
}

export async function startInitialRefreshes(request, streams) {
  for (const stream of streams) {
    if (stream.lastRunStatus && !['NONE', 'FAILURE'].includes(stream.lastRunStatus)) continue;
    const { result } = await request(`data-streams/${stream.name}/actions/run`, '', {});
    if (!result.success) throw new Error(`Unable to queue ${stream.name}: ${JSON.stringify(result.errors)}`);
    console.log(`Queued first refresh for ${stream.name}`);
  }
}
