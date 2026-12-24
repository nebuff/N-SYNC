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
}

export interface RelayPayload {
  source: Platform;
  source_guild_id: string;
  source_message_id: string;
  source_channel_id: string;
  author: { id: string; name: string };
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
    replyTo = { source: reply.source, message_id: messageId };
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
    author: { id: toId(author.id) || "unknown", name: authorName },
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
