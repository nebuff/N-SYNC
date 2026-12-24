import WebSocket from "ws";
import {
  createRelayServer,
  decodeRelayTag,
  decodeRelayTagFromEmbeds,
  downloadAttachment,
  filenameFromUrl,
  isHttpUrl,
  isImageAttachment,
  listen,
  messageKey,
  parseEnabledPlatforms,
  parseMessageKey,
  parseRetryAfter,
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
import type {
  Platform,
  RelayAttachment,
  RelayDestination,
  RelayOutgoingFile,
  RelayPayload,
  RelayReply,
} from "./core.js";
import { executeCommand, parsePrefixInput } from "./commands.js";
import { buildFluxerRelayEmbed, fluxerAvatarUrl } from "./embed.js";
import { FluxerWebhookClient } from "./webhook.js";
import type { CommandChannel, CommandContext, CommandInput } from "./commands.js";
import {
  canManageFluxer,
  canManageWebhooksFluxer,
  canViewAndSendFluxer,
  computeFluxerChannelPermissions,
  computeFluxerGuildPermissions,
} from "./permissions.js";
import type { FluxerOverwriteLike, FluxerRoleLike } from "./permissions.js";
import { Store } from "./store.js";
import type { ChannelSyncInput } from "./store.js";

const platform: Platform = "fluxer";
const FLUXER_MAX_LENGTH = 4000;
const PREFIX = "!";

const enabledPlatforms = parseEnabledPlatforms();
const enabled = enabledPlatforms.has(platform);
const token = process.env.FLUXER_BOT_TOKEN?.trim() ?? "";
const port = Number(process.env.FLUXER_PORT ?? 3002);

const store = Store.open(process.env.DB_PATH?.trim() || "/data/n-sync.db");

const seenIncoming = new RecentCache<true>();
const originToLocal = new RecentCache<string>(5000);
const localToOrigin = new RecentCache<string>(5000);

const dispatcher = new RelayDispatcher({
  targets: relayTargets({ platform, enabled: enabledPlatforms }),
});

interface FluxerEndpoints {
  apiPublic: string;
  gateway: string;
  media: string;
  staticCdn: string;
}

const DEFAULT_FLUXER_MEDIA = "https://fluxerusercontent.com";
const DEFAULT_FLUXER_STATIC_CDN = "https://fluxerstatic.com";

let endpoints: FluxerEndpoints | null = null;

async function resolveEndpoints(): Promise<FluxerEndpoints> {
  const apiOverride = process.env.FLUXER_API_URL?.trim().replace(/\/+$/, "") || "";
  const gatewayOverride = process.env.FLUXER_GATEWAY_URL?.trim() || "";
  const mediaOverride = process.env.FLUXER_MEDIA_URL?.trim().replace(/\/+$/, "") || "";
  const staticCdnOverride = process.env.FLUXER_STATIC_CDN_URL?.trim().replace(/\/+$/, "") || "";
  if (apiOverride && gatewayOverride) {
    return {
      apiPublic: apiOverride,
      gateway: gatewayOverride,
      media: mediaOverride || DEFAULT_FLUXER_MEDIA,
      staticCdn: staticCdnOverride || DEFAULT_FLUXER_STATIC_CDN,
    };
  }

  const origin = (process.env.FLUXER_INSTANCE_URL?.trim() || "https://fluxer.app").replace(/\/+$/, "");
  const response = await fetch(`${origin}/.well-known/fluxer`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Fluxer discovery failed: HTTP ${response.status}`);
  const document = (await response.json()) as {
    endpoints?: { api_public?: string; gateway?: string; media?: string; static_cdn?: string };
  };
  const apiPublic = apiOverride || document.endpoints?.api_public?.replace(/\/+$/, "") || "";
  const gateway = gatewayOverride || document.endpoints?.gateway || "";
  if (!apiPublic || !gateway) throw new Error("Fluxer discovery document is missing endpoint URLs");
  const media = mediaOverride || document.endpoints?.media?.replace(/\/+$/, "") || DEFAULT_FLUXER_MEDIA;
  const staticCdn = staticCdnOverride || document.endpoints?.static_cdn?.replace(/\/+$/, "") || DEFAULT_FLUXER_STATIC_CDN;
  return { apiPublic, gateway, media, staticCdn };
}

async function fluxerFetch(url: string, init: RequestInit = {}, maxAttempts = 3): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bot ${token}`,
        ...(init.headers as Record<string, string> | undefined),
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status !== 429 || attempt >= maxAttempts) return response;

    let retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), 500);
    try {
      const body = (await response.clone().json()) as { retry_after?: number };
      if (typeof body.retry_after === "number" && body.retry_after >= 0) {
        retryAfterMs = Math.min(body.retry_after * 1000, 30_000);
      }
    } catch {
      // Keep the Retry-After header value.
    }
    await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
  }
}

