import { AttachmentBuilder, WebhookClient } from "discord.js";
import type { Client, Message, WebhookMessageCreateOptions } from "discord.js";
import { RelayWebhookSender } from "./core.js";
import type {
  RelayOutgoingFile,
  WebhookRecord,
  WebhookSendRequest,
  WebhookStore,
} from "./core.js";

export const DISCORD_WEBHOOK_NAME = "N-SYNC";
export const DISCORD_WEBHOOK_NOTICE =
  "N-SYNC needs the Manage Webhooks permission in this channel to show relayed messages as the real sender. Relayed messages will appear as embeds until the permission is added.";

// Discord error checks. 10015 = Unknown Webhook (deleted), 50013 = Missing Permissions, 403 / 50001 = no access.
export function isDiscordWebhookGone(error: unknown): boolean {
  const candidate = error as { code?: number | string; status?: number } | null;
  if (!candidate || typeof candidate !== "object") return false;
  return candidate.code === 10015 || candidate.code === "10015" || candidate.status === 404;
}

export function isDiscordWebhookForbidden(error: unknown): boolean {
  const candidate = error as { code?: number | string; status?: number } | null;
  if (!candidate || typeof candidate !== "object") return false;
  return (
    candidate.code === 50013 ||
    candidate.code === "50013" ||
    candidate.code === 50001 ||
    candidate.code === "50001" ||
    candidate.status === 403
  );
}

// Build the discord.js webhook send options for one part. The username and avatar URL make the
// webhook message look like the origin sender. The avatar is left out when it is missing.
export function discordWebhookSendOptions(request: WebhookSendRequest): WebhookMessageCreateOptions {
  const options: WebhookMessageCreateOptions = {
    username: request.username,
    content: request.content || undefined,
    allowedMentions: { parse: [] },
    ...(request.files.length
      ? { files: request.files.map((file) => new AttachmentBuilder(file.data, { name: file.name })) }
      : {}),
  };
  if (request.avatarUrl) options.avatarURL = request.avatarUrl;
  return options;
}

export interface DiscordWebhookApi {
  create(channelId: string): Promise<WebhookRecord>;
  send(record: WebhookRecord, request: WebhookSendRequest): Promise<{ id: string }>;
  notify(channelId: string): Promise<void>;
}

// Testable Discord webhook sender with an injected API.
export function createDiscordWebhookSenderWith(
  api: DiscordWebhookApi,
  store: WebhookStore,
): RelayWebhookSender<WebhookRecord> {
  return new RelayWebhookSender<WebhookRecord>({
    platform: "discord",
    store,
    create: async (_guildId, channelId) => {
      const record = await api.create(channelId);
      return { record, target: record };
    },
    load: (record) => record,
    send: (record, request) => api.send(record, request),
    isGone: isDiscordWebhookGone,
    isForbidden: isDiscordWebhookForbidden,
    notify: (channelId) => api.notify(channelId),
  });
}

function isTextChannel(channel: unknown): channel is { id: string; isTextBased(): boolean; isDMBased(): boolean; send(options: unknown): Promise<Message> } {
  if (!channel || typeof channel !== "object") return false;
  const candidate = channel as { isTextBased?: unknown; isDMBased?: unknown };
  if (typeof candidate.isTextBased !== "function" || typeof candidate.isDMBased !== "function") return false;
  return (candidate.isTextBased as () => boolean)() && !(candidate.isDMBased as () => boolean)();
}

// Real Discord sender: one webhook named "N-SYNC" per channel. The bot's own name and avatar
// are never changed; each webhook message sets the origin sender's username and avatar.
export function createDiscordWebhookSender(client: Client, store: WebhookStore): RelayWebhookSender<WebhookRecord> {
  const api: DiscordWebhookApi = {
    create: async (channelId) => {
      const channel = await client.channels.fetch(channelId).catch(() => null);
      const candidate = channel as { createWebhook?: unknown } | null;
      if (!isTextChannel(candidate) || typeof candidate.createWebhook !== "function") {
        throw new Error(`channel ${channelId} is not a text channel`);
      }
      const webhook = await (
        candidate as {
          createWebhook(options: { name: string; reason?: string }): Promise<{ id: string; token: string | null }>;
        }
      ).createWebhook({ name: DISCORD_WEBHOOK_NAME, reason: "N-SYNC relay webhook" });
      if (!webhook.token) throw new Error("Discord webhook creation returned no token");
      return { id: webhook.id, token: webhook.token };
    },
    send: async (record, request) => {
      const webhook = new WebhookClient({ id: record.id, token: record.token });
      try {
        const message = await webhook.send(discordWebhookSendOptions(request));
        return { id: message.id };
      } finally {
        webhook.destroy();
      }
    },
    notify: async (channelId) => {
      const channel = await client.channels.fetch(channelId).catch(() => null);
      if (!isTextChannel(channel)) return;
      await channel.send({ content: DISCORD_WEBHOOK_NOTICE, allowedMentions: { parse: [] } });
    },
  };
  return createDiscordWebhookSenderWith(api, store);
}

// Keep file names usable as attachment names.
export function safeAttachmentName(name: string | undefined, fallback = "file"): string {
  const clean = (name ?? "").replace(/[\\/\0]/g, "_").trim();
  return clean.slice(0, 100) || fallback;
}

export type { RelayOutgoingFile };
