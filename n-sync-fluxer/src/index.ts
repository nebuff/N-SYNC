import WebSocket from "ws";
import {
  createRelayServer,
  decodeRelayTag,
  downloadAttachment,
  filenameFromUrl,
  formatRelayedContent,
  listen,
  messageKey,
  parseEnabledPlatforms,
  parseRetryAfter,
  RecentCache,
  RelayDispatcher,
  RelayReceiver,
  relayTargets,
  resolveReplyTarget,
  stripRelayTag,
  truncateRelayedContent,
} from "./core.js";
import type { Platform, RelayAttachment, RelayPayload, RelayReply } from "./core.js";

const platform: Platform = "fluxer";
const FLUXER_MAX_LENGTH = 4000;

const enabledPlatforms = parseEnabledPlatforms();
const enabled = enabledPlatforms.has(platform);
const token = process.env.FLUXER_BOT_TOKEN?.trim() ?? "";
const channelId = process.env.FLUXER_CHANNEL_ID?.trim() ?? "";
const port = Number(process.env.FLUXER_PORT ?? 3002);

const seenIncoming = new RecentCache<true>();
const originToLocal = new RecentCache<string>();
const localToOrigin = new RecentCache<string>();

const dispatcher = new RelayDispatcher({
  targets: relayTargets({ platform, enabled: enabledPlatforms }),
});

interface FluxerEndpoints {
  apiPublic: string;
  gateway: string;
}

let endpoints: FluxerEndpoints | null = null;

async function resolveEndpoints(): Promise<FluxerEndpoints> {
  const apiOverride = process.env.FLUXER_API_URL?.trim().replace(/\/+$/, "") || "";
  const gatewayOverride = process.env.FLUXER_GATEWAY_URL?.trim() || "";
  if (apiOverride && gatewayOverride) {
    return { apiPublic: apiOverride, gateway: gatewayOverride };
  }

  const origin = (process.env.FLUXER_INSTANCE_URL?.trim() || "https://fluxer.app").replace(/\/+$/, "");
  const response = await fetch(`${origin}/.well-known/fluxer`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Fluxer discovery failed: HTTP ${response.status}`);
  const document = (await response.json()) as {
    endpoints?: { api_public?: string; gateway?: string };
  };
  const apiPublic = apiOverride || document.endpoints?.api_public?.replace(/\/+$/, "") || "";
  const gateway = gatewayOverride || document.endpoints?.gateway || "";
  if (!apiPublic || !gateway) throw new Error("Fluxer discovery document is missing endpoint URLs");
  return { apiPublic, gateway };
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

async function sendRelayedMessage(payload: RelayPayload): Promise<void> {
  if (!enabled) throw new Error("fluxer service is disabled");
  if (!endpoints) throw new Error("fluxer endpoints are not resolved yet");

  const downloaded: { blob: Blob; name: string; contentType: string | null }[] = [];
  const extraLines: string[] = [];
  for (const attachment of payload.attachments) {
    try {
      const file = await downloadAttachment(attachment.url);
      const name = attachment.filename || filenameFromUrl(attachment.url);
      const contentType = attachment.content_type || file.contentType || "application/octet-stream";
      downloaded.push({ blob: new Blob([new Uint8Array(file.data)], { type: contentType }), name, contentType });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[n-sync:fluxer] could not copy attachment, sending link instead: ${message}`);
      extraLines.push(attachment.url);
    }
  }

  const replyTarget = payload.reply_to
    ? resolveReplyTarget(payload.reply_to, platform, originToLocal)
    : undefined;

  const content = truncateRelayedContent(
    formatRelayedContent(payload, extraLines),
    FLUXER_MAX_LENGTH,
    payload.source,
    payload.source_message_id,
  );

  const body: Record<string, unknown> = {
    content,
    allowed_mentions: { parse: [] },
    ...(replyTarget ? { message_reference: { message_id: replyTarget } } : {}),
  };

  const url = `${endpoints.apiPublic}/v1/channels/${encodeURIComponent(channelId)}/messages`;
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

  const originKey = messageKey(payload.source, payload.source_message_id);
  originToLocal.set(originKey, sent.id);
  localToOrigin.set(sent.id, originKey);
}

interface FluxerMessage {
  id?: string;
  channel_id?: string;
  type?: number;
  webhook_id?: string;
  content?: string;
  author?: {
    id?: string;
    username?: string;
    global_name?: string | null;
    bot?: boolean;
    system?: boolean;
  };
  attachments?: { url?: string; filename?: string; content_type?: string }[];
  message_reference?: { message_id?: string };
}

interface GatewayPayload {
  op?: number;
  d?: unknown;
  s?: number | null;
  t?: string;
}

function handleMessageCreate(data: unknown): void {
  try {
    const message = data as FluxerMessage;
    if (!message || typeof message !== "object") return;
    if (String(message.channel_id ?? "") !== channelId) return;

    const author = message.author ?? {};
    if (author.bot || author.system) return;
    if (message.webhook_id) return;

    const type = Number(message.type ?? 0);
    // 0 = DEFAULT, 19 = REPLY. Ignore system and other special messages.
    if (type !== 0 && type !== 19) return;

    const rawContent = message.content ?? "";
    if (decodeRelayTag(rawContent)) return;
    const content = stripRelayTag(rawContent).trim();

    const attachments: RelayAttachment[] = (message.attachments ?? [])
      .filter((attachment) => typeof attachment?.url === "string" && attachment.url)
      .map((attachment) => ({
        url: attachment.url as string,
        ...(attachment.filename ? { filename: attachment.filename } : {}),
        ...(attachment.content_type ? { content_type: attachment.content_type } : {}),
      }));
    if (!content && !attachments.length) return;

    const id = String(message.id ?? "");
    if (!id) return;
    const key = messageKey(platform, id);
    if (seenIncoming.has(key)) return;
    seenIncoming.set(key, true);

    let replyTo: RelayReply | null = null;
    const referencedId = message.message_reference?.message_id;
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
      source_message_id: id,
      source_channel_id: String(message.channel_id),
      author: {
        id: String(author.id ?? "unknown"),
        name: author.global_name || author.username || "unknown",
      },
      content,
      attachments,
      reply_to: replyTo,
      created_at: new Date().toISOString(),
    };

    void dispatcher.dispatch(payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[n-sync:fluxer] failed to handle message: ${message}`);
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
          const ready = payload.d as { session_id?: string; user?: { username?: string } };
          this.sessionId = ready?.session_id ?? null;
          console.log(`[n-sync:fluxer] logged in as ${ready?.user?.username ?? "unknown"}`);
        } else if (payload.t === "MESSAGE_CREATE") {
          handleMessageCreate(payload.d);
        }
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
});

const server = createRelayServer({
  platform,
  receiver,
  health: () => ({ enabled, channel_id: channelId || null }),
});

async function main(): Promise<void> {
  await listen(server, port);
  console.log(`[n-sync:fluxer] health server on :${port} (enabled=${enabled})`);

  if (!enabled) return;
  if (!token) throw new Error("FLUXER_BOT_TOKEN is required when fluxer is enabled");
  if (!channelId) throw new Error("FLUXER_CHANNEL_ID is required when fluxer is enabled");

  endpoints = await resolveEndpoints();
  console.log(`[n-sync:fluxer] API ${endpoints.apiPublic}, gateway ${endpoints.gateway}`);

  const gateway = new FluxerGateway(endpoints.gateway);
  gateway.start();

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    gateway.stop();
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error(`[n-sync:fluxer] startup failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
