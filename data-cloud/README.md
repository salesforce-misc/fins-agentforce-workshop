# FINS workshop Data Cloud metadata

Both bootstrap scripts apply the definitions in this folder after the CRM import and file uploads. They create or reuse the 14 workshop CRM streams and their DLOs in the default data space, create the custom policy payment DMO, apply the field mappings, and queue the initial refreshes.

The deploy step uses Data Cloud Connect REST APIs for streams and mappings. Salesforce warns that deploying the underlying source objects, lake objects, and mapping records directly through file-based Metadata API can create orphaned records. [Salesforce Metadata API guidance](https://developer.salesforce.com/docs/platform/api-metadata/guide/file-based.html)

- [ingestion-scope.json](ingestion-scope.json) defines the CRM objects, primary keys, and fields. The bootstrap reads the connector schema for field types.
- [dmo-mappings.json](dmo-mappings.json) defines the custom payment DMO and 15 mappings for all 14 CRM DLOs. Contact maps to both Individual and Account Contact. The `lakeOnlyFields` entries show which source fields remain available in the DLO.
- [apply-dmo-mappings.mjs](apply-dmo-mappings.mjs) applies or verifies the metadata against a named org.

## Run against an existing workshop org

Use the authenticated alias after loading the workshop CRM data and provisioning Data Cloud with a local CRM connection.

```bash
node data-cloud/apply-dmo-mappings.mjs --deploy <target-org>
node data-cloud/apply-dmo-mappings.mjs --verify <target-org>
```

Use `--apply` when the workshop streams already exist and you only need to apply the DMO definitions and mappings. Refreshes run asynchronously. After they complete, compare source counts and CRM IDs with the resulting DLOs and DMOs.

The bootstrap uploads the two PDFs to Salesforce Files. File-content ingestion and indexing in Data Cloud require separate attachment setup. [Salesforce Files ingestion](https://help.salesforce.com/s/articleView?id=data.c360_a_unstructured_data_connect_content_document.htm&language=en_US&type=5)
