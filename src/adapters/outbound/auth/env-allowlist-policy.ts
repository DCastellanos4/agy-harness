import fsSync from "node:fs";
import path from "node:path";
import type { Principal } from "../../../core/domain/auth.js";
import type { ChannelId, IncomingMessage } from "../../../core/domain/message.js";
import {
  EXECUTION_MODES,
  parseExecutionMode,
  type ExecutionMode,
} from "../../../core/domain/session.js";
import type { AuthPolicyPort } from "../../../core/ports/auth-port.js";
import { normalizeWhatsAppId } from "../../inbound/whatsapp/whatsapp-utils.js";

export interface UserEntryConfig {
  readonly id: string;
  readonly workspaceDir: string;
  readonly allowedWorkspaces?: readonly string[];
  readonly allowedModes?: readonly ExecutionMode[];
  readonly defaultMode?: ExecutionMode;
  readonly agyHome?: string;
  readonly channels: {
    readonly telegram?: readonly string[];
    readonly discord?: readonly string[];
    readonly whatsapp?: readonly string[];
    readonly gmail?: readonly string[];
  };
}

export interface MultiUserAuthConfig {
  readonly usersFilePath?: string;
  readonly fallbackOwnerWorkspaceDir: string;
  readonly fallbackOwnerDefaultMode: ExecutionMode;
  readonly telegramAllowedIds?: readonly string[];
  readonly discordAllowedIds?: readonly string[];
  readonly whatsappAllowedIds?: readonly string[];
  readonly gmailAllowedAddresses?: readonly string[];
}

interface CompiledPrincipalRule {
  readonly principal: Principal;
  readonly channelIdentities: Map<ChannelId, Set<string>>;
}

/**
 * Fail-closed multi-user authorization policy.
 * Maps each authorized channel identity to an isolated Principal (own workspace, allowed modes,
 * optional Antigravity home profile, and isolated session namespace).
 */
export class EnvAllowlistPolicy implements AuthPolicyPort {
  private rules: CompiledPrincipalRule[] = [];
  private readonly fallbackOwnerPrincipal?: Principal;
  private readonly usersFilePath?: string;
  private lastLoadedMtimeMs = -1;

  constructor(config: MultiUserAuthConfig) {
    this.usersFilePath = config.usersFilePath;

    if (this.usersFilePath && fsSync.existsSync(this.usersFilePath)) {
      this.loadFromUsersFile(this.usersFilePath, true);
      return;
    }

    // Default single-owner mode backed by .env ALLOWLIST_* variables.
    const ownerChannels: UserEntryConfig["channels"] = {
      telegram: config.telegramAllowedIds,
      discord: config.discordAllowedIds,
      whatsapp: config.whatsappAllowedIds,
      gmail: config.gmailAllowedAddresses,
    };

    const hasRemoteEntry = Object.values(ownerChannels).some(
      (list) => Array.isArray(list) && list.some((v) => v.trim().length > 0),
    );

    if (hasRemoteEntry) {
      this.rules.push(
        compileUserRule({
          id: "owner",
          workspaceDir: config.fallbackOwnerWorkspaceDir,
          allowedModes: EXECUTION_MODES,
          defaultMode: config.fallbackOwnerDefaultMode,
          channels: ownerChannels,
        }),
      );
    }

    this.fallbackOwnerPrincipal = {
      id: "owner",
      workspaceDir: path.resolve(config.fallbackOwnerWorkspaceDir),
      allowedModes: EXECUTION_MODES,
      defaultMode: config.fallbackOwnerDefaultMode,
    };
  }

  authorize(message: IncomingMessage): Principal | null {
    this.reloadUsersIfChanged();
    if (message.target.channel === "cli") {
      return (
        this.rules[0]?.principal ??
        this.fallbackOwnerPrincipal ?? {
          id: "owner",
          workspaceDir: process.cwd(),
          allowedModes: EXECUTION_MODES,
        }
      );
    }

    const rawSender = message.senderId.trim();
    const candidate =
      message.target.channel === "gmail"
        ? rawSender.toLowerCase()
        : message.target.channel === "whatsapp"
          ? normalizeWhatsAppId(rawSender)
          : rawSender;

    if (!candidate) {
      return null;
    }

    for (const rule of this.rules) {
      const allowed = rule.channelIdentities.get(message.target.channel);
      if (allowed?.has(candidate)) {
        return rule.principal;
      }
    }

    return null;
  }

