import type { Platform } from "./core.js";
import { PLATFORM_LABELS } from "./core.js";
import type { Store } from "./store.js";

export type CommandName = "link" | "unlink" | "status" | "pair" | "unpair";

export const COMMAND_NAMES: readonly CommandName[] = ["link", "unlink", "status", "pair", "unpair"];

export interface CommandChannel {
  channelId: string;
  name: string;
}

export interface CommandContext {
  platform: Platform;
  guildId: string;
  guildName: string;
  channelId: string;
  userId: string;
  canManage: boolean;
  // Refresh the channel list of this server into the store.
  refreshChannels: () => Promise<void>;
  // Find a channel in this server by id or name. With no argument, use the current channel.
  resolveLocalChannel: (query?: string) => Promise<CommandChannel | null>;
}

export interface CommandInput {
  name: CommandName;
  code?: string;
  channel?: string;
  target?: string;
}

export const NEED_MANAGE_MESSAGE = "You need Manage Server permission to do that.";
export const NOT_LINKED_MESSAGE = "This server is not linked.";
export const LINK_TTL_MINUTES = 5;

function platformLabel(platform: Platform): string {
  return PLATFORM_LABELS[platform] ?? platform;
}

export function parsePrefixInput(text: string, prefix = "!"): CommandInput | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(prefix)) return null;
  const parts = trimmed.slice(prefix.length).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  const name = parts[0].toLowerCase();
  if (!(COMMAND_NAMES as readonly string[]).includes(name)) return null;
  const command = name as CommandName;

  switch (command) {
    case "link": {
      return { name: command, ...(parts[1] ? { code: parts[1] } : {}) };
    }
    case "pair": {
      const channel = parts[1];
      const target = parts.slice(2).join(" ");
      return {
        name: command,
        ...(channel ? { channel } : {}),
        ...(target ? { target } : {}),
      };
    }
    case "unpair": {
      return { name: command, ...(parts[1] ? { channel: parts.slice(1).join(" ") } : {}) };
    }
    default:
      return { name: command };
  }
}

export async function executeCommand(store: Store, ctx: CommandContext, input: CommandInput): Promise<string> {
  switch (input.name) {
    case "link":
      return handleLink(store, ctx, input);
    case "unlink":
      return handleUnlink(store, ctx);
    case "status":
      return handleStatus(store, ctx);
    case "pair":
      return handlePair(store, ctx, input);
    case "unpair":
      return handleUnpair(store, ctx, input);
    default:
      return "Unknown command.";
  }
}

async function handleLink(store: Store, ctx: CommandContext, input: CommandInput): Promise<string> {
  if (!ctx.canManage) return NEED_MANAGE_MESSAGE;
  await safeRefresh(ctx);

  const code = input.code?.trim();
  if (!code) {
    const created = store.createLinkCode({
      platform: ctx.platform,
      guildId: ctx.guildId,
      guildName: ctx.guildName,
      createdBy: ctx.userId,
    });
    return `Link code: ${created.code}\nIt expires in ${LINK_TTL_MINUTES} minutes. Use the link command with this code on the other server.`;
  }

  const result = store.redeemLinkCode({
    code,
    platform: ctx.platform,
    guildId: ctx.guildId,
    guildName: ctx.guildName,
  });
  switch (result.status) {
    case "ok":
      return `Linked with ${result.otherName || "the other server"} (${platformLabel(result.otherPlatform ?? ctx.platform)}). Channels with the same name are paired.`;
    case "expired":
      return "That code has expired. Make a new one.";
    case "already_linked":
      return "These servers are already linked.";
    case "self":
      return "You cannot link a server to itself.";
    default:
      return "That code is not valid.";
  }
}

async function handleUnlink(store: Store, ctx: CommandContext): Promise<string> {
  if (!ctx.canManage) return NEED_MANAGE_MESSAGE;
  const result = store.unlinkServer(ctx.platform, ctx.guildId);
  if (!result.unlinked) return NOT_LINKED_MESSAGE;
  if (result.remaining > 0) {
    return `This server is unlinked. ${result.remaining} other server${result.remaining === 1 ? "" : "s"} stay linked.`;
  }
  return "This server is unlinked.";
}

