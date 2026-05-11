import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { truncateToWidth } from "@mariozechner/pi-tui";

// ── Wave ─────────────────────────────────────────────────────────────────────
// 2D braille wave with curl. Multi-row rendering for proper swirl shape.
// Each wave shrinks as it travels left→right, colors shift blue→teal→white.
// ─────────────────────────────────────────────────────────────────────────────

// 2D height map: [row][col] = height 0-8 per braille cell
// 6 rows × 10 cols. Crest overhangs front (left), curl wraps back.
const WAVE_PROFILE: number[][] = [
  [0, 0, 0, 1, 3, 4, 3, 2, 1, 0],  // foam/crest row
  [0, 1, 2, 4, 6, 7, 6, 4, 2, 1],  // upper curl
  [0, 2, 4, 6, 8, 8, 7, 5, 3, 1],  // mid wave
  [0, 3, 5, 7, 8, 8, 8, 6, 4, 2],  // peak body
  [0, 4, 6, 8, 8, 8, 7, 6, 4, 2],  // lower body
  [0, 4, 6, 8, 8, 7, 6, 5, 3, 1],  // base
];
const WAVE_ROWS    = WAVE_PROFILE.length;   // 6
const WAVE_COLS    = WAVE_PROFILE[0].length; // 10
const WAVE_SPACING = 14;   // wave(10) + gap(4) → ~8 crests on 120-wide terminal
const WAVE_MS      = 80;

function brailleChar(topDots: number, botDots: number): string {
  return String.fromCodePoint(0x2800 + topDots + botDots * 16);
}

function heightsToBraille(rowHeights: number[]): string {
  let top = 0, bot = 0;
  for (let i = 0; i < 4; i++) {
    if (rowHeights[i] > i)     top |= (1 << i);
    if (rowHeights[i] > i + 4) bot |= (1 << i);
  }
  return brailleChar(top, bot);
}

function waveColor(peakHeight: number): string {
  if (peakHeight <= 0) return "dim";
  if (peakHeight <= 1) return "text";
  if (peakHeight <= 3) return "thinkingLow";
  if (peakHeight <= 5) return "borderAccent";
  return "mdLink";
}

function makeWaveComponent(offset: number) {
  return (_tui: any, theme: any) => ({
    render(width: number): string[] {
      const lines: string[] = Array.from({ length: WAVE_ROWS }, () => "");

      for (let x = 0; x < width; x++) {
        const rel     = ((x - offset) % WAVE_SPACING + WAVE_SPACING) % WAVE_SPACING;
        const waveIdx = Math.floor((x + WAVE_SPACING - offset) / WAVE_SPACING);
        const scale   = Math.min(1, Math.max(0, 1 - waveIdx / 8));

        if (rel < WAVE_COLS) {
          const peakH = Math.round(8 * scale);
          const color = waveColor(peakH);

          for (let row = 0; row < WAVE_ROWS; row++) {
            const rawH = WAVE_PROFILE[row][rel];
            const h    = Math.max(0, Math.round(rawH * scale));
            lines[row] += theme.fg(color, heightsToBraille([h, h, h, h]));
          }
        } else {
          for (let row = 0; row < WAVE_ROWS; row++) {
            lines[row] += theme.fg("dim", brailleChar(0, 0));
          }
        }
      }
      return lines;
    },
    invalidate() {},
  });
}

// ── Thinking levels ──────────────────────────────────────────────────────────
const THINKING_LEVELS = ["off","minimal","low","medium","high","xhigh"] as const;
type ThinkingLevel = typeof THINKING_LEVELS[number];

const THINKING_COLORS: Record<string, string> = {
  off:     "thinkingOff",
  minimal: "thinkingMinimal",
  low:     "thinkingLow",
  medium:  "thinkingMedium",
  high:    "thinkingHigh",
  xhigh:   "thinkingXhigh",
};

// ── Helpers ──────────────────────────────────────────────────────────────────
function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000)     return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function shortModelName(raw: unknown): string {
  const id = typeof raw === "string" ? raw : (raw as any)?.id ?? String(raw ?? "");
  return id.split("/").pop() ?? id;
}

