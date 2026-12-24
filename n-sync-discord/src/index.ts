import {
  AttachmentBuilder,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageType,
  SlashCommandBuilder,
} from "discord.js";
import type { ChatInputCommandInteraction, Guild, GuildBasedChannel, Message, TextChannel } from "discord.js";
import {
  createRelayServer,
  decodeRelayTag,
  decodeRelayTagFromEmbeds,
  downloadAttachment,
  filenameFromUrl,
  isHttpUrl,
  isImageAttachment,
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
  sanitizeAttachmentName,
  stripRelayDecorations,
  stripRelayTag,
  WebhookFallbackError,
} from "./core.js";
import type { Platform, RelayAttachment, RelayDestination, RelayOutgoingFile, RelayPayload, RelayReply } from "./core.js";
import { executeCommand } from "./commands.js";
import { buildDiscordRelayEmbed } from "./embed.js";
import { createDiscordWebhookSender, safeAttachmentName } from "./webhook.js";
import type { CommandChannel, CommandContext, CommandInput, CommandName } from "./commands.js";
import { canManageGuild, canManageWebhooks, canViewAndSend } from "./permissions.js";
import { Store } from "./store.js";
import type { ChannelSyncInput } from "./store.js";

const platform: Platform = "discord";
const DISCORD_MAX_LENGTH = 2000;

const enabledPlatforms = parseEnabledPlatforms();
const enabled = enabledPlatforms.has(platform);
const token = process.env.DISCORD_BOT_TOKEN?.trim() ?? "";
const port = Number(process.env.DISCORD_PORT ?? 3001);

const store = Store.open(process.env.DB_PATH?.trim() || "/data/n-sync.db");

const seenIncoming = new RecentCache<true>();
// "channelId:originKey" -> message id in the target Discord channel
const originToLocal = new RecentCache<string>(5000);
// "channelId:localMessageId" -> origin key ("fluxer:123")
const localToOrigin = new RecentCache<string>(5000);

const dispatcher = new RelayDispatcher({
  targets: relayTargets({ platform, enabled: enabledPlatforms }),
});

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

// Relayed messages go through a per-channel webhook named "N-SYNC" with the origin sender's
// username and avatar. Embeds are the fallback when the bot lacks Manage Webhooks.
const webhookSender = createDiscordWebhookSender(client, store);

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
  health: () => ({ enabled, guilds: client.isReady() ? client.guilds.cache.size : 0 }),
});

function isTextChannel(channel: GuildBasedChannel | unknown): channel is TextChannel {
  if (!channel || typeof channel !== "object") return false;
  const candidate = channel as TextChannel;
  if (typeof candidate.isTextBased !== "function" || typeof candidate.isDMBased !== "function") return false;
  return candidate.isTextBased() && !candidate.isDMBased();
}

function recordRelayIds(payload: RelayPayload, targetChannelId: string, sentId: string): void {
  const originKey = messageKey(payload.source, payload.source_message_id);
  originToLocal.set(`${targetChannelId}:${originKey}`, sentId);
  localToOrigin.set(`${targetChannelId}:${sentId}`, originKey);
}

