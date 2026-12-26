import { defineConfig, mergeConfig } from 'vitest/config';

import { configShared } from './configShared';

export default mergeConfig(
  defineConfig(configShared),
  defineConfig({
    test: {
      dir: 'tests/oauth/external-authz',
      setupFiles: './tests/oauth/external-authz/testSetup.ts',
      fileParallelism: false,
    },
  }),
);
