import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, resolveProjectRoot } from "../../src/bootstrap/config.js";

describe("loadConfig CLI flags", () => {
  it("enables bypass mode with --yolo, --bypass, or --dangerously-skip-permissions", () => {
    expect(loadConfig({}, ["--yolo"]).defaultExecutionMode).toBe("bypass");
    expect(loadConfig({}, ["--bypass"]).defaultExecutionMode).toBe("bypass");
    expect(loadConfig({}, ["--dangerously-skip-permissions"]).defaultExecutionMode).toBe("bypass");
  });

  it("disables CLI REPL automatically when --daemon is passed", () => {
    const cfg = loadConfig({ ENABLE_CLI_REPL: "true" }, ["--daemon"]);
    expect(cfg.daemonMode).toBe(true);
    expect(cfg.enableCliRepl).toBe(false);
  });

  it("resolves project paths relative to repo root rather than process.cwd()", () => {
    const cfg = loadConfig({});
    expect(cfg.projectRoot).toBe(resolveProjectRoot());
    expect(cfg.sessionStorePath).toBe(path.join(cfg.projectRoot, "data", "sessions.json"));
    expect(cfg.defaultExecutionMode).toBe("bypass");
  });

  it("parses DISCORD_BOT_TOKEN and ALLOWLIST_DISCORD", () => {
    const cfg = loadConfig({
      DISCORD_BOT_TOKEN: "disc-tok",
      ALLOWLIST_DISCORD: "111, 222",
    });
    expect(cfg.discordBotToken).toBe("disc-tok");
    expect(cfg.discordAllowlist).toEqual(["111", "222"]);
  });

  it("parses ENABLE_WHATSAPP, WHATSAPP_AUTH_DIR, and ALLOWLIST_WHATSAPP", () => {
    const cfg = loadConfig({
      ENABLE_WHATSAPP: "true",
      WHATSAPP_AUTH_DIR: "./custom-wa",
      ALLOWLIST_WHATSAPP: "+34612345678, 34699887766",
    });
    expect(cfg.enableWhatsapp).toBe(true);
    expect(cfg.whatsappAuthDir).toBe(path.join(cfg.projectRoot, "custom-wa"));
    expect(cfg.whatsappAllowlist).toEqual(["+34612345678", "34699887766"]);
  });

  it("selects agent engine via AGENT_ENGINE or --agent=<name>", () => {
    expect(loadConfig({}).agentEngine).toBe("agy");
    expect(loadConfig({ AGENT_ENGINE: "opencode" }).agentEngine).toBe("opencode");
    expect(loadConfig({ AGENT_ENGINE: "agy" }, ["--agent=opencode"]).agentEngine).toBe("opencode");
    expect(() => loadConfig({ AGENT_ENGINE: "unknown" })).toThrow(/Invalid AGENT_ENGINE/);
  });
});
