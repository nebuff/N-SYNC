import http from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

export type Platform = "discord" | "fluxer" | "mooted";

export const PLATFORMS: readonly Platform[] = ["discord", "fluxer", "mooted"];

export const PLATFORM_LABELS: Record<Platform, string> = {
  discord: "Discord",
  fluxer: "Fluxer",
  mooted: "Mooted",
};

export const DEFAULT_RELAY_URLS: Record<Platform, string> = {
  discord: "http://discord:3001/relay",
  fluxer: "http://fluxer:3002/relay",
  mooted: "http://mooted:3003/relay",
};

export function isPlatform(value: unknown): value is Platform {
  return typeof value === "string" && (PLATFORMS as readonly string[]).includes(value);
}

export interface RelayAttachment {
  url: string;
  filename?: string;
  content_type?: string;
}

export interface RelayReply {
  source: Platform;
  message_id: string;
  // One level of quote from the origin platform: the replied-to author and text.
  author_name?: string;
  author_avatar_url?: string;
  content?: string;
}

export interface RelayAuthor {
  id: string;
  name: string;
  avatar_url?: string;
}

export interface RelayPayload {
  source: Platform;
  source_guild_id: string;
  source_message_id: string;
  source_channel_id: string;
  author: RelayAuthor;
  content: string;
  attachments: RelayAttachment[];
  reply_to: RelayReply | null;
  created_at: string;
  target_guild_id?: string;
  target_channel_id?: string;
}

export interface ChannelTarget {
  platform: Platform;
  guild_id: string;
  channel_id: string;
  channel_name?: string;
}

export interface RelayDestination {
  platform: Platform;
  guild_id: string;
  channel_id: string;
}

function toId(value: unknown): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function parseMessageKey(key: string): { source: Platform; message_id: string } | null {
  const separator = key.indexOf(":");
  if (separator <= 0) return null;
  const source = key.slice(0, separator);
  const messageId = key.slice(separator + 1);
  if (!isPlatform(source) || !messageId) return null;
  return { source, message_id: messageId };
}

export function parseRelayPayload(input: unknown): RelayPayload | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  if (!isPlatform(raw.source)) return null;

  const sourceGuildId = toId(raw.source_guild_id);
  const sourceMessageId = toId(raw.source_message_id);
  const sourceChannelId = toId(raw.source_channel_id);
  if (!sourceGuildId || !sourceMessageId || !sourceChannelId) return null;

  const authorRaw = raw.author;
  if (!authorRaw || typeof authorRaw !== "object") return null;
  const author = authorRaw as Record<string, unknown>;
  const authorName = typeof author.name === "string" ? author.name.trim() : "";
  if (!authorName) return null;
  const authorAvatarUrl = isHttpUrl(author.avatar_url) ? author.avatar_url.trim() : "";

  if (raw.content != null && typeof raw.content !== "string") return null;
  const content = typeof raw.content === "string" ? raw.content : "";

  const attachments: RelayAttachment[] = [];
  if (raw.attachments != null) {
    if (!Array.isArray(raw.attachments)) return null;
    for (const item of raw.attachments) {
      if (!item || typeof item !== "object") continue;
      const attachment = item as Record<string, unknown>;
      if (typeof attachment.url !== "string" || !attachment.url) continue;
      attachments.push({
        url: attachment.url,
        ...(typeof attachment.filename === "string" ? { filename: attachment.filename } : {}),
        ...(typeof attachment.content_type === "string" ? { content_type: attachment.content_type } : {}),
      });
    }
  }

  let replyTo: RelayReply | null = null;
  if (raw.reply_to != null) {
    if (typeof raw.reply_to !== "object") return null;
    const reply = raw.reply_to as Record<string, unknown>;
    if (!isPlatform(reply.source)) return null;
    const messageId = toId(reply.message_id);
    if (!messageId) return null;
    const replyAuthorName = typeof reply.author_name === "string" ? reply.author_name.trim() : "";
    const replyAuthorAvatar = isHttpUrl(reply.author_avatar_url) ? reply.author_avatar_url.trim() : "";
    const replyContent = typeof reply.content === "string" ? reply.content : "";
    replyTo = {
      source: reply.source,
      message_id: messageId,
      ...(replyAuthorName ? { author_name: replyAuthorName } : {}),
      ...(replyAuthorAvatar ? { author_avatar_url: replyAuthorAvatar } : {}),
      ...(replyContent ? { content: replyContent } : {}),
    };
  }

  const createdAt =
    typeof raw.created_at === "string" && raw.created_at ? raw.created_at : new Date().toISOString();

  const targetGuildId = toId(raw.target_guild_id);
  const targetChannelId = toId(raw.target_channel_id);

  return {
    source: raw.source,
    source_guild_id: sourceGuildId,
    source_message_id: sourceMessageId,
    source_channel_id: sourceChannelId,
    author: {
      id: toId(author.id) || "unknown",
      name: authorName,
      ...(authorAvatarUrl ? { avatar_url: authorAvatarUrl } : {}),
    },
    content,
    attachments: attachments.slice(0, 10),
    reply_to: replyTo,
    created_at: createdAt,
    ...(targetGuildId ? { target_guild_id: targetGuildId } : {}),
    ...(targetChannelId ? { target_channel_id: targetChannelId } : {}),
  };
}

