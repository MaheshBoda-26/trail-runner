type Rate = { input: number; cachedInput: number; output: number };

export function loadRates(raw?: string) {
  const rates = new Map<string, Rate>();
  if (!raw) return rates;
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw Error("RUNNER_MODEL_PRICES must be an object keyed by model ID");
  for (const [model, rawRate] of Object.entries(parsed)) {
    const { input, cachedInput = input, output } = rawRate ?? {};
    if (![input, cachedInput, output].every((value) => Number.isFinite(value) && value >= 0))
      throw Error("Invalid input, cachedInput, or output rate for " + model);
    rates.set(model, { input, cachedInput, output });
  }
  return rates;
}

export function estimateCost(rate?: Rate, usage?: Record<string, number>) {
  if (!rate || !usage) return;
  const { input_tokens: input, cached_input_tokens: cached = 0, output_tokens: output } = usage;
  if (![input, cached, output].every((value) => Number.isFinite(value) && value >= 0) || cached > input)
    return;
  return ((input - cached) * rate.input + cached * rate.cachedInput + output * rate.output) / 1_000_000;
}
