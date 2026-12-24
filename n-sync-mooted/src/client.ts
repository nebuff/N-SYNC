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
  bot?: number | boolean;
}

export interface MootedAttachment {
  url: string;
}

export interface MootedMessage {
  id: number | string;
  channelId?: number | string;
  content?: string;
  attachments?: MootedAttachment[];
  replyToId?: number | string | null;
  author?: MootedUser;
  createdAt?: string;
}

export interface MootedSendMessage {
  content: string;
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

  sendMessage(channelId: number | string, message: MootedSendMessage): Promise<MootedMessage> {
    const body: Record<string, unknown> = { content: message.content };
    if (message.replyToId != null) body.replyToId = message.replyToId;
    if (message.allowedMentions) body.allowed_mentions = message.allowedMentions;
    const headers: Record<string, string> = {};
    if (message.idempotencyKey) headers["Idempotency-Key"] = message.idempotencyKey.slice(0, 100);

    return this.request<MootedMessage>(
      `/channels/${encodeURIComponent(String(channelId))}/messages`,
      { method: "POST", headers, body: JSON.stringify(body) },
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
