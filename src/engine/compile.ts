// SPDX-License-Identifier: AGPL-3.0-only
// Compile = transpile + scan inputs + a dry run on synthetic candles, so a script
// that throws at runtime is caught at import time, not on the first live bar.
import { createHash } from "node:crypto";
import { Indicator, PineTS } from "pinets";
import type { CompileRequest, CompileResult, PineInputMeta } from "../protocol.ts";
import { classifyScriptError, EngineError } from "./errors.ts";
import { SyntheticProvider } from "./providers/synthetic.ts";
import { ENGINE, requireSupportedPineVersion } from "./version.ts";

const DRY_RUN_TIMEFRAME = "60";
const DRY_RUN_FROM = Date.UTC(2024, 0, 1);
const DRY_RUN_BARS = 500;
const HOUR = 3_600_000;
const MAX_PREPARED_SCRIPTS = 128;

const preparedScripts = new Map<string, Indicator>();

function stableInputsKey(inputs: CompileRequest["inputs"]): string {
  if (!inputs) return "";
  const entries = Object.entries(inputs).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

/** strategy() declaration props set by the host, e.g. commission_value. */
export type DeclarationProps = Record<string, string | number>;

function preparedScriptKey(
  source: string,
  inputs: CompileRequest["inputs"],
  props: DeclarationProps | undefined
): string {
  return createHash("sha256")
    .update(source)
    .update("\0")
    .update(stableInputsKey(inputs))
    .update("\0")
    .update(props ? stableInputsKey(props) : "")
    .digest("hex");
}

type RawInput = {
  id: string;
  name: string;
  type: string;
  defval: unknown;
  title?: string;
  group?: string;
  options?: unknown[];
  minval?: number;
  maxval?: number;
  step?: number;
};

export function prepareScript(
  source: string,
  inputs: CompileRequest["inputs"],
  props?: DeclarationProps
): Indicator {
  const key = preparedScriptKey(source, inputs, props);
  const cached = preparedScripts.get(key);
  if (cached) {
    preparedScripts.delete(key);
    preparedScripts.set(key, cached);
    return cached;
  }
  const indicator = new Indicator(source, inputs ?? {});
  try {
    indicator.prepare();
  } catch (error) {
    throw classifyScriptError(error, "transpile_failed");
  }
  // PineTS's public .prop layer: applied on top of the script's own strategy()
  // arguments at run time. The Pine source is not modified.
  for (const [name, value] of Object.entries(props ?? {})) indicator.prop[name] = value;
  if (preparedScripts.size >= MAX_PREPARED_SCRIPTS) {
    const oldest = preparedScripts.keys().next().value;
    if (oldest) preparedScripts.delete(oldest);
  }
  preparedScripts.set(key, indicator);
  return indicator;
}

export async function compileScript(request: CompileRequest): Promise<CompileResult> {
  const pineVersion = requireSupportedPineVersion(request.source);
  const indicator = prepareScript(request.source, request.inputs);
  const declaration = indicator.getDeclarationType();
  if (!declaration) {
    throw new EngineError(
      "transpile_failed",
      "script has no indicator() or strategy() declaration"
    );
  }

  const until = DRY_RUN_FROM + DRY_RUN_BARS * HOUR;
  const provider = new SyntheticProvider({
    chartTimeframe: DRY_RUN_TIMEFRAME,
    chartFrom: DRY_RUN_FROM,
    higherTimeframeFrom: DRY_RUN_FROM - 400 * 24 * HOUR,
    until,
  });
  let ctx: { strategy?: { closedtrades?: unknown[]; config?: { title?: unknown } } };
  try {
    const run = await new PineTS(
      provider,
      "SYNTHETIC:BTC",
      DRY_RUN_TIMEFRAME,
      undefined,
      DRY_RUN_FROM,
      until
    ).run(indicator);
    ctx = run as unknown as typeof ctx;
  } catch (error) {
    throw classifyScriptError(error, "runtime_failed");
  }

  const title = ctx.strategy?.config?.title;
  return {
    ok: true,
    pineVersion,
    declaration,
    tradable: declaration === "strategy",
    title: typeof title === "string" ? title : null,
    inputs: (indicator.getInputsMeta() as RawInput[]).map(toInputMeta),
    dryRun: { bars: DRY_RUN_BARS, closedTrades: ctx.strategy?.closedtrades?.length ?? null },
    engine: ENGINE,
  };
}

function toInputMeta(input: RawInput): PineInputMeta {
  return {
    id: input.id,
    name: input.name,
    title: input.title ?? null,
    type: input.type,
    defval: input.defval,
    group: input.group ?? null,
    options: input.options ?? null,
    minval: input.minval ?? null,
    maxval: input.maxval ?? null,
    step: input.step ?? null,
  };
}
