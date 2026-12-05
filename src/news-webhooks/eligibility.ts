import { currentAlertKey } from "../alerts/limits";

export function eligibleNewsKey(at: string): string {
  return `${currentAlertKey(at)} AND a.plan IN ('pro', 'business')`;
}