async function fluxerApi(path: string, init: RequestInit = {}): Promise<Response> {
  if (!endpoints) throw new Error("fluxer endpoints are not resolved yet");
  return fluxerFetch(`${endpoints.apiPublic}${path}`, init);
}

async function fluxerJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fluxerApi(path, init);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Fluxer API ${path} failed: HTTP ${response.status} ${text.slice(0, 200)}`);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

interface FluxerChannel {
  id?: string;
  guild_id?: string;
  name?: string;
  type?: number;
  permission_overwrites?: FluxerOverwriteLike[];
}

interface FluxerGuildState {
  id: string;
  name: string;
  owner_id: string;
  roles: FluxerRoleLike[];
  channels: Map<string, FluxerChannel>;
}

const guilds = new Map<string, FluxerGuildState>();
// channelId -> can the bot manage webhooks in this channel (from the last channel sync)
const webhookAllowed = new Map<string, boolean>();
let webhookClient: FluxerWebhookClient | null = null;
let botUserId = "";

async function syncGuild(guildId: string): Promise<void> {
  if (!endpoints) return;
  const state = guilds.get(guildId);
  const serverName = state?.name ?? store.getServer(platform, guildId)?.name ?? "";
  let botRoleIds: string[] = [];
  try {
    const me = await fluxerJson<{ roles?: string[] }>(
      `/v1/guilds/${encodeURIComponent(guildId)}/members/@me`,
    );
    botRoleIds = me.roles ?? [];
  } catch (error) {
    console.warn(
      `[n-sync:fluxer] could not read bot member for ${guildId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let channels: FluxerChannel[] = [];
  try {
    channels = await fluxerJson<FluxerChannel[]>(`/v1/guilds/${encodeURIComponent(guildId)}/channels`);
  } catch (error) {
    console.warn(
      `[n-sync:fluxer] could not list channels for ${guildId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    channels = state ? [...state.channels.values()] : [];
  }

  if (!state && channels.length === 0) return;
  const roles = state?.roles ?? [];
  const ownerId = state?.owner_id ?? "";
  const synced: ChannelSyncInput[] = [];
  for (const channel of channels) {
    if (!channel.id) continue;
    const type = Number(channel.type ?? 0);
    if (type !== 0 && type !== 5) continue;
    const bits = computeFluxerChannelPermissions({
      guildId,
      ownerId,
      userId: botUserId,
      roles,
      memberRoleIds: botRoleIds,
      overwrites: channel.permission_overwrites,
      channelType: type,
    });
    const rights = canViewAndSendFluxer(bits);
    webhookAllowed.set(String(channel.id), canManageWebhooksFluxer(bits));
    synced.push({
      channel_id: String(channel.id),
      name: channel.name ?? "",
      can_view: rights.canView,
      can_send: rights.canSend,
    });
    state?.channels.set(String(channel.id), channel);
  }
  if (state) {
    for (const channel of channels) {
      if (channel.id && (Number(channel.type ?? 0) === 0 || Number(channel.type ?? 0) === 5)) {
        state.channels.set(String(channel.id), channel);
      }
    }
  }
  store.syncChannels({ platform, guildId, guildName: serverName, channels: synced });
}

function recordRelayIds(payload: RelayPayload, targetChannelId: string, sentId: string): void {
  const originKey = messageKey(payload.source, payload.source_message_id);
  originToLocal.set(`${targetChannelId}:${originKey}`, sentId);
  localToOrigin.set(`${targetChannelId}:${sentId}`, originKey);
}

function safeFluxerFileName(name: string | undefined, fallback = "file"): string {
  const clean = (name ?? "").replace(/[\\/\0]/g, "_").trim();
  return clean.slice(0, 100) || fallback;
}

async function sendRelayedWebhook(
  payload: RelayPayload,
  targetGuildId: string,
  targetChannelId: string,
): Promise<string> {
  if (!webhookClient) throw new Error("fluxer webhook client is not ready");
  const files: RelayOutgoingFile[] = [];
  const extraLines: string[] = [];
  for (const attachment of payload.attachments) {
    try {
      const file = await downloadAttachment(attachment.url);
      const originalName = attachment.filename || filenameFromUrl(attachment.url);
      const contentType = attachment.content_type || file.contentType || undefined;
      files.push({
        name: safeFluxerFileName(originalName),
        data: file.data,
        ...(contentType ? { contentType } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[n-sync:fluxer] could not copy attachment, sending link instead: ${message}`);
      extraLines.push(attachment.url);
    }
  }
  return webhookClient.deliver(payload, targetGuildId, targetChannelId, files, {
    maxLength: FLUXER_MAX_LENGTH,
    ...(extraLines.length ? { extraLines } : {}),
  });
}

