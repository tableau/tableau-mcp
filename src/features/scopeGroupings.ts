import { Config } from '../config.js';
import { getFeatureGate } from './init.js';

/**
 * Group API scopes are on when either `ENABLE_SCOPE_GROUPINGS` is `true` or the `scope-groupings`
 * feature flag is on.
 */
export async function isScopeGroupingsEnabled(
  config: Pick<Config, 'enableScopeGroupings'>,
): Promise<boolean> {
  return (
    config.enableScopeGroupings || (await getFeatureGate().isFeatureEnabled('scope-groupings'))
  );
}
