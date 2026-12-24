import { AttachmentBuilder, Client, GatewayIntentBits, MessageType } from "discord.js";
import type { Message, TextChannel } from "discord.js";
import {
  decodeRelayTag,
  downloadAttachment,
  filenameFromUrl,
  formatRelayedContent,
  listen,
  createRelayServer,
  messageKey,
  parseEnabledPlatforms,
  RecentCache,
  RelayDispatcher,
  RelayReceiver,
  relayTargets,
  resolveReplyTarget,
  stripRelayTag,
  truncateRelayedContent,
} from "./core.js";
import type { Platform, RelayAttachment, RelayPayload, RelayReply } from "./core.js";

const platform: Platform = "discord";
const DISCORD_MAX_LENGTH = 2000;

const enabledPlatforms = parseEnabledPlatforms();
const enabled = enabledPlatforms.has(platform);
const token = process.env.DISCORD_BOT_TOKEN?.trim() ?? "";
const channelId = process.env.DISCORD_CHANNEL_ID?.trim() ?? "";
const port = Number(process.env.DISCORD_PORT ?? 3001);

// Recent ids we already relayed out or saw, to drop duplicates.
const seenIncoming = new RecentCache<true>();
// origin message key ("fluxer:123") -> message id in this Discord channel
const originToLocal = new RecentCache<string>();
// message id in this Discord channel -> origin message key ("fluxer:123")
const localToOrigin = new RecentCache<string>();

const dispatcher = new RelayDispatcher({
  targets: relayTargets({ platform, enabled: enabledPlatforms }),
});

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

const receiver = new RelayReceiver({
  platform,
  send: sendRelayedMessage,
});

const server = createRelayServer({
  platform,
  receiver,
  health: () => ({ enabled, channel_id: channelId || null }),
});

async function sendRelayedMessage(payload: RelayPayload): Promise<void> {
  if (!enabled) throw new Error("discord service is disabled");
  if (!client.isReady()) throw new Error("discord client is not ready");

  const channel = await client.channels.fetch(channelId);
  if (!channel || !channel.isTextBased() || channel.isDMBased()) {
    throw new Error("DISCORD_CHANNEL_ID is not a text channel the bot can see");
  }
  const textChannel = channel as TextChannel;

  const files: AttachmentBuilder[] = [];
  const extraLines: string[] = [];
  for (const attachment of payload.attachments) {
    try {
      const downloaded = await downloadAttachment(attachment.url);
      const name = attachment.filename || filenameFromUrl(attachment.url);
      files.push(new AttachmentBuilder(downloaded.data, { name }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[n-sync:discord] could not copy attachment, sending link instead: ${message}`);
      extraLines.push(attachment.url);
    }
  }

  let replyTarget: string | undefined;
  if (payload.reply_to) {
    replyTarget = resolveReplyTarget(payload.reply_to, platform, originToLocal);
  }

  const text = truncateRelayedContent(
    formatRelayedContent(payload, extraLines),
    DISCORD_MAX_LENGTH,
    payload.source,
    payload.source_message_id,
  );

  const sent = await textChannel.send({
    content: text,
    files,
    allowedMentions: { parse: [], repliedUser: false },
    ...(replyTarget ? { reply: { messageReference: replyTarget, failIfNotExists: false } } : {}),
  });

  const originKey = messageKey(payload.source, payload.source_message_id);
  originToLocal.set(originKey, sent.id);
  localToOrigin.set(sent.id, originKey);
}

function onMessageCreate(message: Message): void {
  try {
    if (message.channelId !== channelId) return;
    if (message.author.bot || message.author.system) return;
    if (message.system) return;
    if (message.webhookId) return;
    if (message.type !== MessageType.Default && message.type !== MessageType.Reply) return;

    const rawContent = message.content ?? "";
    // Loop protection: tagged messages were relayed by N-SYNC. Never relay them again.
    if (decodeRelayTag(rawContent)) return;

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
      const originKey = localToOrigin.get(referencedId);
      if (originKey) {
        const separator = originKey.indexOf(":");
        replyTo = {
          source: originKey.slice(0, separator) as Platform,
          message_id: originKey.slice(separator + 1),
        };
      } else {
        replyTo = { source: platform, message_id: referencedId };
      }
    }

    const payload: RelayPayload = {
      source: platform,
      source_message_id: message.id,
      source_channel_id: message.channelId,
      author: {
        id: message.author.id,
        name: message.author.displayName || message.author.username || "unknown",
      },
      content,
      attachments,
      reply_to: replyTo,
      created_at: message.createdAt.toISOString(),
    };

    void dispatcher.dispatch(payload);
  } catch (error) {
    const messageText = error instanceof Error ? error.message : String(error);
    console.error(`[n-sync:discord] failed to handle message: ${messageText}`);
  }
}

async function main(): Promise<void> {
  await listen(server, port);
  console.log(`[n-sync:discord] health server on :${port} (enabled=${enabled})`);

  if (!enabled) return;
  if (!token) throw new Error("DISCORD_BOT_TOKEN is required when discord is enabled");
  if (!channelId) throw new Error("DISCORD_CHANNEL_ID is required when discord is enabled");

  client.on("messageCreate", onMessageCreate);
  client.on("error", (error) => console.error(`[n-sync:discord] client error: ${error.message}`));
  client.on("shardDisconnect", () => console.warn("[n-sync:discord] gateway disconnected"));
  client.once("ready", () => {
    console.log(`[n-sync:discord] logged in as ${client.user?.tag ?? "unknown"}`);
  });

  await client.login(token);
}

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  if (enabled) client.destroy();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

main().catch((error) => {
  console.error(`[n-sync:discord] startup failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
