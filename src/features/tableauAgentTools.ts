import { Config } from '../config.js';
import { getFeatureGate } from './init.js';

/**
 * Tableau Agent tools (`tableau-agent-start-conversation`, `tableau-agent-ask`) are off by default.
 * They need the `tableau-agent-tools` feature flag. `TABLEAU_AGENT_TOOLS_ENABLED=false` turns them
 * off even when the flag is on, but the env var can't turn them on by itself: until the license and
 * permission gates land, the flag is the only gate.
 */
export async function isTableauAgentToolsEnabled(
  config: Pick<Config, 'tableauAgentToolsEnabled'>,
): Promise<boolean> {
  if (config.tableauAgentToolsEnabled === false) {
    return false;
  }
  return await getFeatureGate().isFeatureEnabled('tableau-agent-tools');
}