// Invisible relay tag: encodes "<source>:<message id>" as zero-width characters.
// Any message that carries a tag is treated as relayed and is never relayed again.
const TAG_MARK = "\u2063";
const BIT_ZERO = "\u200B";
const BIT_ONE = "\u200C";

export function encodeRelayTag(source: Platform, messageId: string): string {
  const bytes = Buffer.from(`${source}:${messageId}`, "utf8");
  let bits = "";
  for (const byte of bytes) {
    for (let bit = 7; bit >= 0; bit--) {
      bits += (byte >> bit) & 1 ? BIT_ONE : BIT_ZERO;
    }
  }
  return `${TAG_MARK}${bits}${TAG_MARK}`;
}

export function decodeRelayTag(text: string): { source: Platform; message_id: string } | null {
  if (typeof text !== "string" || !text.includes(TAG_MARK)) return null;
  const end = text.lastIndexOf(TAG_MARK);
  const start = text.lastIndexOf(TAG_MARK, end - 1);
  if (start === -1 || end <= start + 1) return null;

  const bits = text.slice(start + 1, end);
  if (bits.length % 8 !== 0) return null;

  const bytes: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) {
      const char = bits[i + j];
      if (char === BIT_ZERO) byte <<= 1;
      else if (char === BIT_ONE) byte = (byte << 1) | 1;
      else return null;
    }
    bytes.push(byte);
  }

  const decoded = Buffer.from(bytes).toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator <= 0) return null;

  const source = decoded.slice(0, separator);
  const messageId = decoded.slice(separator + 1);
  if (!isPlatform(source) || !messageId) return null;
  return { source, message_id: messageId };
}

export function stripRelayTag(text: string): string {
  if (typeof text !== "string") return "";
  return text.replace(new RegExp(`${TAG_MARK}[${BIT_ZERO}${BIT_ONE}]*${TAG_MARK}`, "g"), "").trimEnd();
}

export interface EmbedLike {
  description?: unknown;
  author?: { name?: unknown } | null;
  footer?: { text?: unknown } | null;
  fields?: { value?: unknown }[] | null;
}

// Relayed embeds carry the origin tag in the description. Check embeds too so a tagged
// embed is never relayed again, even if the platform sends the tag outside message content.
export function decodeRelayTagFromEmbeds(embeds: unknown): { source: Platform; message_id: string } | null {
  if (!Array.isArray(embeds)) return null;
  for (const raw of embeds) {
    if (!raw || typeof raw !== "object") continue;
    const embed = raw as EmbedLike;
    const candidates: unknown[] = [embed.description, embed.author?.name, embed.footer?.text];
    if (Array.isArray(embed.fields)) {
      for (const field of embed.fields) candidates.push(field?.value);
    }
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      const tag = decodeRelayTag(candidate);
      if (tag) return tag;
    }
  }
  return null;
}

export interface IncomingMessageFlags {
  webhookId?: unknown;
  webhook_id?: unknown;
  authorBot?: unknown;
  system?: unknown;
}

