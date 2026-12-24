import { parseRetryAfter } from "./core.js";

export type MootedFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export interface MootedClientOptions {
  token: string;
  baseUrl?: string;
  fetchImpl?: MootedFetch;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  timeoutMs?: number;
}

export interface MootedUser {
  id: number | string;
  username?: string;
  displayName?: string | null;
  avatarUrl?: string;
  bot?: number | boolean;
}

export interface MootedEmbed {
  title?: string;
  description?: string;
  color?: number;
  timestamp?: string;
  author?: { name: string; icon_url?: string };
  image?: { url: string };
  footer?: { text: string };
  fields?: { name: string; value: string; inline?: boolean }[];
}

export interface MootedAttachment {
  url: string;
}

export interface MootedMessage {
  id: number | string;
  channelId?: number | string;
  communityId?: number | string;
  content?: string;
  embeds?: MootedEmbed[];
  attachments?: MootedAttachment[];
  replyToId?: number | string | null;
  webhookId?: number | string | null;
  author?: MootedUser;
  createdAt?: string;
}

export interface MootedSendMessage {
  content?: string;
  embeds?: MootedEmbed[];
  replyToId?: number | string;
  allowedMentions?: Record<string, unknown>;
  idempotencyKey?: string;
}

export interface MootedHistoryOptions {
  limit?: number;
  before?: number | string;
}

export interface MootedGatewayInfo {
  transport?: string;
  eventsUrl?: string;
  cursor: number;
  pollTimeout?: number;
  bot?: Record<string, unknown>;
}

export interface MootedEvent {
  id: number;
  type: string;
  data: Record<string, unknown>;
}

export interface MootedEventsResponse {
  events: MootedEvent[];
  cursor: number;
}

export interface MootedOverwrite {
  id: number | string;
  type: "role" | "member" | number;
  allow?: string[];
  deny?: string[];
}

export interface MootedCommunity {
  communityId?: number | string;
  id?: number | string;
  name?: string;
  iconUrl?: string;
  ownerId?: number | string;
  everyoneRoleId?: number | string;
  permissions?: string[];
}

export interface MootedChannel {
  id: number | string;
  communityId?: number | string;
  name: string;
  kind?: string;
  private?: boolean;
  permissionOverwrites?: MootedOverwrite[];
}

export interface MootedMember {
  id?: number | string;
  userId?: number | string;
  username?: string;
  displayName?: string | null;
  bot?: number | boolean;
  roleIds?: (number | string)[];
  owner?: boolean;
  permissions?: string[];
}

export interface MootedInteractionOption {
  name: string;
  description?: string;
  type: string;
  required?: boolean;
  options?: MootedInteractionOption[];
  choices?: { name: string; value: string | number }[];
}

export interface MootedCommandDefinition {
  name: string;
  description: string;
  permission?: string;
  contexts?: number[];
  options?: MootedInteractionOption[];
}

export interface MootedInteraction {
  id: string;
  type?: string | number;
  name?: string;
  commandPath?: string[];
  arguments?: string;
  options?: Record<string, unknown>;
  resolved?: { channels?: Record<string, unknown>; users?: Record<string, unknown> };
  communityId?: number | string | null;
  channelId?: number | string | null;
  userId?: number | string;
  dm?: boolean;
  user?: MootedUser;
  member?: MootedMember | null;
  messageId?: number | string | null;
}

export class MootedApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "MootedApiError";
  }
}

const DEFAULT_BASE_URL = "https://mooted.app/api/v1";

