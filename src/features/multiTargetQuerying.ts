import { Config, isExternalJwtAuth } from '../config.js';
import { getFeatureGate } from './init.js';

/**
 * M2 multi-server/site querying is on only with the multi-target-querying flag AND external JWT
 * OAuth. Every M2 tool and parameter gates on this so they switch on and off together.
 */
export async function isMultiTargetQueryingEnabled(
  config: Pick<Config, 'auth' | 'oauth'>,
): Promise<boolean> {
  // Mode first, so non-EAS deployments never consult the feature gate for M2.
  if (!isExternalJwtAuth(config)) {
    return false;
  }
  return await getFeatureGate().isFeatureEnabled('multi-target-querying');
}
