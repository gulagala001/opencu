// Exercise the programming library with synthetic backends. DSH integration
// waits for native CU and deliberately never accepts a desktop backend.
import { acquireOpenCU, installTools } from '../src/dsh/index.mjs';
export default {
  name: 'opencu-library-fixture',
  async apply(ctx, config) {
    if (config.registerTools === false) acquireOpenCU(ctx, { config });
    else await installTools(ctx, { config }).ready;
  },
};