async function sendRelayedWebhook(
  payload: RelayPayload,
  targetGuildId: string,
  targetChannelId: string,
): Promise<string> {
  const files: RelayOutgoingFile[] = [];
  const extraLines: string[] = [];
  for (const attachment of payload.attachments) {
    try {
      const downloaded = await downloadAttachment(attachment.url);
      const originalName = attachment.filename || filenameFromUrl(attachment.url);
      const contentType = attachment.content_type || downloaded.contentType || undefined;
      files.push({
        name: safeAttachmentName(originalName),
        data: downloaded.data,
        ...(contentType ? { contentType } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[n-sync:discord] could not copy attachment, sending link instead: ${message}`);
      extraLines.push(attachment.url);
    }
  }
  return webhookSender.deliver(payload, targetGuildId, targetChannelId, files, {
    maxLength: DISCORD_MAX_LENGTH,
    ...(extraLines.length ? { extraLines } : {}),
  });
}

// Fallback when the bot lacks Manage Webhooks or webhook creation fails: relay as an embed.
async function sendRelayedEmbed(payload: RelayPayload, channel: TextChannel): Promise<string> {
  const targetChannelId = channel.id;
  const files: AttachmentBuilder[] = [];
  const extraLines: string[] = [];
  let uploadedImageName: string | undefined;
  let imageCandidateUsed = false;
  for (const attachment of payload.attachments) {
    const isImage = isImageAttachment(attachment);
    const isEmbeddedImage = isImage && !imageCandidateUsed;
    if (isImage) imageCandidateUsed = true;
    try {
      const downloaded = await downloadAttachment(attachment.url);
      const originalName = attachment.filename || filenameFromUrl(attachment.url);
      const name = isEmbeddedImage ? sanitizeAttachmentName(originalName, "image") : originalName;
      files.push(new AttachmentBuilder(downloaded.data, { name }));
      if (isEmbeddedImage) uploadedImageName = name;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[n-sync:discord] could not copy attachment, sending link instead: ${message}`);
      extraLines.push(attachment.url);
    }
  }

  let replyTarget: string | undefined;
  if (payload.reply_to) {
    const originKey = messageKey(payload.reply_to.source, payload.reply_to.message_id);
    replyTarget = originToLocal.get(`${targetChannelId}:${originKey}`);
  }

  const embed = buildDiscordRelayEmbed(payload, {
    ...(uploadedImageName ? { uploadedImageName } : {}),
    ...(extraLines.length ? { extraLines } : {}),
  });

  const sent = await channel.send({
    embeds: [embed],
    files,
    allowedMentions: { parse: [], repliedUser: false },
    ...(replyTarget ? { reply: { messageReference: replyTarget, failIfNotExists: false } } : {}),
  });
  return sent.id;
}

async function sendRelayedMessage(payload: RelayPayload): Promise<void> {
  if (!enabled) throw new Error("discord service is disabled");
  if (!client.isReady()) throw new Error("discord client is not ready");

  const targetChannelId = payload.target_channel_id;
  const targetGuildId = payload.target_guild_id;
  if (!targetChannelId || !targetGuildId) throw new Error("relay payload has no target channel");

  const channel = await client.channels.fetch(targetChannelId).catch(() => null);
  if (!isTextChannel(channel)) {
    console.warn(`[n-sync:discord] channel ${targetChannelId} is not a text channel the bot can see`);
    return;
  }
  if (channel.guildId !== targetGuildId) {
    console.warn(`[n-sync:discord] channel ${targetChannelId} is not in guild ${targetGuildId}`);
    return;
  }

  const me = channel.guild.members.me ?? (await channel.guild.members.fetchMe().catch(() => null));
  const permissions = me ? channel.permissionsFor(me) : null;
  const rights = canViewAndSend(permissions);
  if (!rights.canView || !rights.canSend) {
    console.warn(`[n-sync:discord] no view or send permission in channel ${targetChannelId}`);
    return;
  }

  let sentId: string | undefined;
  if (canManageWebhooks(permissions)) {
    try {
      sentId = await sendRelayedWebhook(payload, targetGuildId, targetChannelId);
    } catch (error) {
      if (!(error instanceof WebhookFallbackError)) throw error;
      console.warn(`[n-sync:discord] webhook relay failed, falling back to embed: ${error.message}`);
    }
  } else {
    // Tell the channel once, then use the embed fallback so messages still arrive.
    await webhookSender.notifyMissingPermission(targetChannelId);
  }

  if (!sentId) sentId = await sendRelayedEmbed(payload, channel);
  recordRelayIds(payload, targetChannelId, sentId);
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
      console.error(`[n-sync:discord] local relay failed: ${message}`);
    }
  });
  await Promise.all([...localSends, dispatcher.dispatch(payload, remote)]);
}

interface ReplyQuote {
  author_name?: string;
  author_avatar_url?: string;
  content?: string;
}

function quoteFromDiscordMessage(referenced: Message): ReplyQuote {
  // Relayed webhook messages carry the real sender in the webhook author name/avatar.
  const isWebhook = Boolean(referenced.webhookId);
  const embedded = referenced.embeds?.find((embed) => embed.author?.name);
  if (!isWebhook && embedded?.author?.name) {
    const text = stripRelayDecorations(embedded.description ?? "");
    const icon = embedded.author.iconURL ?? "";
    return {
      author_name: embedded.author.name,
      ...(isHttpUrl(icon) ? { author_avatar_url: icon } : {}),
      ...(text ? { content: text } : {}),
    };
  }
  const text = stripRelayDecorations(referenced.content ?? "");
  const avatar = referenced.author.displayAvatarURL({ extension: "png", size: 128 });
  return {
    author_name: referenced.author.displayName || referenced.author.username || "unknown",
    ...(isHttpUrl(avatar) ? { author_avatar_url: avatar } : {}),
    ...(text ? { content: text } : {}),
  };
}

async function fetchDiscordReplyQuote(message: Message, referencedId: string): Promise<ReplyQuote | null> {
  try {
    const referenced = await message.channel.messages.fetch(referencedId).catch(() => null);
    if (!referenced) return null;
    return quoteFromDiscordMessage(referenced);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    console.warn(`[n-sync:discord] could not read the replied-to message: ${text}`);
    return null;
  }
}

