import { describe, it, expect, afterEach } from "vitest";
import {
  toModelOptions,
  getModelsForBackend,
  getModesForBackend,
  getAgentModesForBackend,
  getDefaultModel,
  getDefaultMode,
  getDefaultAgentMode,
  getEffortsForBackend,
  getEffortsForModel,
  getDefaultEffort,
  CLAUDE_MODELS,
  CODEX_MODELS,
  CLAUDE_MODES,
  CODEX_MODES,
  CLAUDE_AGENT_MODES,
  CODEX_AGENT_MODES,
  CLAUDE_EFFORTS,
  applyDefaultModelSettings,
  setPreferredDefaultModel,
  pickDefaultFromOptions,
} from "./backends.js";

describe("toModelOptions", () => {
  it("converts server model info to frontend ModelOption with icons", () => {
    const models = [
      { value: "gpt-5.2-codex", label: "gpt-5.2-codex", description: "Frontier" },
      { value: "gpt-5.1-codex-mini", label: "gpt-5.1-codex-mini", description: "Fast" },
    ];

    const options = toModelOptions(models);

    expect(options).toHaveLength(2);
    expect(options[0].value).toBe("gpt-5.2-codex");
    expect(options[0].label).toBe("gpt-5.2-codex");
    expect(options[0].icon).toBeTruthy();
    expect(options[1].value).toBe("gpt-5.1-codex-mini");
  });

  it("assigns codex icon to codex-containing slugs", () => {
    const options = toModelOptions([
      { value: "gpt-5.2-codex", label: "GPT-5.2 Codex", description: "" },
    ]);
    expect(options[0].icon).toBe("\u2733"); // ✳
  });

  it("assigns max icon to max-containing slugs", () => {
    const options = toModelOptions([
      { value: "gpt-5.1-codex-max", label: "GPT-5.1 Max", description: "" },
    ]);
    // "codex" appears before "max" in the slug, so codex icon wins
    expect(options[0].icon).toBe("\u2733");
  });

  it("assigns mini icon to mini-only slugs", () => {
    const options = toModelOptions([
      { value: "gpt-5.1-mini", label: "GPT-5.1 Mini", description: "" },
    ]);
    expect(options[0].icon).toBe("\u26A1"); // ⚡
  });

  // "xhigh" variants (extra-high reasoning) get the ★ icon when the slug
  // does not also contain "codex" (which wins by earlier placement in the
  // lookup table — see the gpt-5.1-codex-max test above for that rule).
  it("assigns xhigh icon to non-codex xhigh slugs", () => {
    const options = toModelOptions([
      { value: "gpt-xhigh-reasoning", label: "GPT xHigh", description: "" },
    ]);
    expect(options[0].icon).toBe("\u2605"); // ★
  });

  it("uses fallback icon for generic model slugs", () => {
    const options = toModelOptions([
      { value: "gpt-5.2", label: "GPT-5.2", description: "" },
    ]);
    // Should use one of the fallback icons
    expect(options[0].icon).toBeTruthy();
    expect(options[0].icon.length).toBeGreaterThan(0);
  });

  it("uses value as label when label is empty", () => {
    const options = toModelOptions([
      { value: "some-model", label: "", description: "" },
    ]);
    expect(options[0].label).toBe("some-model");
  });

  it("handles empty array", () => {
    expect(toModelOptions([])).toEqual([]);
  });
});

describe("getModelsForBackend", () => {
  it("returns claude models for claude backend", () => {
    expect(getModelsForBackend("claude")).toBe(CLAUDE_MODELS);
  });

  it("returns codex models for codex backend", () => {
    expect(getModelsForBackend("codex")).toBe(CODEX_MODELS);
  });
});

describe("getModesForBackend", () => {
  it("returns claude modes for claude backend", () => {
    expect(getModesForBackend("claude")).toBe(CLAUDE_MODES);
  });

  it("returns codex modes for codex backend", () => {
    expect(getModesForBackend("codex")).toBe(CODEX_MODES);
  });
});