// Loop protection: any message sent by a webhook (including N-SYNC's own relayed messages),
// a bot or the platform system is never relayed again. No visible marker is needed.
export function isRelayLoopMessage(input: IncomingMessageFlags): boolean {
  const webhook = input.webhookId ?? input.webhook_id;
  if (webhook != null && webhook !== "" && webhook !== 0 && webhook !== "0" && webhook !== false) return true;
  const bot = input.authorBot;
  if (bot === true || bot === 1 || bot === "1") return true;
  return input.system === true || input.system === 1 || input.system === "1";
}

export function truncateText(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  if (maxLength === 1) return "…";
  let result = "";
  for (const char of Array.from(text)) {
    if (result.length + char.length + 1 > maxLength) break;
    result += char;
  }
  return `${result}…`;
}

export const PLATFORM_COLORS: Record<Platform, number> = {
  discord: 0x5865f2,
  fluxer: 0x4641d9,
  mooted: 0x2ec4b6,
};

export const EMBED_LIMITS = {
  authorName: 256,
  description: 4096,
  fieldName: 256,
  fieldValue: 1024,
  footerText: 2048,
  total: 6000,
} as const;

export interface RelayEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface RelayEmbedAuthor {
  name: string;
  icon_url?: string;
}

export interface RelayEmbed {
  color: number;
  author: RelayEmbedAuthor;
  description: string;
  fields?: RelayEmbedField[];
  image?: { url: string };
  footer?: { text: string };
  timestamp: string;
}

