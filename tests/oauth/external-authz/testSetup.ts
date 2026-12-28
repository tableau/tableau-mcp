// The IdP stub delegates other requests to the guard. Telemetry sees every request.
import '../networkGuard.js';
import './mockIdp.js';
import '../../../src/testTelemetryGuard.js';
import '../mockRestApi.js';

import { setEnv } from './testEnv.js';

// Resolve features.json from the repo root when running directly from TypeScript.
vi.mock('../../../src/utils/getDirname.js', () => ({ getDirname: () => process.cwd() }));

setEnv();
beforeEach(setEnv);
