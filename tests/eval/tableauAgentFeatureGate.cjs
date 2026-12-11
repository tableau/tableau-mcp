/* eslint-disable @typescript-eslint/explicit-function-return-type, @typescript-eslint/no-require-imports */

const features = require('../../features.json');

// Forces tableau-agent-tools on; every other flag keeps its features.json value.
class TableauAgentFeatureGate {
  async isFeatureEnabled(featureName) {
    return featureName === 'tableau-agent-tools' || Boolean(features[featureName]);
  }
}

module.exports = { FeatureGateProvider: TableauAgentFeatureGate };
