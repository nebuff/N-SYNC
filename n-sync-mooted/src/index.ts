import {
  createRelayServer,
  decodeRelayTag,
  decodeRelayTagFromEmbeds,
  filenameFromUrl,
  isHttpUrl,
  isRelayLoopMessage,
  listen,
  messageKey,
  parseEnabledPlatforms,
  parseMessageKey,
  planRelayTargets,
  RecentCache,
  RelayDispatcher,
  RelayReceiver,
  relayTargets,
  stripRelayDecorations,
  stripRelayTag,
  WebhookFallbackError,
} from "./core.js";
import type { Platform, RelayAttachment, RelayDestination, RelayPayload, RelayReply } from "./core.js";
import { executeCommand } from "./commands.js";
import { buildMootedRelayEmbed } from "./embed.js";
import type { CommandChannel, CommandContext, CommandInput, CommandName } from "./commands.js";
import { COMMAND_NAMES } from "./commands.js";
import { MootedApiError, MootedClient } from "./client.js";
import { MootedWebhookClient } from "./webhook.js";
import type { MootedCommandDefinition, MootedEvent, MootedInteraction, MootedMessage } from "./client.js";
import { canManageMooted, canViewAndSendMooted } from "./permissions.js";
import { Store } from "./store.js";
import type { ChannelSyncInput } from "./store.js";

const platform: Platform = "mooted";
const MOOTED_MAX_LENGTH = 4000;
const MOOTED_WEBHOOK_LENGTH = 2000;

const enabledPlatforms = parseEnabledPlatforms();
const enabled = enabledPlatforms.has(platform);
const token = process.env.MOOTED_BOT_TOKEN?.trim() ?? "";
const port = Number(process.env.MOOTED_PORT ?? 3003);
const baseUrl = process.env.MOOTED_API_URL?.trim() || "https://mooted.app/api/v1";

const store = Store.open(process.env.DB_PATH?.trim() || "/data/n-sync.db");

const seenIncoming = new RecentCache<true>();
const originToLocal = new RecentCache<string>(5000);
const localToOrigin = new RecentCache<string>(5000);

const dispatcher = new RelayDispatcher({
  targets: relayTargets({ platform, enabled: enabledPlatforms }),
});

const client = new MootedClient({ token, baseUrl });
// Relayed messages go through a per-channel webhook named "N-SYNC" with the origin sender's
// username and avatar. Embeds are the fallback when the bot lacks Manage webhooks.
const webhookClient = new MootedWebhookClient({ token, baseUrl, store });
let botUserId = "";

function toReplyId(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : undefined;
}

// Mooted webhooks have no file upload field. Send attachments as links in the message content.
async function sendRelayedWebhook(
  payload: RelayPayload,
  targetGuildId: string,
  targetChannelId: string,
): Promise<string> {
  const extraLines: string[] = [];
  for (const attachment of payload.attachments) {
    if (!isHttpUrl(attachment.url)) continue;
    const name = (attachment.filename || filenameFromUrl(attachment.url, "attachment")).replace(/[\[\]()]/g, "");
    extraLines.push(`[${name || "attachment"}](${attachment.url.trim()})`);
  }
  return webhookClient.deliver(payload, targetGuildId, targetChannelId, [], {
    maxLength: MOOTED_WEBHOOK_LENGTH,
    ...(extraLines.length ? { extraLines } : {}),
  });
}

// Fallback when the bot lacks Manage webhooks or webhook creation fails: relay as an embed.
async function sendRelayedEmbed(
  payload: RelayPayload,
  targetChannelId: string,
  replyToId?: number,
): Promise<string> {
  // Mooted has no attachment upload endpoint. The embed shows the first image by URL and
  // links to the other files.
  const embed = buildMootedRelayEmbed(payload);
  const sent = await client.sendMessage(targetChannelId, {
    embeds: [embed],
    ...(replyToId != null ? { replyToId } : {}),
    allowedMentions: { parse: [] },
    idempotencyKey: `n-sync:${payload.source}:${payload.source_message_id}:${targetChannelId}`,
  });
  return String(sent.id);
}

