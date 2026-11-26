// SPDX-License-Identifier: AGPL-3.0-only
import type { EngineInfo } from "../protocol.ts";
import { EngineError } from "./errors.ts";

declare const __PINETS_VERSION__: string;

export const ENGINE: EngineInfo = {
  name: "pinets",
  version: typeof __PINETS_VERSION__ === "string" ? __PINETS_VERSION__ : "unknown",
};

const MIN_SUPPORTED_VERSION = 5;

/** `//@version=N` from the source. PineTS runs v5 and v6 only. */
export function requireSupportedPineVersion(source: string): number {
  const match = /^\s*\/\/\s*@version\s*=\s*(\d+)/m.exec(source);
  if (!match) {
    throw new EngineError("missing_version", "script has no //@version=N marker");
  }
  const version = Number(match[1]);
  if (version < MIN_SUPPORTED_VERSION) {
    throw new EngineError(
      "unsupported_version",
      `Pine Script v${version} is not supported; only v5 and v6 run unchanged`
    );
  }
  return version;
}
