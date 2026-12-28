import { defineConfig, mergeConfig } from 'vitest/config';

import { configShared } from './configShared';
import { testEnv } from './tests/oauth/external-authz/testEnv';

export default mergeConfig(
  defineConfig(configShared),
  defineConfig({
    test: {
      dir: 'tests/oauth/external-authz',
      setupFiles: './tests/oauth/external-authz/testSetup.ts',
      env: testEnv,
      fileParallelism: false,
    },
  }),
);
