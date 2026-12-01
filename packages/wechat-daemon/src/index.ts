#!/usr/bin/env node
export { runDaemon } from "./daemon/boot/index.js";
export {
  brainErrorMessage,
  brainFailurePlan,
  isFastLane,
  parseBrainEscape,
  parseControl,
  parseTaskControl,
  shouldResumeInBrainQueue,
} from "./daemon/daemon-routing.js";
export type { TaskFacts } from "./daemon/daemon-routing.js";
export {
  parallelTaskHint,
  planProgressEmission,
  shouldSendToolEnd,
} from "./daemon/turn/turn-policy.js";
export type { ProgressEmissionPlan } from "./daemon/turn/turn-policy.js";