export interface RelayEmbedOptions {
  // Image to show in the embed. undefined uses the first image attachment; null shows no image.
  imageUrl?: string | null;
  // Extra lines (for example links for attachments that could not be copied) for the description end.
  extraLines?: string[];
  // Set false to leave out links for the attachments in the description.
  includeAttachmentLinks?: boolean;
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"]);

export function isImageAttachment(attachment: RelayAttachment): boolean {
  if (attachment.content_type) return attachment.content_type.toLowerCase().startsWith("image/");
  const name = (attachment.filename || attachment.url || "").split("?")[0];
  const dot = name.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

// Keep attachment file names safe for attachment:// embed URLs on Discord and Fluxer.
export function sanitizeAttachmentName(name: string, fallback = "file"): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return fallback;
  const sanitized = trimmed
    .replace(/[^\p{L}\p{N}\p{M}_.-]+/gu, "_")
    .replace(/^_+|_+$/g, "");
  return sanitized || fallback;
}

function isEmbedImageUrl(value: unknown): value is string {
  if (isHttpUrl(value)) return true;
  return typeof value === "string" && /^attachment:\/\/[\p{L}\p{N}\p{M}_.-]+$/u.test(value);
}

function quoteBlock(text: string, maxLength: number): string {
  const body = stripRelayTag((text ?? "").trim()).trim() || "(no text)";
  let out = "";
  for (const line of body.split(/\r?\n/)) {
    const piece = `> ${line}`;
    const addition = out ? `\n${piece}` : piece;
    if (out.length + addition.length <= maxLength) {
      out += addition;
      continue;
    }
    const room = maxLength - out.length - (out ? 1 : 0) - 2;
    if (out) {
      if (room > 1) out += `\n> ${truncateText(line, room)}`;
    } else {
      out = `> ${truncateText(line, Math.max(1, maxLength - 2))}`;
    }
    break;
  }
  return out.length <= maxLength ? out : out.slice(0, maxLength);
}

// Build the platform-neutral relay embed: author (with avatar), message text, a one-level reply
// quote field, attachment image and file links, and the hidden loop tag. No visible platform marker.
export function buildRelayEmbed(payload: RelayPayload, options: RelayEmbedOptions = {}): RelayEmbed {
  const authorName = truncateText(payload.author.name.trim() || "unknown", EMBED_LIMITS.authorName) || "unknown";
  const iconUrl = isHttpUrl(payload.author.avatar_url) ? payload.author.avatar_url.trim() : undefined;

  const attachments = payload.attachments ?? [];
  const firstImageIndex = attachments.findIndex(isImageAttachment);
  let imageUrl: string | undefined;
  if (options.imageUrl === null) {
    imageUrl = undefined;
  } else if (isEmbedImageUrl(options.imageUrl)) {
    imageUrl = options.imageUrl.trim();
  } else if (firstImageIndex >= 0 && isHttpUrl(attachments[firstImageIndex].url)) {
    imageUrl = attachments[firstImageIndex].url.trim();
  }
  const embeddedIndex = imageUrl ? firstImageIndex : -1;

  const linkLines: string[] = [];
  if (options.includeAttachmentLinks !== false) {
    attachments.forEach((attachment, index) => {
      if (index === embeddedIndex) return;
      if (!isHttpUrl(attachment.url)) return;
      const name = (attachment.filename || filenameFromUrl(attachment.url, "attachment")).replace(/[\[\]()]/g, "");
      linkLines.push(`[${truncateText(name || "attachment", 80)}](${attachment.url.trim()})`);
    });
  }
  const extras = (options.extraLines ?? []).map((line) => line.trim()).filter(Boolean);
  const suffix = [...new Set([...linkLines, ...extras])].join("\n");

  const tag = encodeRelayTag(payload.source, payload.source_message_id);
  const budget = Math.max(0, EMBED_LIMITS.description - tag.length);
  const body = stripRelayTag(payload.content ?? "").trim();
  let descriptionBody = body;
  let suffixText = suffix;
  if (suffixText.length > budget) suffixText = truncateText(suffixText, budget);
  const separatorLength = descriptionBody && suffixText ? 1 : 0;
  if (descriptionBody.length + suffixText.length + separatorLength > budget) {
    const roomForBody = budget - suffixText.length - (suffixText ? 1 : 0);
    if (!body || roomForBody >= 80) {
      descriptionBody = truncateText(descriptionBody, Math.max(0, roomForBody));
    } else {
      // The message text matters more than the link list. Keep the text and cut the links.
      descriptionBody = truncateText(descriptionBody, Math.max(0, budget - 1));
      const roomForSuffix = budget - descriptionBody.length - (suffixText ? 1 : 0);
      suffixText = roomForSuffix > 0 ? truncateText(suffixText, roomForSuffix) : "";
    }
  }
  let description = [descriptionBody, suffixText].filter(Boolean).join("\n");
  if (description.length > budget) description = truncateText(description, budget);
  description = `${description}${tag}`;

  const fields: RelayEmbedField[] = [];
  const reply = payload.reply_to;
  if (reply && (reply.author_name || reply.content !== undefined)) {
    const replyAuthor = (reply.author_name ?? "").trim() || "a message";
    const fieldName = truncateText(`↪ Replying to ${replyAuthor}`, EMBED_LIMITS.fieldName);
    fields.push({
      name: fieldName || "Reply",
      value: quoteBlock(reply.content ?? "", EMBED_LIMITS.fieldValue),
      inline: false,
    });
  }

  const createdAt = Date.parse(payload.created_at);
  const timestamp = Number.isNaN(createdAt) ? new Date().toISOString() : payload.created_at;

  return {
    color: PLATFORM_COLORS[payload.source] ?? 0x5865f2,
    author: { name: authorName, ...(iconUrl ? { icon_url: iconUrl } : {}) },
    description,
    ...(fields.length ? { fields } : {}),
    ...(imageUrl ? { image: { url: imageUrl } } : {}),
    timestamp,
  };
}

export const WEBHOOK_USERNAME_LIMIT = 80;

// Webhook usernames are 1-80 characters on Discord and Fluxer.
export function webhookUsername(name: string): string {
  const clean = (name ?? "").replace(/\s+/g, " ").trim() || "unknown";
  return truncateText(clean, WEBHOOK_USERNAME_LIMIT).slice(0, WEBHOOK_USERNAME_LIMIT) || "unknown";
}

// Remove relay decorations from a message text: the hidden tag, a leading quote block
// and the short origin marker line. Used so a one-level reply quote shows only the text.
export function stripRelayDecorations(text: string): string {
  const clean = stripRelayTag(text ?? "");
  const lines = clean.split(/\r?\n/);
  let start = 0;
  while (start < lines.length && /^\s*>\s?/.test(lines[start])) start++;
  let end = lines.length;
  while (end > start) {
    const line = lines[end - 1].trim();
    if (!line || /^-#\s*via\s+/i.test(line)) end--;
    else break;
  }
  return lines.slice(start, end).join("\n").trim();
}

// Draw a one-level reply quote as a markdown blockquote box: quoted author name and text.
export function buildReplyQuoteBlock(reply: RelayReply | null | undefined, maxLength = 600): string {
  if (!reply) return "";
  const author = (reply.author_name ?? "").replace(/\s+/g, " ").trim() || "a message";
  const body = stripRelayDecorations(reply.content ?? "") || "(no text)";
  const lines = [
    `> **${truncateText(author, 80)}**`,
    ...body.split(/\r?\n/).map((line) => (line.trim() ? `> ${line}` : ">")),
  ];
  const block = lines.join("\n");
  return block.length <= maxLength ? block : truncateText(block, maxLength);
}

// Split text into parts that fit maxLength (UTF-16 length). Break on a newline or space when
// possible and never split a surrogate pair. No text is dropped.
export function splitMessageText(text: string, maxLength: number): string[] {
  if (maxLength <= 0) return [text];
  if (text.length <= maxLength) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > maxLength) {
    let cut = 0;
    let lastBreak = -1;
    for (const char of Array.from(rest)) {
      const next = cut + char.length;
      if (next > maxLength) break;
      cut = next;
      if (char === "\n" || char === " ") lastBreak = cut;
    }
    if (cut === 0) cut = Array.from(rest)[0]?.length ?? 1;
    let end = cut;
    if (lastBreak > Math.floor(maxLength * 0.6)) end = lastBreak;
    const raw = rest.slice(0, end);
    const chunk = raw.replace(/\s+$/, "");
    const remainder = rest.slice(end).replace(/^\s+/, "");
    if (!chunk && !remainder) break;
    chunks.push(chunk || raw);
    rest = remainder;
  }
  if (rest) chunks.push(rest);
  return chunks.length ? chunks : [""];
}

export interface RelayWebhookOptions {
  maxLength: number;
  extraLines?: string[];
}

export interface RelayWebhookPart {
  content: string;
}

// Build the message content parts for a relayed webhook message. The first part starts with the
// one-level reply quote box. Every part ends with the hidden origin tag for loop protection.
// There is no visible platform marker.
export function buildRelayWebhookParts(payload: RelayPayload, options: RelayWebhookOptions): RelayWebhookPart[] {
  const maxLength = Math.max(200, Math.floor(options.maxLength));
  const tag = encodeRelayTag(payload.source, payload.source_message_id);
  const budget = Math.max(20, maxLength - tag.length);
  const body = stripRelayDecorations(payload.content ?? "");
  const extras = (options.extraLines ?? []).map((line) => line.trim()).filter(Boolean);
  const main = [body, ...extras].filter(Boolean).join("\n");

  const quote = buildReplyQuoteBlock(payload.reply_to, Math.min(600, Math.max(40, budget - 40)));
  const parts: string[] = [];
  if (quote) {
    const firstBudget = Math.max(20, budget - quote.length - 1);
    if (main) {
      const pieces = splitMessageText(main, firstBudget);
      parts.push(`${quote}\n${pieces[0]}`);
      for (const piece of pieces.slice(1)) parts.push(...splitMessageText(piece, budget));
    } else {
      parts.push(quote);
    }
  } else if (main) {
    parts.push(...splitMessageText(main, budget));
  }
  if (!parts.length) parts.push("");
  return parts.map((part) => ({ content: `${part}${tag}` }));
}

export interface WebhookRecord {
  id: string;
  token: string;
}

export interface WebhookStore {
  getWebhook(
    platform: Platform,
    guildId: string,
    channelId: string,
  ): { webhook_id: string; token: string } | undefined;
  saveWebhook(input: {
    platform: Platform;
    guildId: string;
    channelId: string;
    webhookId: string;
    token: string;
  }): void;
  deleteWebhook(platform: Platform, guildId: string, channelId: string): void;
}

export interface RelayOutgoingFile {
  name: string;
  data: Buffer;
  contentType?: string;
}

export interface WebhookSendRequest {
  username: string;
  avatarUrl?: string;
  content: string;
  files: RelayOutgoingFile[];
}

// A webhook could not be used (missing permission or creation failed before any part was sent).
// The caller should send the fallback embed so the message still arrives.
export class WebhookFallbackError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "WebhookFallbackError";
  }
}