async function sendRelayedMessage(payload: RelayPayload): Promise<void> {
  if (!enabled) throw new Error("mooted service is disabled");

  const targetChannelId = payload.target_channel_id;
  const targetGuildId = payload.target_guild_id;
  if (!targetChannelId || !targetGuildId) throw new Error("relay payload has no target channel");

  const stored = store.getChannel(platform, targetGuildId, targetChannelId);
  if (stored && (!stored.can_view || !stored.can_send)) {
    console.warn(`[n-sync:mooted] no view or send permission in channel ${targetChannelId}`);
    return;
  }

  let sentId: string | undefined;
  try {
    sentId = await sendRelayedWebhook(payload, targetGuildId, targetChannelId);
  } catch (error) {
    if (!(error instanceof WebhookFallbackError)) throw error;
    console.warn(`[n-sync:mooted] webhook relay failed, falling back to embed: ${error.message}`);
  }

  if (!sentId) {
    let replyToId: number | undefined;
    if (payload.reply_to) {
      const originKey = messageKey(payload.reply_to.source, payload.reply_to.message_id);
      const target = originToLocal.get(`${targetChannelId}:${originKey}`);
      if (target) replyToId = toReplyId(target);
    }
    sentId = await sendRelayedEmbed(payload, targetChannelId, replyToId);
  }

  const localId = sentId;
  const originKey = messageKey(payload.source, payload.source_message_id);
  originToLocal.set(`${targetChannelId}:${originKey}`, localId);
  localToOrigin.set(`${targetChannelId}:${localId}`, originKey);
}