async function handleStatus(store: Store, ctx: CommandContext): Promise<string> {
  await safeRefresh(ctx);
  const status = store.getStatus(ctx.platform, ctx.guildId);
  if (!status.linked) return NOT_LINKED_MESSAGE;

  const serverName = (platform: Platform, guildId: string): string => {
    const found = status.servers.find((s) => s.platform === platform && s.guild_id === guildId);
    return found?.name || guildId;
  };

  const lines: string[] = ["Linked servers:"];
  for (const server of status.servers) {
    const isThis = server.platform === ctx.platform && server.guild_id === ctx.guildId;
    lines.push(
      `- ${platformLabel(server.platform)}: ${server.name || server.guild_id}${isThis ? " (this server)" : ""}`,
    );
  }

  const localPairs = status.pairs.filter((pair) =>
    pair.channels.some((c) => c.platform === ctx.platform && c.guild_id === ctx.guildId),
  );
  if (!localPairs.length) {
    lines.push("No channels are paired.");
    return lines.join("\n");
  }
  lines.push("Channel pairs:");
  for (const pair of localPairs) {
    const parts = pair.channels.map((channel) => {
      const isLocal = channel.platform === ctx.platform && channel.guild_id === ctx.guildId;
      const name = `#${channel.channel_name}`;
      if (isLocal) return name;
      return `${platformLabel(channel.platform)} ${name} (${serverName(channel.platform, channel.guild_id)})`;
    });
    lines.push(`- ${parts.join(" <-> ")}`);
  }
  return lines.join("\n");
}

async function handlePair(store: Store, ctx: CommandContext, input: CommandInput): Promise<string> {
  if (!ctx.canManage) return NEED_MANAGE_MESSAGE;
  await safeRefresh(ctx);

  const server = store.getServer(ctx.platform, ctx.guildId);
  if (!server?.group_id) return NOT_LINKED_MESSAGE;

  const local = await ctx.resolveLocalChannel(input.channel);
  if (!local) return "Channel not found in this server.";
  const localName = local.name.replace(/^#+/, "").trim();
  const targetName = (input.target?.trim() || localName).replace(/^#+/, "").trim();
  if (!targetName) return "Channel not found in this server.";

  const targets = store.findChannelsByName(server.group_id, targetName, {
    platform: ctx.platform,
    guildId: ctx.guildId,
  });
  if (!targets.length) {
    return `No channel named #${targetName} on a linked server.`;
  }

  const pairId = store.pairChannels(
    server.group_id,
    { platform: ctx.platform, guild_id: ctx.guildId, channel_id: local.channelId, name: localName },
    targets.map((t) => ({
      platform: t.platform,
      guild_id: t.guild_id,
      channel_id: t.channel_id,
      name: t.name,
    })),
  );
  if (!pairId) return "Nothing to pair.";

  const names = targets.map((t) => `#${t.name} (${platformLabel(t.platform)})`).join(", ");
  return `Paired #${localName} with ${names}.`;
}

async function handleUnpair(store: Store, ctx: CommandContext, input: CommandInput): Promise<string> {
  if (!ctx.canManage) return NEED_MANAGE_MESSAGE;
  await safeRefresh(ctx);

  const local = await ctx.resolveLocalChannel(input.channel);
  if (!local) return "Channel not found in this server.";
  const localName = local.name.replace(/^#+/, "").trim();
  const removed = store.unpairChannel(ctx.platform, ctx.guildId, local.channelId);
  if (!removed) return `#${localName} is not paired.`;
  return `Unpaired #${localName}.`;
}

async function safeRefresh(ctx: CommandContext): Promise<void> {
  try {
    await ctx.refreshChannels();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[n-sync] channel refresh failed: ${message}`);
  }
}