export interface RelayWebhookSenderOptions<T> {
  platform: Platform;
  store: WebhookStore;
  create(guildId: string, channelId: string): Promise<{ record: WebhookRecord; target: T }>;
  load(record: WebhookRecord): T;
  send(target: T, request: WebhookSendRequest): Promise<{ id: string }>;
  isGone(error: unknown): boolean;
  isForbidden(error: unknown): boolean;
  notify(channelId: string): Promise<void>;
}

// Shared per-channel webhook cache and delivery. The webhook is created once per channel and
// saved in the database. A deleted webhook is created again on the next message.
export class RelayWebhookSender<T> {
  private readonly notified = new Set<string>();

  constructor(private readonly options: RelayWebhookSenderOptions<T>) {}

  // Send the short permission notice once in a channel for this run.
  async notifyMissingPermission(channelId: string): Promise<void> {
    if (this.notified.has(channelId)) return;
    this.notified.add(channelId);
    try {
      await this.options.notify(channelId);
    } catch (error) {
      this.notified.delete(channelId);
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[n-sync:${this.options.platform}] could not send the webhook permission notice: ${message}`);
    }
  }

  // Send the message as the origin sender through the channel webhook. Returns the id of the
  // first sent part. Throws WebhookFallbackError when no part was sent and the caller should
  // use the embed fallback.
  async deliver(
    payload: RelayPayload,
    guildId: string,
    channelId: string,
    files: RelayOutgoingFile[],
    options: { maxLength: number; extraLines?: string[] },
  ): Promise<string> {
    const o = this.options;
    const parts = buildRelayWebhookParts(payload, {
      maxLength: options.maxLength,
      ...(options.extraLines?.length ? { extraLines: options.extraLines } : {}),
    });
    const username = webhookUsername(payload.author.name);
    const avatarUrl = isHttpUrl(payload.author.avatar_url) ? payload.author.avatar_url.trim() : undefined;

    const createTarget = async (): Promise<T> => {
      try {
        const created = await o.create(guildId, channelId);
        o.store.saveWebhook({
          platform: o.platform,
          guildId,
          channelId,
          webhookId: created.record.id,
          token: created.record.token,
        });
        return created.target;
      } catch (error) {
        if (o.isForbidden(error)) {
          await this.notifyMissingPermission(channelId);
          throw new WebhookFallbackError("missing Manage Webhooks permission", error);
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new WebhookFallbackError(`webhook creation failed: ${message}`, error);
      }
    };

    let target: T | undefined;
    const stored = o.store.getWebhook(o.platform, guildId, channelId);
    if (stored) target = o.load({ id: stored.webhook_id, token: stored.token });
    if (target === undefined) target = await createTarget();

    let firstId = "";
    for (let index = 0; index < parts.length; index++) {
      const request: WebhookSendRequest = {
        username,
        ...(avatarUrl ? { avatarUrl } : {}),
        content: parts[index].content,
        files: index === 0 ? files : [],
      };
      for (let attempt = 0; ; attempt++) {
        try {
          const sent = await o.send(target, request);
          if (index === 0) firstId = sent.id;
          break;
        } catch (error) {
          if (o.isGone(error) && attempt === 0) {
            o.store.deleteWebhook(o.platform, guildId, channelId);
            target = await createTarget();
            continue;
          }
          if (o.isForbidden(error) && attempt === 0) {
            o.store.deleteWebhook(o.platform, guildId, channelId);
            await this.notifyMissingPermission(channelId);
            throw new WebhookFallbackError("webhook send forbidden", error);
          }
          if (index === 0) {
            const message = error instanceof Error ? error.message : String(error);
            throw new WebhookFallbackError(`webhook send failed: ${message}`, error);
          }
          throw error;
        }
      }
    }
    return firstId;
  }
}

export function formatRelayedContent(payload: RelayPayload, extraLines: string[] = []): string {
  const author = payload.author.name.trim() || "unknown";
  const body = stripRelayTag(payload.content ?? "").trim();
  const label = PLATFORM_LABELS[payload.source];
  let text = body ? `[${label}] ${author}: ${body}` : `[${label}] ${author}`;
  const extras = extraLines.map((line) => line.trim()).filter(Boolean);
  if (extras.length) text += `${body ? "\n" : ":\n"}${extras.join("\n")}`;
  return text;
}

export function truncateRelayedContent(
  text: string,
  maxLength: number,
  source: Platform,
  messageId: string,
): string {
  const tag = encodeRelayTag(source, messageId);
  const body = stripRelayTag(text);
  const budget = Math.max(0, maxLength - tag.length);
  let fitted = body;
  if (fitted.length > budget) {
    fitted = budget <= 1 ? "" : `${fitted.slice(0, budget - 1)}…`;
  }
  return `${fitted}${tag}`;
}

export function messageKey(source: Platform, id: string | number): string {
  return `${source}:${String(id)}`;
}

export class RecentCache<T = true> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private readonly maxEntries = 1000,
    private readonly ttlMs = 10 * 60 * 1000,
    private readonly now: () => number = Date.now,
  ) {}

  private prune(): void {
    const time = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= time) this.entries.delete(key);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  set(key: string, value: T): void {
    this.prune();
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
    this.prune();
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  get size(): number {
    this.prune();
    return this.entries.size;
  }
}

export function resolveReplyTarget(
  reply: RelayReply | null,
  target: Platform,
  originToLocal: RecentCache<string>,
): string | undefined {
  if (!reply) return undefined;
  if (reply.source === target) return reply.message_id;
  return originToLocal.get(messageKey(reply.source, reply.message_id));
}

// Pick the paired channels to relay to. Never relay back to the origin server or channel.
export function planRelayTargets(payload: RelayPayload, paired: ChannelTarget[]): ChannelTarget[] {
  const seen = new Set<string>();
  const targets: ChannelTarget[] = [];
  for (const target of paired) {
    if (target.platform === payload.source && target.guild_id === payload.source_guild_id) continue;
    if (target.platform === payload.source && target.channel_id === payload.source_channel_id) continue;
    const key = `${target.platform}:${target.guild_id}:${target.channel_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(target);
  }
  return targets;
}

export function parseEnabledPlatforms(value: string | undefined = process.env.ENABLED_PLATFORMS): Set<Platform> {
  const parts = (value ?? "")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.length) return new Set(PLATFORMS);
  const result = new Set<Platform>();
  const unknown: string[] = [];
  for (const part of parts) {
    if (isPlatform(part)) result.add(part);
    else unknown.push(part);
  }
  if (unknown.length) console.warn(`[n-sync] ignoring unknown platforms: ${unknown.join(", ")}`);
  return result;
}

export interface RelayTarget {
  platform: Platform;
  url: string;
}

const RELAY_URL_ENV: Record<Platform, string> = {
  discord: "DISCORD_RELAY_URL",
  fluxer: "FLUXER_RELAY_URL",
  mooted: "MOOTED_RELAY_URL",
};

export function relayTargets(options: {
  platform: Platform;
  enabled: Set<Platform>;
  env?: NodeJS.ProcessEnv;
}): RelayTarget[] {
  const env = options.env ?? process.env;
  const targets: RelayTarget[] = [];
  for (const platform of PLATFORMS) {
    if (platform === options.platform) continue;
    if (!options.enabled.has(platform)) continue;
    const url = env[RELAY_URL_ENV[platform]]?.trim() || DEFAULT_RELAY_URLS[platform];
    targets.push({ platform, url });
  }
  return targets;
}

export function parseRetryAfter(value: string | null | undefined, fallbackMs = 500): number {
  if (!value) return fallbackMs;
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) return Math.min(Math.max(0, date - Date.now()), 30_000);
  return fallbackMs;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RelayDispatcherOptions {
  targets: RelayTarget[];
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  timeoutMs?: number;
}

export class RelayDispatcher {
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;
  private readonly timeoutMs: number;
  private readonly urls = new Map<Platform, string>();