async function relayPayload(payload: RelayPayload): Promise<void> {
  const paired = store.getRelayTargets(platform, payload.source_channel_id);
  if (!paired.length) return;
  const targets = planRelayTargets(payload, paired);
  if (!targets.length) return;

  const local: RelayDestination[] = [];
  const remote: RelayDestination[] = [];
  for (const target of targets) {
    const destination = { platform: target.platform, guild_id: target.guild_id, channel_id: target.channel_id };
    if (target.platform === platform) local.push(destination);
    else if (enabledPlatforms.has(target.platform)) remote.push(destination);
  }

  const localSends = local.map(async (destination) => {
    try {
      await sendRelayedMessage({
        ...payload,
        target_guild_id: destination.guild_id,
        target_channel_id: destination.channel_id,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[n-sync:mooted] local relay failed: ${message}`);
    }
  });
  await Promise.all([...localSends, dispatcher.dispatch(payload, remote)]);
}

interface ReplyQuote {
  author_name?: string;
  author_avatar_url?: string;
  content?: string;
}

function quoteFromMootedMessage(target: MootedMessage): ReplyQuote {
  // Relayed webhook messages carry the real sender in the webhook author name/avatar.
  const isWebhook = target.webhookId != null && target.webhookId !== "";
  const embedded = (target.embeds ?? []).find((embed) => embed?.author?.name);
  if (!isWebhook && embedded?.author?.name) {
    const text = stripRelayDecorations(embedded.description ?? "");
    const icon = embedded.author.icon_url ?? "";
    return {
      author_name: embedded.author.name,
      ...(isHttpUrl(icon) ? { author_avatar_url: icon } : {}),
      ...(text ? { content: text } : {}),
    };
  }
  const author = target.author;
  const text = stripRelayDecorations(target.content ?? "");
  return {
    author_name: author?.displayName || author?.username || "unknown",
    ...(isHttpUrl(author?.avatarUrl) ? { author_avatar_url: author.avatarUrl } : {}),
    ...(text ? { content: text } : {}),
  };
}

async function fetchMootedReplyQuote(channelId: string, messageId: string): Promise<ReplyQuote | null> {
  try {
    return quoteFromMootedMessage(await client.getMessage(channelId, messageId));
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    console.warn(`[n-sync:mooted] could not read the replied-to message: ${text}`);
    return null;
  }
}

async function handleMessageCreate(data: MootedMessage): Promise<void> {
  try {
    if (!data || typeof data !== "object") return;
    if (data.communityId == null) return;
    const channelId = String(data.channelId ?? "");
    const communityId = String(data.communityId);
    if (!channelId) return;

    const author = data.author;
    if (!author) return;
    // Loop protection: skip webhook messages (N-SYNC's own relayed messages) and bot messages.
    if (isRelayLoopMessage({ webhookId: data.webhookId, authorBot: author.bot as unknown })) return;
    const authorId = String(author.id ?? "");
    if (!authorId || (botUserId && authorId === botUserId)) return;

    const rawContent = data.content ?? "";
    // Loop protection: tagged messages and tagged embeds were relayed by N-SYNC. Never relay them again.
    if (decodeRelayTag(rawContent) || decodeRelayTagFromEmbeds(data.embeds)) return;
    const content = stripRelayTag(rawContent).trim();

    const attachments: RelayAttachment[] = (data.attachments ?? [])
      .filter((attachment) => typeof attachment?.url === "string" && attachment.url)
      .map((attachment) => ({
        url: attachment.url,
        filename: filenameFromUrl(attachment.url),
      }));
    if (!content && !attachments.length) return;

    const id = String(data.id ?? "");
    if (!id) return;
    const key = messageKey(platform, id);
    if (seenIncoming.has(key)) return;
    seenIncoming.set(key, true);

    let replyTo: RelayReply | null = null;
    if (data.replyToId != null) {
      const referencedId = String(data.replyToId);
      const originKey = localToOrigin.get(`${channelId}:${referencedId}`);
      const base = (originKey ? parseMessageKey(originKey) : null) ?? {
        source: platform,
        message_id: referencedId,
      };
      const quote = await fetchMootedReplyQuote(channelId, referencedId);
      replyTo = { ...base, ...(quote ?? {}) };
    }

    const payload: RelayPayload = {
      source: platform,
      source_guild_id: communityId,
      source_message_id: id,
      source_channel_id: channelId,
      author: {
        id: authorId,
        name: author.displayName || author.username || "unknown",
        ...(isHttpUrl(author.avatarUrl) ? { avatar_url: author.avatarUrl } : {}),
      },
      content,
      attachments,
      reply_to: replyTo,
      created_at: data.createdAt
        ? new Date(data.createdAt.replace(" ", "T") + "Z").toISOString()
        : new Date().toISOString(),
    };

    void relayPayload(payload).catch((error) => {
      console.error(`[n-sync:mooted] relay failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[n-sync:mooted] failed to handle message: ${message}`);
  }
}

async function syncCommunity(communityId: string): Promise<void> {
  if (!enabled) return;
  const community = await client.getCommunity(communityId).catch(() => null);
  const botMember = await client.getBotMember(communityId).catch(() => null);
  const channels = await client.getChannels(communityId).catch(() => []);
  const synced: ChannelSyncInput[] = [];
  for (const channel of channels) {
    if (channel.kind && channel.kind !== "text") continue;
    const rights = botMember
      ? canViewAndSendMooted({
          member: botMember,
          everyoneRoleId: community?.everyoneRoleId,
          overwrites: channel.permissionOverwrites,
        })
      : { canView: true, canSend: true };
    synced.push({
      channel_id: String(channel.id),
      name: channel.name ?? "",
      can_view: rights.canView,
      can_send: rights.canSend,
    });
  }
  const name = community?.name ?? store.getServer(platform, communityId)?.name ?? "";
  store.syncChannels({ platform, guildId: communityId, guildName: name, channels: synced });
}

async function syncAllCommunities(): Promise<void> {
  if (!enabled) return;
  try {
    const communities = await client.getCommunities();
    for (const community of communities) {
      const id = community.communityId ?? community.id;
      if (id == null) continue;
      await syncCommunity(String(id)).catch((error) => {
        console.warn(
          `[n-sync:mooted] channel sync failed for ${id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  } catch (error) {
    console.warn(`[n-sync:mooted] could not list communities: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const pendingSyncs = new Map<string, NodeJS.Timeout>();
function scheduleCommunitySync(communityId: string): void {
  if (pendingSyncs.has(communityId)) return;
  const timer = setTimeout(() => {
    pendingSyncs.delete(communityId);
    void syncCommunity(communityId).catch((error) => {
      console.warn(
        `[n-sync:mooted] channel sync failed for ${communityId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }, 1000);
  pendingSyncs.set(communityId, timer);
}

const commands: MootedCommandDefinition[] = [
  {
    name: "link",
    description: "Create a link code for this community, or link with a code from another community",
    options: [{ name: "code", description: "Code from the other community", type: "string", required: false }],
  },
  { name: "unlink", description: "Unlink this community from its linked communities" },
  { name: "status", description: "Show linked communities and paired channels" },
  {
    name: "pair",
    description: "Pair a channel with a channel on a linked community",
    options: [
      { name: "channel", description: "Channel in this community", type: "channel", required: true },
      {
        name: "target",
        description: "Channel name on the linked community (default: same name)",
        type: "string",
        required: false,
      },
    ],
  },
  {
    name: "unpair",
    description: "Unpair a channel from its paired channels",
    options: [
      {
        name: "channel",
        description: "Channel in this community (default: this channel)",
        type: "channel",
        required: false,
      },
    ],
  },
];

async function handleInteraction(data: MootedInteraction): Promise<void> {
  if (!data || !data.id) return;
  const type = data.type;
  if (type !== "APPLICATION_COMMAND" && type !== 2) return;
  const commandName = (data.name ?? data.commandPath?.[0] ?? "").toLowerCase();
  if (!(COMMAND_NAMES as readonly string[]).includes(commandName)) return;

  const reply = async (text: string): Promise<void> => {
    try {
      await client.respondInteraction(data.id, text.slice(0, MOOTED_MAX_LENGTH), { ephemeral: true });
    } catch (error) {
      console.error(
        `[n-sync:mooted] interaction reply failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  if (data.dm || data.communityId == null) {
    await reply("Use this command in a community.");
    return;
  }

  const communityId = String(data.communityId);
  const channelId = String(data.channelId ?? "");
  const options = (data.options ?? {}) as Record<string, unknown>;
  const name = commandName as CommandName;
  const input: CommandInput = { name };
  if (name === "link" && options.code != null) input.code = String(options.code);
  if (name === "pair") {
    if (options.channel != null) input.channel = String(options.channel);
    if (options.target != null && String(options.target).trim()) input.target = String(options.target);
  }
  if (name === "unpair" && options.channel != null) input.channel = String(options.channel);

  const resolveLocalChannel = async (query?: string): Promise<CommandChannel | null> => {
    const find = (): CommandChannel | null => {
      const channels = store.getChannelsForGuild(platform, communityId);
      if (!query) {
        const current = channels.find((channel) => channel.channel_id === channelId);
        if (current) return { channelId: current.channel_id, name: current.name };
        return channelId ? { channelId, name: "" } : null;
      }
      const raw = query.trim();
      const byName = raw.replace(/^#+/, "").toLowerCase();
      const found = channels.find(
        (channel) => channel.channel_id === raw || channel.name.toLowerCase() === byName,
      );
      return found ? { channelId: found.channel_id, name: found.name } : null;
    };
    let channel = find();
    if (!channel) {
      await syncCommunity(communityId).catch(() => undefined);
      channel = find();
    }
    return channel;
  };

  const ctx: CommandContext = {
    platform,
    guildId: communityId,
    guildName: store.getServer(platform, communityId)?.name ?? "",
    channelId,
    userId: String(data.userId ?? data.user?.id ?? ""),
    canManage: canManageMooted(data.member ?? null),
    refreshChannels: async () => {
      await syncCommunity(communityId);
    },
    resolveLocalChannel,
  };

  try {
    const text = await executeCommand(store, ctx, input);
    await reply(text);
  } catch (error) {
    console.error(`[n-sync:mooted] command failed: ${error instanceof Error ? error.message : String(error)}`);
    await reply("Something went wrong. Try again.");
  }
}

let stopped = false;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runPoller(): Promise<void> {
  const me = await client.getCurrentUser();
  botUserId = String(me.id);
  console.log(`[n-sync:mooted] logged in as ${me.username ?? botUserId}`);

  await client.registerCommands(commands).catch((error) => {
    console.warn(
      `[n-sync:mooted] could not register slash commands: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  await syncAllCommunities();

  const syncTimer = setInterval(() => void syncAllCommunities(), 5 * 60_000);
  syncTimer.unref();

  let cursor: number | null = null;
  try {
    const gateway = await client.getGateway();
    cursor = typeof gateway.cursor === "number" ? gateway.cursor : null;
    if (gateway.bot && gateway.bot.messageContent === false) {
      console.warn("[n-sync:mooted] Message Content intent is off. Message text will be empty.");
    }
  } catch (error) {
    console.warn(
      `[n-sync:mooted] could not read the gateway cursor, starting at 0: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (cursor == null) cursor = 0;

  while (!stopped) {
    try {
      const response = await client.getGatewayEvents(cursor);
      if (typeof response.cursor === "number") cursor = response.cursor;
      for (const event of response.events ?? []) {
        handleEvent(event);
      }
    } catch (error) {
      if (stopped) break;
      if (error instanceof MootedApiError && error.status === 429) {
        const body = error.body as { cursor?: number } | undefined;
        if (body && typeof body.cursor === "number") cursor = body.cursor;
      }
      console.error(`[n-sync:mooted] poll failed: ${error instanceof Error ? error.message : String(error)}`);
      await sleep(2_000);
    }
  }
  clearInterval(syncTimer);
}

function handleEvent(event: MootedEvent): void {
  if (!event || typeof event !== "object") return;
  const data = (event.data ?? {}) as Record<string, unknown>;
  switch (event.type) {
    case "MESSAGE_CREATE":
      void handleMessageCreate(data as unknown as MootedMessage);
      break;
    case "INTERACTION_CREATE":
      void handleInteraction(data as unknown as MootedInteraction);
      break;
    case "COMMUNITY_CREATE": {
      const id = data.communityId ?? data.id;
      if (id != null) scheduleCommunitySync(String(id));
      break;
    }
    case "COMMUNITY_DELETE": {
      const id = data.communityId ?? data.id;
      if (id != null) {
        try {
          store.removeServer(platform, String(id));
        } catch {
          // Ignore.
        }
      }
      break;
    }
    case "CHANNEL_CREATE":
    case "CHANNEL_UPDATE":
    case "CHANNEL_DELETE": {
      const id = data.communityId ?? data.community_id;
      if (id != null) scheduleCommunitySync(String(id));
      break;
    }
    default:
      break;
  }
}

const receiver = new RelayReceiver({
  platform,
  send: sendRelayedMessage,
  verify: async (payload) => {
    if (!payload.target_channel_id || !payload.target_guild_id) return false;
    const paired = store.getRelayTargets(payload.source, payload.source_channel_id);
    return paired.some(
      (target) =>
        target.platform === platform &&
        target.guild_id === payload.target_guild_id &&
        target.channel_id === payload.target_channel_id,
    );
  },
});

const server = createRelayServer({
  platform,
  receiver,
  health: () => ({ enabled, communities: 0 }),
});

async function main(): Promise<void> {
  await listen(server, port);
  console.log(`[n-sync:mooted] health server on :${port} (enabled=${enabled})`);

  const codeCleanup = setInterval(() => {
    try {
      store.cleanupExpiredCodesNow();
    } catch {
      // Ignore cleanup errors.
    }
  }, 60_000);
  codeCleanup.unref();

  if (!enabled) return;
  if (!token) throw new Error("MOOTED_BOT_TOKEN is required when mooted is enabled");

  const shutdown = (): void => {
    if (stopped) return;
    stopped = true;
    server.close();
    try {
      store.close();
    } catch {
      // Ignore.
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await runPoller();
}

main().catch((error) => {
  console.error(`[n-sync:mooted] startup failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