// ── Extension ─────────────────────────────────────────────────────────────────
export default function (pi: ExtensionAPI) {
  let model         = "";
  let thinkingLevel = "";
  let tokens        = 0;

  // Wave state — ui reference saved from session_start so setInterval can reach it
  let ui:         any                                    = null;
  let gitBranch:  string                                 = "";
  let waveTimer:  ReturnType<typeof setInterval> | null  = null;
  let waveOffset: number                                 = 0;

  function startWave() {
    if (waveTimer || !ui) return;
    // Hide git branch while wave runs
    ui.setWidget("git-branch", undefined);
    waveOffset = 0;
    // Render first frame immediately, then tick
    ui.setWidget("wave", makeWaveComponent(waveOffset), { placement: "belowEditor" });
    waveTimer = setInterval(() => {
      waveOffset = (waveOffset + 1) % WAVE_LEN;
      ui.setWidget("wave", makeWaveComponent(waveOffset), { placement: "belowEditor" });
    }, WAVE_MS);
  }

  function stopWave() {
    if (waveTimer) { clearInterval(waveTimer); waveTimer = null; }
    ui?.setWidget("wave", undefined);
    // Restore git branch
    if (ui && gitBranch) {
      ui.setWidget(
        "git-branch",
        (_tui: any, theme: any) => ({
          render(width: number): string[] {
            return [theme.fg("muted", truncateToWidth(` ⎇  ${gitBranch}`, width))];
          },
          invalidate() {},
        }),
        { placement: "belowEditor" }
      );
    }
  }

  // ── /thinking <level> command ─────────────────────────────────────────────
  pi.registerCommand("thinking", {
    description: "Set thinking level: off minimal low medium high xhigh",

    getArgumentCompletions(prefix: string) {
      return THINKING_LEVELS
        .filter(l => l.startsWith(prefix))
        .map(l => ({ value: l, label: l, description: `thinking: ${l}` }));
    },

    async handler(args: string, ctx: any) {
      const level = args.trim() as ThinkingLevel;
      if (!THINKING_LEVELS.includes(level)) {
        ctx.ui.notify(
          `Unknown level "${level}". Options: ${THINKING_LEVELS.join(", ")}`,
          "error"
        );
        return;
      }
      pi.setThinkingLevel(level);
      thinkingLevel = level;
    },
  });

  // ── @thinking:<level> inline interceptor ─────────────────────────────────
  // Type "@thinking:medium" anywhere in a message — switches level and strips tag.
  pi.on("input", async (event: any, _ctx: any) => {
    const match = (event.content ?? "").match(
      /@thinking:(off|minimal|low|medium|high|xhigh)/
    );
    if (!match) return;
    const level = match[1] as ThinkingLevel;
    pi.setThinkingLevel(level);
    thinkingLevel = level;
    const cleaned = event.content.replace(match[0], "").trim();
    return { content: cleaned };
  });

  // ── Session setup ─────────────────────────────────────────────────────────
  pi.on("session_start", async (event: any, ctx: any) => {
    ui = ctx.ui;
    thinkingLevel = pi.getThinkingLevel();

    // Git branch widget
    try {
      const result = await pi.exec("git", ["branch", "--show-current"], { cwd: ctx.cwd });
      gitBranch = (result?.stdout ?? "").trim();
      if (gitBranch) {
        ctx.ui.setWidget(
          "git-branch",
          (_tui: any, theme: any) => ({
            render(width: number): string[] {
              return [theme.fg("muted", truncateToWidth(` ⎇  ${gitBranch}`, width))];
            },
            invalidate() {},
          }),
          { placement: "belowEditor" }
        );
      }
    } catch {
      // Not a git repo — no widget
    }

    // Autocomplete: @thinking:<level> tag
    ctx.ui.addAutocompleteProvider((current: any) => ({
      async getSuggestions(lines: string[], line: number, col: number, options: any) {
        const before = (lines[line] ?? "").slice(0, col);
        const match  = before.match(/@thinking:(\w*)$/);
        if (!match) return current.getSuggestions(lines, line, col, options);
        const partial = match[1] ?? "";
        return {
          prefix: `@thinking:${partial}`,
          items: THINKING_LEVELS
            .filter(l => l.startsWith(partial))
            .map(l => ({
              value: `@thinking:${l}`,
              label: `@thinking:${l}`,
              description: `switch thinking to ${l} (stripped before send)`,
            })),
        };
      },
      applyCompletion(lines: string[], line: number, col: number, item: any, prefix: string) {
        return current.applyCompletion(lines, line, col, item, prefix);
      },
    }));

    // Footer: model │ ◈ thinking │ tokens
    ctx.ui.setFooter((_tui: any, theme: any) => ({
      render(width: number): string[] {
        const sep   = theme.fg("border", " │ ");
        const parts: string[] = [];

        if (model) {
          parts.push(theme.fg("accent", shortModelName(model)));
        }
        if (thinkingLevel) {
          parts.push(theme.fg(THINKING_COLORS[thinkingLevel] ?? "muted", `◈ ${thinkingLevel}`));
        }
        if (tokens > 0) {
          parts.push(theme.fg("muted", `${formatTokens(tokens)} tokens`));
        }

        if (parts.length === 0) return [];
        return [truncateToWidth(" " + parts.join(sep), width)];
      },
      invalidate() {},
    }));
  });

  // ── Wave lifecycle ────────────────────────────────────────────────────────
  pi.on("agent_start", async (_event: any, _ctx: any) => { startWave(); });
  pi.on("agent_end",   async (_event: any, _ctx: any) => { stopWave();  });

  // ── State sync ────────────────────────────────────────────────────────────
  pi.on("model_select", async (event: any, _ctx: any) => {
    model = shortModelName(event.model);
  });

  pi.on("before_agent_start", async (_event: any, _ctx: any) => {
    thinkingLevel = pi.getThinkingLevel();
  });

  pi.on("turn_end", async (_event: any, ctx: any) => {
    const usage = ctx.getContextUsage?.();
    if (usage) tokens = usage.tokens ?? 0;
  });
}