// Fallback when the bot lacks Manage Webhooks or webhook creation fails: relay as an embed.
async function sendRelayedEmbed(payload: RelayPayload): Promise<string> {
  if (!endpoints) throw new Error("fluxer endpoints are not resolved yet");
  const targetChannelId = payload.target_channel_id;
  if (!targetChannelId) throw new Error("relay payload has no target channel");

  const downloaded: { blob: Blob; name: string; contentType: string | null }[] = [];
  const extraLines: string[] = [];
  let uploadedImageName: string | undefined;
  let imageCandidateUsed = false;
  for (const attachment of payload.attachments) {
    const isImage = isImageAttachment(attachment);
    const isEmbeddedImage = isImage && !imageCandidateUsed;
    if (isImage) imageCandidateUsed = true;
    try {
      const file = await downloadAttachment(attachment.url);
      const originalName = attachment.filename || filenameFromUrl(attachment.url);
      const name = isEmbeddedImage ? sanitizeAttachmentName(originalName, "image") : originalName;
      const contentType = attachment.content_type || file.contentType || "application/octet-stream";
      downloaded.push({ blob: new Blob([new Uint8Array(file.data)], { type: contentType }), name, contentType });
      if (isEmbeddedImage) uploadedImageName = name;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[n-sync:fluxer] could not copy attachment, sending link instead: ${message}`);
      extraLines.push(attachment.url);
    }
  }

  let replyTarget: string | undefined;
  if (payload.reply_to) {
    const originKey = messageKey(payload.reply_to.source, payload.reply_to.message_id);
    replyTarget = originToLocal.get(`${targetChannelId}:${originKey}`);
  }

  const embed = buildFluxerRelayEmbed(payload, {
    ...(uploadedImageName ? { uploadedImageName } : {}),
    ...(extraLines.length ? { extraLines } : {}),
  });

  const body: Record<string, unknown> = {
    embeds: [embed],
    allowed_mentions: { parse: [] },
    ...(replyTarget ? { message_reference: { message_id: replyTarget } } : {}),
  };

  const url = `${endpoints.apiPublic}/v1/channels/${encodeURIComponent(targetChannelId)}/messages`;
  let response: Response;
  if (downloaded.length) {
    const form = new FormData();
    downloaded.forEach((file, index) => {
      form.append(`files[${index}]`, file.blob, file.name);
    });
    const meta = {
      ...body,
      attachments: downloaded.map((file, index) => ({
        id: index,
        filename: file.name,
        content_type: file.contentType ?? "application/octet-stream",
      })),
    };
    form.append("payload_json", JSON.stringify(meta));
    response = await fluxerFetch(url, { method: "POST", body: form });
  } else {
    response = await fluxerFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Fluxer send failed: HTTP ${response.status} ${text.slice(0, 300)}`);
  }

  const sent = (await response.json()) as { id?: string };
  if (!sent.id) throw new Error("Fluxer send returned no message id");
  return String(sent.id);
}

