import type { Mode } from "../config.js";
import {
  NotImplementedError,
  type Backend,
  type CreatedSession,
  type Loaded,
  type Observation,
  type SessionSummary,
} from "./types.js";

const MESSAGE =
  'The Devin API v3 backend is not implemented in devin-subagent v0.1. Remove `"backend": "api"` from the config to use the ACP backend (default, uses the existing Devin CLI login).';

/**
 * Optional backend for the Devin API v3. Enabled only when the config selects it and
 * DEVIN_API_KEY is set in the environment. The key is read from the environment on
 * demand and never written anywhere. v0.1 only provides the interface.
 */
export class ApiV3Backend implements Backend {
  readonly name = "api-v3";

  constructor(private readonly readKey: () => string | undefined = () => process.env.DEVIN_API_KEY) {
    if (!this.readKey()) throw new Error('backend "api" needs the DEVIN_API_KEY environment variable');
  }

  create(): Promise<CreatedSession> {
    return Promise.reject(new NotImplementedError(MESSAGE));
  }
  prompt(): Promise<void> {
    return Promise.reject(new NotImplementedError(MESSAGE));
  }
  observe(): Promise<Observation> {
    return Promise.reject(new NotImplementedError(MESSAGE));
  }
  load(): Promise<Loaded> {
    return Promise.reject(new NotImplementedError(MESSAGE));
  }
  cancel(): Promise<boolean | null> {
    return Promise.reject(new NotImplementedError(MESSAGE));
  }
  abandonTurn(): void {}
  list(_mode: Mode, _limit: number): Promise<SessionSummary[]> {
    return Promise.reject(new NotImplementedError(MESSAGE));
  }
  onTurnEnd(): void {}
  async close(): Promise<void> {}
}