  getPrincipalById(principalId: string): Principal | null {
    this.reloadUsersIfChanged();
    const match = this.rules.find((r) => r.principal.id === principalId);
    if (match) {
      return match.principal;
    }
    if (
      this.rules.length === 0 &&
      this.fallbackOwnerPrincipal &&
      this.fallbackOwnerPrincipal.id === principalId
    ) {
      return this.fallbackOwnerPrincipal;
    }
    return null;
  }

  private reloadUsersIfChanged(): void {
    if (!this.usersFilePath) return;
    try {
      const stat = fsSync.statSync(this.usersFilePath);
      if (stat.mtimeMs !== this.lastLoadedMtimeMs) {
        this.loadFromUsersFile(this.usersFilePath, false);
      }
    } catch {
      // Keep last valid rules if users.json is transiently locked/unavailable.
    }
  }

  private loadFromUsersFile(filePath: string, throwOnError: boolean): void {
    try {
      const stat = fsSync.statSync(filePath);
      const fileUsers = loadUsersFileStrict(filePath);
      this.rules = fileUsers.map(compileUserRule);
      this.lastLoadedMtimeMs = stat.mtimeMs;
    } catch (err) {
      if (throwOnError) {
        throw err;
      }
    }
  }
}

function compileUserRule(user: UserEntryConfig): CompiledPrincipalRule {
  const parsedModes = (user.allowedModes ?? [])
    .map((m) => parseExecutionMode(m))
    .filter((m): m is ExecutionMode => m !== null);
  const allowedModes: readonly ExecutionMode[] =
    parsedModes.length > 0 ? parsedModes : ["accept-edits", "plan"];

  let defaultMode: ExecutionMode | undefined;
  if (user.defaultMode !== undefined) {
    const parsedDefault = parseExecutionMode(user.defaultMode);
    if (!parsedDefault || !allowedModes.includes(parsedDefault)) {
      throw new Error(
        `Invalid defaultMode "${user.defaultMode}" for user "${user.id}": must be one of [${allowedModes.join(", ")}].`,
      );
    }
    defaultMode = parsedDefault;
  }

  const resolvedWorkspace = path.resolve(user.workspaceDir);
  const allowedWorkspaces =
    user.allowedWorkspaces && user.allowedWorkspaces.length > 0
      ? user.allowedWorkspaces.map((w) => path.resolve(w))
      : [resolvedWorkspace];

  const principal: Principal = {
    id: user.id.trim(),
    workspaceDir: resolvedWorkspace,
    allowedWorkspaces,
    allowedModes,
    ...(defaultMode ? { defaultMode } : {}),
    ...(user.agyHome?.trim() ? { agyHome: path.resolve(user.agyHome.trim()) } : {}),
  };

  const channelIdentities = new Map<ChannelId, Set<string>>();
  channelIdentities.set("telegram", normalizeSet(user.channels.telegram, "exact"));
  channelIdentities.set("discord", normalizeSet(user.channels.discord, "exact"));
  channelIdentities.set("whatsapp", normalizeSet(user.channels.whatsapp, "whatsapp"));
  channelIdentities.set("gmail", normalizeSet(user.channels.gmail, "lower"));

  return { principal, channelIdentities };
}

function loadUsersFileStrict(usersFilePath: string): UserEntryConfig[] {
  const raw = fsSync.readFileSync(usersFilePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid users config in "${usersFilePath}": expected a JSON array.`);
  }

  for (let i = 0; i < parsed.length; i += 1) {
    if (!isValidUserEntry(parsed[i])) {
      throw new Error(
        `Invalid user entry at index ${i} in "${usersFilePath}": requires non-empty id, workspaceDir, and channels object.`,
      );
    }
  }
  return parsed;
}

function isValidUserEntry(value: unknown): value is UserEntryConfig {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    v.id.trim().length > 0 &&
    typeof v.workspaceDir === "string" &&
    v.workspaceDir.trim().length > 0 &&
    typeof v.channels === "object" &&
    v.channels !== null &&
    !Array.isArray(v.channels)
  );
}

function normalizeSet(
  values: readonly string[] | undefined,
  mode: "exact" | "lower" | "whatsapp",
): Set<string> {
  const result = new Set<string>();
  for (const raw of values ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (mode === "lower") {
      result.add(trimmed.toLowerCase());
    } else if (mode === "whatsapp") {
      const normalized = normalizeWhatsAppId(trimmed);
      if (normalized) result.add(normalized);
    } else {
      result.add(trimmed);
    }
  }
  return result;
}