async function sendRelayedMessage(payload: RelayPayload): Promise<void> {
  if (!enabled) throw new Error("fluxer service is disabled");
  if (!endpoints) throw new Error("fluxer endpoints are not resolved yet");

  const targetChannelId = payload.target_channel_id;
  const targetGuildId = payload.target_guild_id;
  if (!targetChannelId || !targetGuildId) throw new Error("relay payload has no target channel");

  const stored = store.getChannel(platform, targetGuildId, targetChannelId);
  if (stored && (!stored.can_view || !stored.can_send)) {
    console.warn(`[n-sync:fluxer] no view or send permission in channel ${targetChannelId}`);
    return;
  }

  let sentId: string | undefined;
  if (webhookClient && webhookAllowed.get(targetChannelId) !== false) {
    try {
      sentId = await sendRelayedWebhook(payload, targetGuildId, targetChannelId);
    } catch (error) {
      if (!(error instanceof WebhookFallbackError)) throw error;
      console.warn(`[n-sync:fluxer] webhook relay failed, falling back to embed: ${error.message}`);
    }
  } else if (webhookClient) {
    // Tell the channel once, then use the embed fallback so messages still arrive.
    await webhookClient.notifyMissingPermission(targetChannelId);
  }

  if (!sentId) sentId = await sendRelayedEmbed(payload);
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
      console.error(`[n-sync:fluxer] local relay failed: ${message}`);
    }
  });
  await Promise.all([...localSends, dispatcher.dispatch(payload, remote)]);
}

interface FluxerEmbedLike {
  description?: string | null;
  author?: { name?: string | null; icon_url?: string | null } | null;
  footer?: { text?: string | null } | null;
  fields?: { value?: string | null }[] | null;
}

interface FluxerMessage {
  id?: string;
  channel_id?: string;
  guild_id?: string;
  type?: number;
  webhook_id?: string;
  content?: string;
  author?: {
    id?: string;
    username?: string;
    global_name?: string | null;
    avatar?: string | null;
    bot?: boolean;
    system?: boolean;
  };
  member?: { roles?: string[]; nick?: string | null };
  embeds?: FluxerEmbedLike[];
  attachments?: { url?: string; filename?: string; content_type?: string }[];
  message_reference?: { message_id?: string };
}

function fluxerAuthorName(message: FluxerMessage): string {
  const author = message.author ?? {};
  return message.member?.nick || author.global_name || author.username || "unknown";
}

function fluxerAuthorAvatar(message: FluxerMessage): string {
  const author = message.author ?? {};
  return fluxerAvatarUrl(String(author.id ?? "unknown"), author.avatar ?? null, endpoints ?? {});
}

interface ReplyQuote {
  author_name?: string;
  author_avatar_url?: string;
  content?: string;
}

