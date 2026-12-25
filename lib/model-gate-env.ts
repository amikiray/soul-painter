import { isTruthyEnv } from '@/lib/env';

export function isModelGateEnabled(): boolean {
  return isTruthyEnv(process.env.MODEL_GATE_ENABLED);
}