describe("getDefaultModel", () => {
  it("returns first claude model for claude backend", () => {
    expect(getDefaultModel("claude")).toBe(CLAUDE_MODELS[0].value);
  });

  it("returns first codex model for codex backend", () => {
    expect(getDefaultModel("codex")).toBe(CODEX_MODELS[0].value);
  });
});

describe("getDefaultMode", () => {
  it("returns first claude mode for claude backend", () => {
    expect(getDefaultMode("claude")).toBe(CLAUDE_MODES[0].value);
  });

  it("returns first codex mode for codex backend", () => {
    expect(getDefaultMode("codex")).toBe(CODEX_MODES[0].value);
  });
});

describe("getAgentModesForBackend", () => {
  it("returns claude agent modes for claude backend", () => {
    expect(getAgentModesForBackend("claude")).toBe(CLAUDE_AGENT_MODES);
  });

  it("returns codex agent modes for codex backend", () => {
    expect(getAgentModesForBackend("codex")).toBe(CODEX_AGENT_MODES);
  });
});

describe("getDefaultAgentMode", () => {
  it("returns first claude agent mode for claude backend", () => {
    expect(getDefaultAgentMode("claude")).toBe(CLAUDE_AGENT_MODES[0].value);
  });

  it("returns first codex agent mode for codex backend", () => {
    expect(getDefaultAgentMode("codex")).toBe(CODEX_AGENT_MODES[0].value);
  });
});

describe("getEffortsForBackend", () => {
  // Claude exposes the CLI's --effort levels as a dropdown; Codex bakes
  // reasoning effort into the model name, so it gets no effort options.
  it("returns the Claude effort levels for claude backend", () => {
    expect(getEffortsForBackend("claude")).toBe(CLAUDE_EFFORTS);
  });

  it("returns no effort options for codex backend", () => {
    expect(getEffortsForBackend("codex")).toEqual([]);
  });
});

describe("getDefaultEffort", () => {
  // Empty string is the sentinel for "no --effort flag" so the model uses its
  // own built-in default effort — matches the user's requirement to keep the
  // Opus 4.8 default untouched unless explicitly changed.
  it("defaults to empty (model default) for both backends", () => {
    expect(getDefaultEffort("claude")).toBe("");
    expect(getDefaultEffort("codex")).toBe("");
  });
});