async function onMessageCreate(message: Message): Promise<void> {
  try {
    if (!message.guildId) return;
    // Loop protection: skip webhook messages (N-SYNC's own relayed messages), bots and system messages.
    if (
      isRelayLoopMessage({
        webhookId: message.webhookId,
        authorBot: message.author.bot,
        system: message.author.system || message.system,
      })
    )
      return;
    if (message.type !== MessageType.Default && message.type !== MessageType.Reply) return;

    const rawContent = message.content ?? "";
    // Loop protection: tagged messages and tagged embeds were relayed by N-SYNC. Never relay them again.
    if (decodeRelayTag(rawContent) || decodeRelayTagFromEmbeds(message.embeds)) return;

    const content = stripRelayTag(rawContent).trim();
    const attachments: RelayAttachment[] = [...message.attachments.values()].map((attachment) => ({
      url: attachment.url,
      filename: attachment.name,
      ...(attachment.contentType ? { content_type: attachment.contentType } : {}),
    }));
    if (!content && !attachments.length) return;

    const key = messageKey(platform, message.id);
    if (seenIncoming.has(key)) return;
    seenIncoming.set(key, true);

    let replyTo: RelayReply | null = null;
    const referencedId = message.reference?.messageId;
    if (referencedId) {
      const originKey = localToOrigin.get(`${message.channelId}:${referencedId}`);
      const base = (originKey ? parseMessageKey(originKey) : null) ?? {
        source: platform,
        message_id: referencedId,
      };
      const quote = await fetchDiscordReplyQuote(message, referencedId);
      replyTo = { ...base, ...(quote ?? {}) };
    }

    const avatarUrl = message.author.displayAvatarURL({ extension: "png", size: 128 });
    const payload: RelayPayload = {
      source: platform,
      source_guild_id: message.guildId,
      source_message_id: message.id,
      source_channel_id: message.channelId,
      author: {
        id: message.author.id,
        name: message.author.displayName || message.author.username || "unknown",
        ...(isHttpUrl(avatarUrl) ? { avatar_url: avatarUrl } : {}),
      },
      content,
      attachments,
      reply_to: replyTo,
      created_at: message.createdAt.toISOString(),
    };

    void relayPayload(payload).catch((error) => {
      console.error(`[n-sync:discord] relay failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  } catch (error) {
    const messageText = error instanceof Error ? error.message : String(error);
    console.error(`[n-sync:discord] failed to handle message: ${messageText}`);
  }
}

async function syncGuild(guild: Guild): Promise<void> {
  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  const fetched = await guild.channels.fetch();
  const channels: ChannelSyncInput[] = [];
  for (const channel of fetched.values()) {
    if (!channel) continue;
    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) continue;
    const rights = canViewAndSend(me ? channel.permissionsFor(me) : null);
    channels.push({
      channel_id: channel.id,
      name: channel.name,
      can_view: rights.canView,
      can_send: rights.canSend,
    });
  }
  store.syncChannels({ platform, guildId: guild.id, guildName: guild.name, channels });
}

async function syncAllGuilds(): Promise<void> {
  if (!client.isReady()) return;
  for (const guild of client.guilds.cache.values()) {
    try {
      await syncGuild(guild);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[n-sync:discord] channel sync failed for ${guild.id}: ${message}`);
    }
  }
}

const syncTimers = new Map<string, NodeJS.Timeout>();
function scheduleGuildSync(guildId: string): void {
  if (syncTimers.has(guildId)) return;
  const timer = setTimeout(() => {
    syncTimers.delete(guildId);
    const guild = client.guilds.cache.get(guildId);
    if (!guild) return;
    void syncGuild(guild).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[n-sync:discord] channel sync failed for ${guildId}: ${message}`);
    });
  }, 1500);
  syncTimers.set(guildId, timer);
}

const commandBuilders = [
  new SlashCommandBuilder()
    .setName("link")
    .setDescription("Create a link code for this server, or link with a code from another server")
    .addStringOption((option) =>
      option.setName("code").setDescription("Code from the other server").setRequired(false),
    ),
  new SlashCommandBuilder().setName("unlink").setDescription("Unlink this server from its linked servers"),
  new SlashCommandBuilder().setName("status").setDescription("Show linked servers and paired channels"),
  new SlashCommandBuilder()
    .setName("pair")
    .setDescription("Pair a channel with a channel on a linked server")
    .addChannelOption((option) =>
      option
        .setName("channel")
        .setDescription("Channel in this server")
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName("target")
        .setDescription("Channel name on the linked server (default: same name)")
        .setRequired(false),
    ),
  new SlashCommandBuilder()
    .setName("unpair")
    .setDescription("Unpair a channel from its paired channels")
    .addChannelOption((option) =>
      option
        .setName("channel")
        .setDescription("Channel in this server (default: this channel)")
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(false),
    ),
];

async function registerCommands(): Promise<void> {
  if (!client.application) return;
  try {
    await client.application.commands.set(commandBuilders.map((builder) => builder.toJSON()));
    console.log("[n-sync:discord] slash commands registered");
  } catch (error) {
    console.warn(
      `[n-sync:discord] slash command registration failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function onInteractionCreate(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.isChatInputCommand()) return;
  if (!interaction.guild || !interaction.guildId) {
    await interaction.reply({ content: "Use this command in a server.", ephemeral: true });
    return;
  }
  const guild = interaction.guild;
  const name = interaction.commandName as CommandName;

  await interaction.deferReply({ ephemeral: true });

  const resolveLocalChannel = async (query?: string): Promise<CommandChannel | null> => {
    let target: unknown = null;
    if (query) {
      target =
        guild.channels.cache.get(query) ??
        (await guild.channels.fetch(query).catch(() => null)) ??
        guild.channels.cache.find((channel) => channel.name.toLowerCase() === query.replace(/^#+/, "").toLowerCase()) ??
        null;
    } else {
      target = interaction.channel;
    }
    if (!isTextChannel(target)) return null;
    return { channelId: target.id, name: target.name };
  };

  const ctx: CommandContext = {
    platform,
    guildId: guild.id,
    guildName: guild.name,
    channelId: interaction.channelId,
    userId: interaction.user.id,
    canManage: canManageGuild(interaction.memberPermissions, guild.ownerId === interaction.user.id),
    refreshChannels: async () => {
      await syncGuild(guild);
    },
    resolveLocalChannel,
  };

  const input: CommandInput = { name };
  if (name === "link") {
    const code = interaction.options.getString("code");
    if (code) input.code = code;
  } else if (name === "pair") {
    const channel = interaction.options.getChannel("channel");
    if (channel) input.channel = channel.id;
    const target = interaction.options.getString("target");
    if (target) input.target = target;
  } else if (name === "unpair") {
    const channel = interaction.options.getChannel("channel");
    if (channel) input.channel = channel.id;
  }

  try {
    const text = await executeCommand(store, ctx, input);
    await interaction.editReply({ content: text.slice(0, DISCORD_MAX_LENGTH) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[n-sync:discord] command failed: ${message}`);
    await interaction.editReply({ content: "Something went wrong. Try again." }).catch(() => undefined);
  }
}

async function main(): Promise<void> {
  await listen(server, port);
  console.log(`[n-sync:discord] health server on :${port} (enabled=${enabled})`);

  const codeCleanup = setInterval(() => {
    try {
      store.cleanupExpiredCodesNow();
    } catch {
      // Ignore cleanup errors.
    }
  }, 60_000);
  codeCleanup.unref();

  if (!enabled) return;
  if (!token) throw new Error("DISCORD_BOT_TOKEN is required when discord is enabled");

  client.on(Events.MessageCreate, (message) => {
    void onMessageCreate(message).catch((error) => {
      console.error(`[n-sync:discord] failed to handle message: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
  client.on(Events.InteractionCreate, (interaction) => {
    if (interaction.isChatInputCommand()) {
      void onInteractionCreate(interaction).catch((error) => {
        console.error(`[n-sync:discord] interaction failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  });
  client.on(Events.GuildCreate, (guild) => {
    void syncGuild(guild).catch((error) => {
      console.warn(`[n-sync:discord] channel sync failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
  client.on(Events.GuildDelete, (guild) => {
    try {
      store.removeServer(platform, guild.id);
    } catch {
      // Ignore.
    }
  });
  client.on(Events.ChannelCreate, (channel) => {
    const guildId = (channel as { guildId?: string }).guildId;
    if (guildId) scheduleGuildSync(guildId);
  });
  client.on(Events.ChannelDelete, (channel) => {
    const guildId = (channel as { guildId?: string }).guildId;
    if (guildId) scheduleGuildSync(guildId);
  });
  client.on(Events.ChannelUpdate, (_oldChannel, newChannel) => {
    const guildId = newChannel ? (newChannel as { guildId?: string }).guildId : undefined;
    if (guildId) scheduleGuildSync(guildId);
  });
  client.on("error", (error) => console.error(`[n-sync:discord] client error: ${error.message}`));
  client.on("shardDisconnect", () => console.warn("[n-sync:discord] gateway disconnected"));

  client.once(Events.ClientReady, () => {
    console.log(`[n-sync:discord] logged in as ${client.user?.tag ?? "unknown"}`);
    void registerCommands();
    void syncAllGuilds();
    const syncTimer = setInterval(() => void syncAllGuilds(), 5 * 60_000);
    syncTimer.unref();
  });

  await client.login(token);
}

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  if (enabled) client.destroy();
  try {
    store.close();
  } catch {
    // Ignore.
  }
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

main().catch((error) => {
  console.error(`[n-sync:discord] startup failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
