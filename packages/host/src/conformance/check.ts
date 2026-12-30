import { gitDeliveryMachine, checkGitDeliveryTrace } from "./git-delivery-machine.js";
import {
  fail,
  runMachineCheck,
  type ConformanceFailure,
  type ConformanceResult,
  type FailureClass,
  type ForbiddenObservation,
  type Outcome,
  type RequiredObservation,
  type Scenario,
} from "./machine.js";
import { permissionDeliveryMachine, checkPermissionDeliveryTrace } from "./permission-delivery-machine.js";
import { spriteOwnershipMachine, checkSpriteOwnershipTrace } from "./sprite-ownership-machine.js";
import type { TraceStep } from "./trace.js";

export type {
  ConformanceFailure,
  ConformanceResult,
  FailureClass,
  ForbiddenObservation,
  Outcome,
  RequiredObservation,
  Scenario,
};

export {
  checkGitDeliveryTrace,
  checkPermissionDeliveryTrace,
  checkSpriteOwnershipTrace,
};

export function checkTrace(trace: readonly TraceStep[], scenario: Scenario): ConformanceResult {
  switch (scenario.machine) {
    case "permission-delivery":
      return runMachineCheck(permissionDeliveryMachine, trace, scenario);
    case "git-delivery":
      return runMachineCheck(gitDeliveryMachine, trace, scenario);
    case "sprite-ownership":
      return runMachineCheck(spriteOwnershipMachine, trace, scenario);
    default:
      return {
        ok: false,
        failure: fail("IllegalTransition", "machine", `no checker registered for machine ${scenario.machine}`),
      };
  }
}
