---
sidebar_position: 1
---

# Configuring Tableau

Tableau MCP works with Tableau Cloud and Tableau Server. What an agent can do depends on which Tableau services are available and whether the signed-in user can use them.

## Required
- **VizQL Data Service (VDS).** Query and metadata tools call this service. Tableau Cloud provides it. On Tableau Server, [enable VDS][vds] if it was turned off.
- **API Access on each data source.** Allow [API Access][api-access] for the user on every data source they will query. A query that fails with 403 Forbidden usually means this capability is denied. See [403 Forbidden](../getting-started/README.md#403-forbidden).

## Optional
- **Data Catalog.** Enables the Metadata API so agents can use metadata and lineage. Tableau Server users may need to [enable Metadata API][metadata]. Tools still run without it, but return less context.
- **Tableau Pulse.** Required only for Pulse tools. [Enable Pulse’s AI capabilities][pulse]. Tableau Server cannot use Tableau Pulse.

[vds]:
  https://help.tableau.com/current/server-linux/en-us/cli_configuration-set_tsm.htm#featuresvizqldataservicedeploywithtsm
[api-access]:
  https://help.tableau.com/current/api/vizql-data-service/en-us/docs/vds_configuration.html
[metadata]:
  https://help.tableau.com/current/api/metadata_api/en-us/docs/meta_api_start.html#enable-the-tableau-metadata-api-for-tableau-server
[pulse]:
  https://help.tableau.com/current/online/en-us/pulse_set_up.htm