function quoteFromFluxerMessage(target: FluxerMessage): ReplyQuote {
  // Relayed webhook messages carry the real sender in the webhook author name/avatar.
  const isWebhook = Boolean(target.webhook_id);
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
  const text = stripRelayDecorations(target.content ?? "");
  const avatar = fluxerAuthorAvatar(target);
  return {
    author_name: fluxerAuthorName(target),
    ...(isHttpUrl(avatar) ? { author_avatar_url: avatar } : {}),
    ...(text ? { content: text } : {}),
  };
}

async function fetchFluxerReplyQuote(channelId: string, messageId: string): Promise<ReplyQuote | null> {
  try {
    const target = await fluxerJson<FluxerMessage>(
      `/v1/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
    );
    return quoteFromFluxerMessage(target);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    console.warn(`[n-sync:fluxer] could not read the replied-to message: ${text}`);
    return null;
  }
}

async function replyToMessage(channelId: string, messageId: string, content: string): Promise<void> {
  const response = await fluxerApi(`/v1/channels/${encodeURIComponent(channelId)}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      content: content.slice(0, FLUXER_MAX_LENGTH),
      allowed_mentions: { parse: [] },
      message_reference: { message_id: messageId },
    }),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Fluxer reply failed: HTTP ${response.status} ${text.slice(0, 200)}`);
  }
}

async function ensureGuildState(guildId: string): Promise<FluxerGuildState | undefined> {
  const existing = guilds.get(guildId);
  if (existing) return existing;
  try {
    const guild = await fluxerJson<{
      id?: string;
      name?: string;
      owner_id?: string;
      roles?: FluxerRoleLike[];
      channels?: FluxerChannel[];
    }>(`/v1/guilds/${encodeURIComponent(guildId)}`);
    const state: FluxerGuildState = {
      id: guildId,
      name: guild.name ?? "",
      owner_id: guild.owner_id ?? "",
      roles: guild.roles ?? [],
      channels: new Map(),
    };
    for (const channel of guild.channels ?? []) {
      if (channel.id) state.channels.set(String(channel.id), channel);
    }
    guilds.set(guildId, state);
    return state;
  } catch (error) {
    console.warn(
      `[n-sync:fluxer] could not load guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

async function handlePrefixCommand(
  message: FluxerMessage,
  guildId: string,
  channelId: string,
  messageId: string,
  input: CommandInput,
): Promise<void> {
  const authorId = String(message.author?.id ?? "");
  const state = await ensureGuildState(guildId);
  const memberRoleIds = message.member?.roles ?? [];
  const permissionBits = computeFluxerGuildPermissions({
    guildId,
    ownerId: state?.owner_id,
    userId: authorId,
    roles: state?.roles ?? [],
    memberRoleIds,
  });
  const canManage = canManageFluxer(permissionBits);

  const resolveLocalChannel = async (query?: string): Promise<CommandChannel | null> => {
    let queryId = "";
    let queryName = "";
    if (query) {
      const mention = query.match(/^<#(\d+)>$/);
      if (mention) queryId = mention[1];
      else if (/^\d+$/.test(query)) queryId = query;
      else queryName = query.replace(/^#+/, "").trim().toLowerCase();
    } else {
      queryId = channelId;
    }

    const find = (): CommandChannel | null => {
      const channels = store.getChannelsForGuild(platform, guildId);
      for (const channel of channels) {
        if (queryId && channel.channel_id === queryId) return { channelId: channel.channel_id, name: channel.name };
        if (queryName && channel.name.toLowerCase() === queryName) {
          return { channelId: channel.channel_id, name: channel.name };
        }
      }
      return null;
    };

    let found = find();
    if (!found) {
      await syncGuild(guildId).catch(() => undefined);
      found = find();
    }
    if (found) return found;
    const stateChannel = state?.channels.get(queryId);
    if (stateChannel?.id && stateChannel.name) {
      return { channelId: String(stateChannel.id), name: stateChannel.name };
    }
    return null;
  };

  const ctx: CommandContext = {
    platform,
    guildId,
    guildName: state?.name ?? store.getServer(platform, guildId)?.name ?? "",
    channelId,
    userId: authorId,
    canManage,
    refreshChannels: () => syncGuild(guildId),
    resolveLocalChannel,
  };

  try {
    const text = await executeCommand(store, ctx, input);
    await replyToMessage(channelId, messageId, text);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    console.error(`[n-sync:fluxer] command failed: ${text}`);
    await replyToMessage(channelId, messageId, "Something went wrong. Try again.").catch(() => undefined);
  }
}

async function handleMessageCreate(data: unknown): Promise<void> {
  try {
    const message = data as FluxerMessage;
    if (!message || typeof message !== "object") return;
    if (!message.guild_id) return;
    const guildId = String(message.guild_id);
    const channelId = String(message.channel_id ?? "");
    const id = String(message.id ?? "");
    if (!channelId || !id) return;

    const author = message.author ?? {};
    if (author.bot || author.system) return;
    if (message.webhook_id) return;

    const type = Number(message.type ?? 0);
    // 0 = DEFAULT, 19 = REPLY. Ignore system and other special messages.
    if (type !== 0 && type !== 19) return;

    const rawContent = message.content ?? "";
    // Loop protection: tagged messages and tagged embeds were relayed by N-SYNC. Never relay them again.
    if (decodeRelayTag(rawContent) || decodeRelayTagFromEmbeds(message.embeds)) return;

    const command = parsePrefixInput(rawContent, PREFIX);
    if (command) {
      void handlePrefixCommand(message, guildId, channelId, id, command);
      return;
    }

    const content = stripRelayTag(rawContent).trim();
    const attachments: RelayAttachment[] = (message.attachments ?? [])
      .filter((attachment) => typeof attachment?.url === "string" && attachment.url)
      .map((attachment) => ({
        url: attachment.url as string,
        ...(attachment.filename ? { filename: attachment.filename } : {}),
        ...(attachment.content_type ? { content_type: attachment.content_type } : {}),
      }));
    if (!content && !attachments.length) return;

    const key = messageKey(platform, id);
    if (seenIncoming.has(key)) return;
    seenIncoming.set(key, true);

    let replyTo: RelayReply | null = null;
    const referencedId = message.message_reference?.message_id;
    if (referencedId) {
      const originKey = localToOrigin.get(`${channelId}:${referencedId}`);
      const base = (originKey ? parseMessageKey(originKey) : null) ?? {
        source: platform,
        message_id: String(referencedId),
      };
      const quote = await fetchFluxerReplyQuote(channelId, String(referencedId));
      replyTo = { ...base, ...(quote ?? {}) };
    }

    const avatarUrl = fluxerAuthorAvatar(message);
    const payload: RelayPayload = {
      source: platform,
      source_guild_id: guildId,
      source_message_id: id,
      source_channel_id: channelId,
      author: {
        id: String(author.id ?? "unknown"),
        name: fluxerAuthorName(message),
        ...(isHttpUrl(avatarUrl) ? { avatar_url: avatarUrl } : {}),
      },
      content,
      attachments,
      reply_to: replyTo,
      created_at: new Date().toISOString(),
    };

    void relayPayload(payload).catch((error) => {
      console.error(`[n-sync:fluxer] relay failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[n-sync:fluxer] failed to handle message: ${message}`);
  }
}

interface GatewayPayload {
  op?: number;
  d?: unknown;
  s?: number | null;
  t?: string;
}

interface FluxerGuildReady {
  id?: string;
  unavailable?: boolean;
  visiting?: boolean;
  properties?: { id?: string; name?: string; owner_id?: string };
  roles?: FluxerRoleLike[];
  channels?: FluxerChannel[];
}

const pendingSyncs = new Map<string, NodeJS.Timeout>();
function scheduleGuildSync(guildId: string, delayMs = 1000): void {
  if (pendingSyncs.has(guildId)) return;
  const timer = setTimeout(() => {
    pendingSyncs.delete(guildId);
    void syncGuild(guildId).catch((error) => {
      console.warn(`[n-sync:fluxer] channel sync failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, delayMs);
  pendingSyncs.set(guildId, timer);
}

async function handleGuildCreate(data: unknown): Promise<void> {
  const guild = data as FluxerGuildReady;
  if (!guild?.id) return;
  const guildId = String(guild.id);
  if (guild.unavailable) return;
  const previous = guilds.get(guildId);
  const state: FluxerGuildState = {
    id: guildId,
    name: guild.properties?.name ?? previous?.name ?? "",
    owner_id: guild.properties?.owner_id ?? previous?.owner_id ?? "",
    roles: guild.roles ?? previous?.roles ?? [],
    channels: new Map(),
  };
  for (const channel of guild.channels ?? []) {
    if (channel.id) state.channels.set(String(channel.id), channel);
  }
  guilds.set(guildId, state);
  await syncGuild(guildId).catch((error) => {
    console.warn(`[n-sync:fluxer] channel sync failed for ${guildId}: ${error instanceof Error ? error.message : String(error)}`);
  });
}

function handleDispatch(type: string | undefined, data: unknown): void {
  switch (type) {
    case "READY": {
      const ready = data as { session_id?: string; user?: { id?: string; username?: string } };
      if (ready?.user?.id) botUserId = String(ready.user.id);
      console.log(`[n-sync:fluxer] logged in as ${ready?.user?.username ?? "unknown"}`);
      break;
    }
    case "GUILD_CREATE":
    case "GUILD_SYNC": {
      void handleGuildCreate(data);
      break;
    }
    case "GUILD_UPDATE": {
      const guild = data as FluxerGuildReady;
      const guildId = String(guild?.id ?? "");
      if (!guildId) break;
      const state = guilds.get(guildId);
      if (state) {
        if (guild.properties?.name) state.name = guild.properties.name;
        if (guild.properties?.owner_id) state.owner_id = guild.properties.owner_id;
      }
      scheduleGuildSync(guildId);
      break;
    }
    case "GUILD_DELETE": {
      const guild = data as FluxerGuildReady;
      if (!guild?.id || guild.unavailable) break;
      const guildId = String(guild.id);
      guilds.delete(guildId);
      try {
        store.removeServer(platform, guildId);
      } catch {
        // Ignore.
      }
      break;
    }
    case "CHANNEL_CREATE":
    case "CHANNEL_UPDATE":
    case "CHANNEL_DELETE": {
      const channel = data as FluxerChannel;
      const guildId = String(channel?.guild_id ?? (guilds.size === 1 ? [...guilds.keys()][0] : ""));
      if (guildId) scheduleGuildSync(guildId);
      break;
    }
    case "MESSAGE_CREATE": {
      void handleMessageCreate(data);
      break;
    }
    default:
      break;
  }
}

class FluxerGateway {
  private socket: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private intervalMs = 41_250;
  private sequence: number | null = null;
  private sessionId: string | null = null;
  private awaitingAck = false;
  private stopped = false;
  private reconnectDelay = 2_000;

  constructor(private readonly gatewayUrl: string) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    if (this.socket) {
      try {
        this.socket.close(1000, "shutdown");
      } catch {
        // Ignore close errors.
      }
      this.socket = null;
    }
  }

  private connect(): void {
    if (this.stopped) return;
    let url: URL;
    try {
      url = new URL(this.gatewayUrl);
    } catch {
      console.error("[n-sync:fluxer] invalid gateway URL");
      return;
    }
    url.searchParams.set("v", "1");
    url.searchParams.set("encoding", "json");

    const socket = new WebSocket(url.toString());
    this.socket = socket;
    this.awaitingAck = false;

    socket.on("open", () => {
      this.reconnectDelay = 2_000;
    });

    socket.on("message", (raw) => {
      let payload: GatewayPayload;
      try {
        payload = JSON.parse(raw.toString()) as GatewayPayload;
      } catch {
        return;
      }
      this.onPayload(payload);
    });

    socket.on("close", (code) => {
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      this.socket = null;
      if (code === 4004) {
        console.error("[n-sync:fluxer] gateway closed: invalid token (4004). Not reconnecting.");
        this.stopped = true;
        return;
      }
      if (this.stopped) return;
      console.warn(`[n-sync:fluxer] gateway closed (${code}), reconnecting`);
      this.scheduleReconnect();
    });

    socket.on("error", (error) => {
      console.error(`[n-sync:fluxer] gateway error: ${error.message}`);
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private send(payload: unknown): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify(payload));
  }

  private sendHeartbeat(): void {
    this.send({ op: 1, d: this.sequence });
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.awaitingAck) {
        // No ACK for the last heartbeat. Drop the socket and reconnect.
        try {
          this.socket?.terminate();
        } catch {
          // Ignore.
        }
        return;
      }
      this.awaitingAck = true;
      this.sendHeartbeat();
    }, this.intervalMs);
  }

  private identify(): void {
    this.send({
      op: 2,
      d: {
        token,
        properties: { os: process.platform, browser: "n-sync", device: "n-sync" },
        presence: { status: "online", afk: false, mobile: false },
      },
    });
  }

  private resume(): void {
    this.send({
      op: 6,
      d: { token, session_id: this.sessionId, seq: this.sequence ?? 0 },
    });
  }

  private onPayload(payload: GatewayPayload): void {
    switch (payload.op) {
      case 10: {
        const hello = payload.d as { heartbeat_interval?: number };
        this.intervalMs = hello?.heartbeat_interval || 41_250;
        this.startHeartbeat();
        if (this.sessionId) this.resume();
        else this.identify();
        break;
      }
      case 11: {
        this.awaitingAck = false;
        break;
      }
      case 1: {
        this.sendHeartbeat();
        break;
      }
      case 7: {
        // Reconnect requested.
        try {
          this.socket?.close(4000, "reconnect");
        } catch {
          // Ignore.
        }
        break;
      }
      case 9: {
        // Invalid session: start a new one.
        this.sessionId = null;
        this.sequence = null;
        this.identify();
        break;
      }
      case 0: {
        if (typeof payload.s === "number") this.sequence = payload.s;
        if (payload.t === "READY") {
          const ready = payload.d as { session_id?: string };
          this.sessionId = ready?.session_id ?? null;
        }
        handleDispatch(payload.t, payload.d);
        break;
      }
      default:
        break;
    }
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
  health: () => ({ enabled, guilds: guilds.size }),
});

async function main(): Promise<void> {
  await listen(server, port);
  console.log(`[n-sync:fluxer] health server on :${port} (enabled=${enabled})`);

  const codeCleanup = setInterval(() => {
    try {
      store.cleanupExpiredCodesNow();
    } catch {
      // Ignore cleanup errors.
    }
  }, 60_000);
  codeCleanup.unref();

  if (!enabled) return;
  if (!token) throw new Error("FLUXER_BOT_TOKEN is required when fluxer is enabled");

  endpoints = await resolveEndpoints();
  webhookClient = new FluxerWebhookClient({ apiPublic: endpoints.apiPublic, token, store });
  console.log(`[n-sync:fluxer] API ${endpoints.apiPublic}, gateway ${endpoints.gateway}`);

  const gateway = new FluxerGateway(endpoints.gateway);
  gateway.start();

  const syncTimer = setInterval(() => {
    for (const guildId of guilds.keys()) {
      void syncGuild(guildId).catch((error) => {
        console.warn(
          `[n-sync:fluxer] channel sync failed for ${guildId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  }, 5 * 60_000);
  syncTimer.unref();

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    gateway.stop();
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
}

main().catch((error) => {
  console.error(`[n-sync:fluxer] startup failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