describe("CLAUDE_EFFORTS", () => {
  // The CLI accepts exactly: low, medium, high, xhigh, max. The first entry is
  // the empty "Default" sentinel which must never be sent as a flag value.
  it("first entry is the empty default sentinel", () => {
    expect(CLAUDE_EFFORTS[0].value).toBe("");
    expect(CLAUDE_EFFORTS[0].label).toBe("Default");
  });

  it("exposes exactly the CLI-supported effort levels", () => {
    const levels = CLAUDE_EFFORTS.map((e) => e.value).filter(Boolean);
    expect(levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });
});

describe("static model/mode lists", () => {
  // Was `^gpt-5` until Codex 0.153.x shipped GPT-6-Astra; the assertion is now
  // major-version agnostic so a new generation doesn't fail the suite.
  it("has codex models with gpt- slugs", () => {
    for (const m of CODEX_MODELS) {
      expect(m.value).toMatch(/^gpt-/);
    }
  });

  it("has claude models with claude- prefix", () => {
    for (const m of CLAUDE_MODELS) {
      expect(m.value).toMatch(/^claude-/);
    }
  });

  it("has at least 2 modes for each backend", () => {
    expect(CLAUDE_MODES.length).toBeGreaterThanOrEqual(2);
    expect(CODEX_MODES.length).toBeGreaterThanOrEqual(2);
  });

  // Agent modes must never include "plan" — agents are autonomous and
  // cannot wait for human plan approval.
  it("agent modes do not include 'plan' for any backend", () => {
    for (const m of CLAUDE_AGENT_MODES) {
      expect(m.value).not.toBe("plan");
    }
    for (const m of CODEX_AGENT_MODES) {
      expect(m.value).not.toBe("plan");
    }
  });

  it("agent modes default to bypassPermissions", () => {
    expect(CLAUDE_AGENT_MODES[0].value).toBe("bypassPermissions");
    expect(CODEX_AGENT_MODES[0].value).toBe("bypassPermissions");
  });

  // Opus 5.6 — the current Opus flagship — must be first so getDefaultModel()
  // picks it. Claude Code CLI 2.1.354 lists claude-opus-5-6 first in its
  // initialize model list (Opus 5.5 before it, since CLI 2.1.280), so the
  // static fallback tracks the CLI. Fable 5
  // (Mythos-class) is exposed alongside it but is not the default since its
  // safeguards route ~5% of sessions back to Opus; users opt in deliberately.
  it("lists claude-opus-5-6 as the first Claude model (default)", () => {
    expect(CLAUDE_MODELS[0].value).toBe("claude-opus-5-6");
  });

  // Opus 5 and 5.5 remain selectable — 5.6 and 5.5 are new entries, not renames. A prefix bug
  // that collapsed "claude-opus-5-5" into "claude-opus-5" would silently route
  // 5.5 sessions to the older model, so assert both slugs and labels are distinct.
  it("keeps Opus 5, 5.5 and 5.6 as separate options with distinct labels", () => {
    const opus5 = CLAUDE_MODELS.filter((m) => m.value.startsWith("claude-opus-5"));
    expect(opus5.map((m) => m.value)).toEqual(["claude-opus-5-6", "claude-opus-5-5", "claude-opus-5"]);
    expect(opus5.map((m) => m.label)).toEqual(["Opus 5.6", "Opus 5.5", "Opus 5"]);
  });

  // Opus 4.8 remains selectable as an older-generation flagship.
  it("still includes claude-opus-4-8 in Claude models", () => {
    const slugs = CLAUDE_MODELS.map((m) => m.value);
    expect(slugs).toContain("claude-opus-4-8");
  });

  it("includes claude-fable-5 (Mythos-class) in Claude models", () => {
    const slugs = CLAUDE_MODELS.map((m) => m.value);
    expect(slugs).toContain("claude-fable-5");
  });

  // Fable 5.1 is the newest Mythos-class model (Claude Code CLI 2.1.258 ships
  // it alongside Bedrock/Vertex region mappings). It is opt-in for the same
  // reason Fable 5 is — it must never displace the current Opus flagship as
  // CLAUDE_MODELS[0], which is what getDefaultModel() returns.
  it("includes claude-fable-5-1 in Claude models without making it the default", () => {
    const slugs = CLAUDE_MODELS.map((m) => m.value);
    expect(slugs).toContain("claude-fable-5-1");
    expect(getDefaultModel("claude")).toBe("claude-opus-5-6");
    expect(getDefaultModel("claude")).not.toBe("claude-fable-5-1");
  });

  // The two Fable entries are distinct slugs — a prefix-matching bug that
  // collapsed "claude-fable-5-1" into "claude-fable-5" would silently route
  // 5.1 sessions to the older model.
  // Fable 5.2 (CLI 2.1.354) is likewise a new entry above 5.1.
  it("keeps Fable 5, 5.1 and 5.2 as separate options with distinct labels", () => {
    const fable = CLAUDE_MODELS.filter((m) => m.value.startsWith("claude-fable-5"));
    expect(fable.map((m) => m.value)).toEqual(["claude-fable-5-2", "claude-fable-5-1", "claude-fable-5"]);
    expect(fable.map((m) => m.label)).toEqual(["Fable 5.2", "Fable 5.1", "Fable 5"]);
  });

  // Sonnet 5 — the Claude 5-family Sonnet — is selectable alongside the Opus
  // and Haiku options.
  it("includes claude-sonnet-5 in Claude models", () => {
    const slugs = CLAUDE_MODELS.map((m) => m.value);
    expect(slugs).toContain("claude-sonnet-5");
  });

  // Sonnet 5.5 is the current Sonnet (1M context, $2/$10 per MTok) and replaces
  // Sonnet 5 as the speed/intelligence pick, but it must not displace the Opus
  // flagship at CLAUDE_MODELS[0] — getDefaultModel() returns that entry.
  it("includes claude-sonnet-5-5 in Claude models without making it the default", () => {
    const slugs = CLAUDE_MODELS.map((m) => m.value);
    expect(slugs).toContain("claude-sonnet-5-5");
    expect(getDefaultModel("claude")).toBe("claude-opus-5-6");
  });

  // Same prefix-collapse guard as the Opus and Fable pairs: a bug that folded
  // "claude-sonnet-5-5" into "claude-sonnet-5" would silently route 5.5
  // sessions to the older model. 5.5 is a new entry, not a rename, and is
  // listed first so the picker offers the current Sonnet at the top.
  // Sonnet 5.6 (CLI 2.1.354) is a new entry above 5.5.
  it("keeps Sonnet 5, 5.5 and 5.6 as separate options with distinct labels", () => {
    const sonnet = CLAUDE_MODELS.filter((m) => m.value.startsWith("claude-sonnet-5"));
    expect(sonnet.map((m) => m.value)).toEqual(["claude-sonnet-5-6", "claude-sonnet-5-5", "claude-sonnet-5"]);
    expect(sonnet.map((m) => m.label)).toEqual(["Sonnet 5.6", "Sonnet 5.5", "Sonnet 5"]);
  });

  // Haiku 5.5 is the new cheap/fast pick (1M context). It sits above Haiku 4.5
  // but must not displace the Opus default at CLAUDE_MODELS[0].
  it("includes claude-haiku-5-5 in Claude models without making it the default", () => {
    expect(CLAUDE_MODELS.map((m) => m.value)).toContain("claude-haiku-5-5");
    expect(getDefaultModel("claude")).toBe("claude-opus-5-6");
  });

  // Prefix-collapse guard, same as the Opus/Fable/Sonnet pairs.
  it("keeps Haiku 5.5 and Haiku 4.5 as separate options with distinct labels", () => {
    const haiku = CLAUDE_MODELS.filter((m) => m.value.startsWith("claude-haiku-"));
    expect(haiku.map((m) => m.value)).toEqual(["claude-haiku-5-5", "claude-haiku-4-5-20251001"]);
    expect(haiku.map((m) => m.label)).toEqual(["Haiku 5.5", "Haiku 4.5"]);
  });

  // The static list is only a fallback — the live list comes from the Codex
  // app-server `model/list` RPC. We assert the current frontier model
  // (gpt-6-astra, which Codex 0.153.x reports as isDefault) and that the
  // default is the first entry, since getDefaultModel() reads CODEX_MODELS[0].
  it("lists gpt-6-astra as the first Codex model (default fallback)", () => {
    const slugs = CODEX_MODELS.map((m) => m.value);
    expect(slugs).toContain("gpt-6-astra");
    expect(CODEX_MODELS[0].value).toBe("gpt-6-astra");
  });

  it("claude agent modes include acceptEdits for middle ground", () => {
    expect(CLAUDE_AGENT_MODES.some((m) => m.value === "acceptEdits")).toBe(true);
  });
});

// ─── Live Claude model list support ──────────────────────────────────────────
// The Claude model list is fetched from the installed CLI; these helpers turn
// that payload into picker options and per-model effort choices.
describe("live Claude model helpers", () => {
  // Claude options mirror the static styling: ★ for Fable, no icon otherwise
  // (the generic codex-oriented icon heuristics must not apply).
  it("toModelOptions gives Claude models the static-list icons", () => {
    const opts = toModelOptions([
      { value: "claude-fable-5-1", label: "Fable 5.1", description: "" },
      { value: "claude-haiku-5-5", label: "Haiku 5.5", description: "" },
    ]);
    expect(opts.map((o) => o.icon)).toEqual(["\u2605", ""]);
  });

  // efforts are passed through when present and omitted when absent, so
  // "unknown" (undefined) stays distinguishable from "none" ([]).
  it("toModelOptions passes per-model efforts through", () => {
    const [withEfforts, none, unknown] = toModelOptions([
      { value: "claude-opus-4-6", label: "Opus 4.6", description: "", efforts: ["low", "max"] },
      { value: "claude-haiku-4-5-20251001", label: "Haiku 4.5", description: "", efforts: [] },
      { value: "gpt-5.5", label: "GPT-5.5", description: "" },
    ]);
    expect(withEfforts.efforts).toEqual(["low", "max"]);
    expect(none.efforts).toEqual([]);
    expect(unknown).not.toHaveProperty("efforts");
  });

  it("getEffortsForModel filters to supported levels but always keeps Default", () => {
    const opts = getEffortsForModel("claude", { value: "m", label: "m", icon: "", efforts: ["low", "max"] });
    expect(opts.map((e) => e.value)).toEqual(["", "low", "max"]);
  });

  it("getEffortsForModel offers only Default for a model without effort support", () => {
    const opts = getEffortsForModel("claude", { value: "m", label: "m", icon: "", efforts: [] });
    expect(opts.map((e) => e.value)).toEqual([""]);
  });

  it("getEffortsForModel returns all levels when support is unknown, none for codex", () => {
    expect(getEffortsForModel("claude", CLAUDE_MODELS[0])).toBe(CLAUDE_EFFORTS);
    expect(getEffortsForModel("claude", undefined)).toBe(CLAUDE_EFFORTS);
    expect(getEffortsForModel("codex", { value: "x", label: "x", icon: "", efforts: ["low"] })).toEqual([]);
  });
});

// ─── User-chosen default model (Settings → "Default model") ──────────────────
// The setting feeds getDefaultModel() for HomePage, crons and agents; empty
// means automatic (CLI recommendation / static list's first).
describe("preferred default model", () => {
  afterEach(() => {
    applyDefaultModelSettings({});
  });

  it("getDefaultModel returns the preferred model once set, per backend", () => {
    applyDefaultModelSettings({ defaultClaudeModel: "claude-sonnet-5-6", defaultCodexModel: "gpt-5.5" });
    expect(getDefaultModel("claude")).toBe("claude-sonnet-5-6");
    expect(getDefaultModel("codex")).toBe("gpt-5.5");
  });

  it("an empty value means automatic again", () => {
    setPreferredDefaultModel("claude", "claude-sonnet-5-6");
    setPreferredDefaultModel("claude", "");
    expect(getDefaultModel("claude")).toBe(CLAUDE_MODELS[0].value);
  });

  it("pickDefaultFromOptions prefers the user's model only if the live list offers it", () => {
    const live = [
      { value: "claude-opus-5-6", label: "Opus 5.6", icon: "" },
      { value: "claude-sonnet-5-6", label: "Sonnet 5.6", icon: "" },
    ];
    expect(pickDefaultFromOptions("claude", live)).toBe("claude-opus-5-6");
    setPreferredDefaultModel("claude", "claude-sonnet-5-6");
    expect(pickDefaultFromOptions("claude", live)).toBe("claude-sonnet-5-6");
    // A model the installed CLI no longer offers falls back to its recommendation.
    setPreferredDefaultModel("claude", "claude-retired-1");
    expect(pickDefaultFromOptions("claude", live)).toBe("claude-opus-5-6");
  });
});
