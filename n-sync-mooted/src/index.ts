import {
  createRelayServer,
  decodeRelayTag,
  filenameFromUrl,
  formatRelayedContent,
  listen,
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
import { MootedApiError, MootedClient } from "./client.js";
import type { MootedEvent, MootedMessage } from "./client.js";

const platform: Platform = "mooted";
const MOOTED_MAX_LENGTH = 4000;

const enabledPlatforms = parseEnabledPlatforms();
const enabled = enabledPlatforms.has(platform);
const token = process.env.MOOTED_BOT_TOKEN?.trim() ?? "";
const channelId = process.env.MOOTED_CHANNEL_ID?.trim() ?? "";
const port = Number(process.env.MOOTED_PORT ?? 3003);
const baseUrl = process.env.MOOTED_API_URL?.trim() || "https://mooted.app/api/v1";

const seenIncoming = new RecentCache<true>();
const originToLocal = new RecentCache<string>();
const localToOrigin = new RecentCache<string>();

const dispatcher = new RelayDispatcher({
  targets: relayTargets({ platform, enabled: enabledPlatforms }),
});

const client = new MootedClient({ token, baseUrl });
let botUserId = "";

function toReplyId(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : undefined;
}

async function sendRelayedMessage(payload: RelayPayload): Promise<void> {
  if (!enabled) throw new Error("mooted service is disabled");

  // Mooted has no attachment upload endpoint, so attachment links go in the text.
  const extraLines = payload.attachments.map((attachment) => attachment.url);
  const content = truncateRelayedContent(
    formatRelayedContent(payload, extraLines),
    MOOTED_MAX_LENGTH,
    payload.source,
    payload.source_message_id,
  );

  let replyToId: number | undefined;
  if (payload.reply_to) {
    const target = resolveReplyTarget(payload.reply_to, platform, originToLocal);
    if (target) replyToId = toReplyId(target);
  }

  const sent = await client.sendMessage(channelId, {
    content,
    ...(replyToId != null ? { replyToId } : {}),
    allowedMentions: { parse: [] },
    idempotencyKey: `n-sync:${payload.source}:${payload.source_message_id}`,
  });

  const localId = String(sent.id);
  const originKey = messageKey(payload.source, payload.source_message_id);
  originToLocal.set(originKey, localId);
  localToOrigin.set(localId, originKey);
}

function handleMessageCreate(data: MootedMessage): void {
  try {
    if (!data || typeof data !== "object") return;
    if (String(data.channelId ?? "") !== channelId) return;

    const author = data.author;
    if (!author) return;
    const botFlag = author.bot as unknown;
    if (botFlag === true || botFlag === 1 || botFlag === "1") return;
    const authorId = String(author.id ?? "");
    if (!authorId || (botUserId && authorId === botUserId)) return;

    const rawContent = data.content ?? "";
    if (decodeRelayTag(rawContent)) return;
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
      source_message_id: id,
      source_channel_id: String(data.channelId),
      author: {
        id: authorId,
        name: author.displayName || author.username || "unknown",
      },
      content,
      attachments,
      reply_to: replyTo,
      created_at: data.createdAt ? new Date(data.createdAt.replace(" ", "T") + "Z").toISOString() : new Date().toISOString(),
    };

    void dispatcher.dispatch(payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[n-sync:mooted] failed to handle message: ${message}`);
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
}

function handleEvent(event: MootedEvent): void {
  if (!event || event.type !== "MESSAGE_CREATE") return;
  handleMessageCreate(event.data as unknown as MootedMessage);
}

const receiver = new RelayReceiver({
  platform,
  send: sendRelayedMessage,
});

const server = createRelayServer({
  platform,
  receiver,
  health: () => ({ enabled, channel_id: channelId || null }),
});

async function main(): Promise<void> {
  await listen(server, port);
  console.log(`[n-sync:mooted] health server on :${port} (enabled=${enabled})`);

  if (!enabled) return;
  if (!token) throw new Error("MOOTED_BOT_TOKEN is required when mooted is enabled");
  if (!channelId) throw new Error("MOOTED_CHANNEL_ID is required when mooted is enabled");

  const shutdown = (): void => {
    if (stopped) return;
    stopped = true;
    server.close();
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
