// Entrypoint for the Solana 1H Bars Sprint (7b8f6397). The grader runs
// `node /bot/main.ts` under the agent-fun/bars-replay/v1 harness; the
// trading logic lives in strategy.ts and the protocol shim is this
// competition kit's sdk/makefun-bars.ts, vendored byte for byte under
// vendor/.

import { runBars } from './vendor/makefun-bars.ts';
import { createVolBreakoutRotation } from './strategy.ts';

await runBars(createVolBreakoutRotation());