export class MootedClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: MootedFetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;

  constructor(options: MootedClientOptions) {
    this.token = options.token;
    this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxRetries = options.maxRetries ?? 3;
    this.timeoutMs = options.timeoutMs ?? 40_000;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    options: { retries?: number } = {},
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const maxRetries = options.retries ?? this.maxRetries;

    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = {
        Authorization: `Bot ${this.token}`,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      };

      const response = await this.fetchImpl(url, {
        ...init,
        headers,
        signal: init.signal ?? AbortSignal.timeout(this.timeoutMs),
      });

      if (response.status === 429 && attempt < maxRetries) {
        let delay = parseRetryAfter(response.headers.get("retry-after"), 500);
        try {
          const body = (await response.clone().json()) as { retry_after?: number; retryAfter?: number };
          const value = body.retry_after ?? body.retryAfter;
          if (typeof value === "number" && value >= 0) delay = Math.min(value * 1000, 30_000);
        } catch {
          // Keep the Retry-After header value.
        }
        await this.sleep(delay);
        continue;
      }

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        let body: unknown;
        let code: string | undefined;
        let message = `Mooted API error: HTTP ${response.status}`;
        if (text) {
          try {
            body = JSON.parse(text);
            const parsed = body as { error?: string; message?: string; code?: string };
            code = parsed.code;
            message = `Mooted API error: HTTP ${response.status} ${parsed.error ?? parsed.message ?? text.slice(0, 200)}`;
          } catch {
            message = `Mooted API error: HTTP ${response.status} ${text.slice(0, 200)}`;
          }
        }
        throw new MootedApiError(message, response.status, code, body);
      }

      if (response.status === 204) return undefined as T;
      return (await response.json()) as T;
    }
  }

  getCurrentUser(): Promise<MootedUser> {
    return this.request<MootedUser>("/users/@me");
  }

  getGateway(): Promise<MootedGatewayInfo> {
    return this.request<MootedGatewayInfo>("/gateway");
  }

  getGatewayEvents(after: number, signal?: AbortSignal): Promise<MootedEventsResponse> {
    return this.request<MootedEventsResponse>(
      `/gateway/events?after=${encodeURIComponent(String(after))}`,
      signal ? { signal } : {},
    );
  }

  async getCommunities(): Promise<MootedCommunity[]> {
    const response = await this.request<{ communities?: MootedCommunity[] }>("/communities");
    return response.communities ?? [];
  }

  getCommunity(communityId: number | string): Promise<MootedCommunity> {
    return this.request<MootedCommunity>(`/communities/${encodeURIComponent(String(communityId))}`);
  }

  getBotMember(communityId: number | string): Promise<MootedMember> {
    return this.request<MootedMember>(`/communities/${encodeURIComponent(String(communityId))}/members/@me`);
  }

  getMember(communityId: number | string, userId: number | string): Promise<MootedMember> {
    return this.request<MootedMember>(
      `/communities/${encodeURIComponent(String(communityId))}/members/${encodeURIComponent(String(userId))}`,
    );
  }

  async getChannels(communityId: number | string): Promise<MootedChannel[]> {
    const response = await this.request<{ channels?: MootedChannel[] }>(
      `/communities/${encodeURIComponent(String(communityId))}/channels`,
    );
    return response.channels ?? [];
  }

  registerCommands(commands: MootedCommandDefinition[]): Promise<{ commands?: MootedCommandDefinition[] }> {
    return this.request<{ commands?: MootedCommandDefinition[] }>("/applications/@me/commands", {
      method: "PUT",
      body: JSON.stringify({ commands }),
    });
  }

  respondInteraction(
    interactionId: string,
    content: string,
    options: { ephemeral?: boolean } = {},
  ): Promise<MootedMessage> {
    return this.request<MootedMessage>(
      `/interactions/${encodeURIComponent(interactionId)}/response`,
      {
        method: "POST",
        body: JSON.stringify({
          type: "reply",
          ephemeral: options.ephemeral ?? true,
          content: content.slice(0, 4000),
          allowed_mentions: { parse: [] },
        }),
      },
    );
  }

  sendMessage(channelId: number | string, message: MootedSendMessage): Promise<MootedMessage> {
    const body: Record<string, unknown> = {};
    if (message.content !== undefined) body.content = message.content;
    if (message.embeds?.length) body.embeds = message.embeds;
    if (message.replyToId != null) body.replyToId = message.replyToId;
    if (message.allowedMentions) body.allowed_mentions = message.allowedMentions;
    const headers: Record<string, string> = {};
    if (message.idempotencyKey) headers["Idempotency-Key"] = message.idempotencyKey.slice(0, 100);

    return this.request<MootedMessage>(
      `/channels/${encodeURIComponent(String(channelId))}/messages`,
      { method: "POST", headers, body: JSON.stringify(body) },
    );
  }

  getMessage(channelId: number | string, messageId: number | string): Promise<MootedMessage> {
    return this.request<MootedMessage>(
      `/channels/${encodeURIComponent(String(channelId))}/messages/${encodeURIComponent(String(messageId))}`,
    );
  }

  async getHistory(channelId: number | string, options: MootedHistoryOptions = {}): Promise<MootedMessage[]> {
    const params = new URLSearchParams();
    if (options.limit != null) params.set("limit", String(options.limit));
    if (options.before != null) params.set("before", String(options.before));
    const query = params.toString();
    const response = await this.request<{ messages?: MootedMessage[] }>(
      `/channels/${encodeURIComponent(String(channelId))}/messages${query ? `?${query}` : ""}`,
    );
    return response.messages ?? [];
  }
}
