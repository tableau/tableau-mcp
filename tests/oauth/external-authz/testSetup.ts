// Install the IdP stub first so the telemetry guard can still detect unexpected calls.
import './mockIdp.js';
import '../../../src/testTelemetryGuard.js';
import '../mockRestApi.js';

import { setEnv } from './testEnv.js';

// Resolve features.json from the repo root when running directly from TypeScript.
vi.mock('../../../src/utils/getDirname.js', () => ({ getDirname: () => process.cwd() }));

setEnv();
beforeEach(setEnv);