  constructor(private readonly options: RelayDispatcherOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxAttempts = options.maxAttempts ?? 3;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    for (const target of options.targets) this.urls.set(target.platform, target.url);
  }

  // Send one relay request per destination channel. Destinations on this platform are skipped.
  async dispatch(payload: RelayPayload, destinations: RelayDestination[]): Promise<void> {
    const remote = destinations.filter((dest) => dest.platform !== payload.source);
    await Promise.all(remote.map((dest) => this.deliver(dest, payload)));
  }

  private async deliver(destination: RelayDestination, payload: RelayPayload): Promise<void> {
    const url = this.urls.get(destination.platform);
    if (!url) return;
    const body: RelayPayload = {
      ...payload,
      target_guild_id: destination.guild_id,
      target_channel_id: destination.channel_id,
    };
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const response = await this.fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (response.ok) return;

        const retryable = response.status === 429 || response.status >= 500;
        if (retryable && attempt < this.maxAttempts) {
          const delay = parseRetryAfter(response.headers.get("retry-after"), 250 * 2 ** (attempt - 1));
          await this.sleep(delay);
          continue;
        }
        console.error(`[n-sync] relay to ${destination.platform} failed: HTTP ${response.status}`);
        return;
      } catch (error) {
        if (attempt < this.maxAttempts) {
          await this.sleep(250 * 2 ** (attempt - 1));
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[n-sync] relay to ${destination.platform} failed: ${message}`);
        return;
      }
    }
  }
}

export interface RelayReceiverOptions {
  platform: Platform;
  send: (payload: RelayPayload) => Promise<void>;
  // Check that the destination channel is still paired with the source channel.
  verify?: (payload: RelayPayload) => Promise<boolean> | boolean;
  seen?: RecentCache<true>;
}

export class RelayReceiver {
  private readonly seen: RecentCache<true>;
  private readonly platform: Platform;
  private readonly send: (payload: RelayPayload) => Promise<void>;
  private readonly verify?: (payload: RelayPayload) => Promise<boolean> | boolean;

  constructor(options: RelayReceiverOptions) {
    this.platform = options.platform;
    this.send = options.send;
    this.verify = options.verify;
    this.seen = options.seen ?? new RecentCache<true>();
  }

  async handle(payload: RelayPayload): Promise<{ duplicate: boolean }> {
    // Loop protection: never accept a payload that came from this platform.
    if (payload.source === this.platform) return { duplicate: true };

    const targetKey = payload.target_guild_id && payload.target_channel_id
      ? `${payload.target_guild_id}:${payload.target_channel_id}`
      : "";
    const key = `${messageKey(payload.source, payload.source_message_id)}:${targetKey}`;
    if (this.seen.has(key)) return { duplicate: true };

    if (this.verify) {
      let ok = false;
      try {
        ok = await this.verify(payload);
      } catch {
        ok = false;
      }
      if (!ok) return { duplicate: true };
    }

    this.seen.set(key, true);
    try {
      await this.send(payload);
    } catch (error) {
      this.seen.delete(key);
      throw error;
    }
    return { duplicate: false };
  }
}

export interface RelayServerOptions {
  platform: Platform;
  receiver: RelayReceiver;
  health?: () => Record<string, unknown>;
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createRelayServer(options: RelayServerOptions): Server {
  return http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(req, res);
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const sendJson = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(200, { ok: true, service: options.platform, ...(options.health?.() ?? {}) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/relay") {
      try {
        const raw = await readBody(req, 1024 * 1024);
        let json: unknown;
        try {
          json = JSON.parse(raw);
        } catch {
          sendJson(400, { ok: false, error: "invalid json" });
          return;
        }
        const payload = parseRelayPayload(json);
        if (!payload) {
          sendJson(400, { ok: false, error: "invalid relay payload" });
          return;
        }
        if (!payload.target_channel_id || !payload.target_guild_id) {
          sendJson(400, { ok: false, error: "missing target channel" });
          return;
        }
        const result = await options.receiver.handle(payload);
        sendJson(200, { ok: true, duplicate: result.duplicate });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendJson(500, { ok: false, error: message });
      }
      return;
    }

    sendJson(404, { ok: false, error: "not found" });
  }
}

export function listen(server: Server, port: number, host = "0.0.0.0"): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
}

export async function downloadAttachment(
  url: string,
  maxBytes = 25 * 1024 * 1024,
): Promise<{ data: Buffer; contentType: string | null }> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`attachment download failed: HTTP ${response.status}`);
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > maxBytes) throw new Error("attachment too large");
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) throw new Error("attachment too large");
  return { data: buffer, contentType: response.headers.get("content-type") };
}

export function filenameFromUrl(url: string, fallback = "attachment"): string {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? "");
    return name || fallback;
  } catch {
    return fallback;
  }
}
