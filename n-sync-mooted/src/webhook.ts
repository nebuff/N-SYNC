import { RelayWebhookSender, isHttpUrl } from "./core.js";
import type { RelayOutgoingFile, WebhookRecord, WebhookSendRequest, WebhookStore } from "./core.js";

export const MOOTED_WEBHOOK_NAME = "N-SYNC";
export const MOOTED_WEBHOOK_CONTENT_LIMIT = 2000;
export const MOOTED_WEBHOOK_AVATAR_LIMIT = 2048;
export const MOOTED_WEBHOOK_NOTICE =
  "N-SYNC needs the Manage webhooks permission in this channel to show relayed messages as the real sender. Relayed messages will appear as embeds until the permission is added. Reinstall the Mooted app with Manage webhooks ticked.";

export type MootedWebhookFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class MootedWebhookHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly body?: string,
  ) {
    super(message);
    this.name = "MootedWebhookHttpError";
  }
}

// 404 means the webhook token is unknown or the webhook was deleted: create it again.
export function isMootedWebhookGone(error: unknown): boolean {
  return error instanceof MootedWebhookHttpError && error.status === 404;
}

// 403 MISSING_PERMISSIONS or BOT_SUSPENDED means the bot cannot create or use webhooks here.
export function isMootedWebhookForbidden(error: unknown): boolean {
  if (!(error instanceof MootedWebhookHttpError)) return false;
  if (error.code === "MISSING_PERMISSIONS" || error.code === "BOT_SUSPENDED") return true;
  return error.status === 403;
}

// Mooted needs an HTTPS avatar URL of at most 2048 characters. Drop anything else.
export function mootedWebhookAvatarUrl(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOOTED_WEBHOOK_AVATAR_LIMIT) return undefined;
  if (!trimmed.startsWith("https://") || !isHttpUrl(trimmed)) return undefined;
  try {
    if (new URL(trimmed).protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return trimmed;
}

// JSON body for one webhook part. username is 1-80 characters and avatar_url must be HTTPS.
export function mootedWebhookBody(request: WebhookSendRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    content: request.content,
    username: request.username,
  };
  const avatar = mootedWebhookAvatarUrl(request.avatarUrl);
  if (avatar) body.avatar_url = avatar;
  return body;
}

export interface MootedWebhookClientOptions {
  token: string;
  // API base, default https://mooted.app/api/v1
  baseUrl?: string;
  // Webhook base, default derived from baseUrl: https://mooted.app/api/webhooks
  webhookBaseUrl?: string;
  store: WebhookStore;
  fetchImpl?: MootedWebhookFetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  // Log line sink for failed create or execute calls. Defaults to console.warn.
  log?: (line: string) => void;
}

// Mooted webhook sender: one bot-created webhook per channel, cached in the database.
// Create uses bot auth. Execute uses the webhook token in the URL and no auth.
// Mooted webhooks have no file upload field, so attachments are sent as links in the content.
export class MootedWebhookClient {
  private readonly token: string;
  private readonly apiBase: string;
  private readonly webhookBase: string;
  private readonly store: WebhookStore;
  private readonly fetchImpl: MootedWebhookFetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;
  private readonly log: (line: string) => void;
  private readonly sender: RelayWebhookSender<WebhookRecord>;

  constructor(options: MootedWebhookClientOptions) {
    this.token = options.token;
    this.apiBase = (options.baseUrl || "https://mooted.app/api/v1").replace(/\/+$/, "");
    this.webhookBase = (
      options.webhookBaseUrl || `${this.apiBase.replace(/\/v1$/, "")}/webhooks`
    ).replace(/\/+$/, "");
    this.store = options.store;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxAttempts = options.maxAttempts ?? 3;
    this.log = options.log ?? ((line) => console.warn(line));
    this.sender = new RelayWebhookSender<WebhookRecord>({
      platform: "mooted",
      store: this.store,
      create: (_guildId, channelId) => this.createWebhook(channelId),
      load: (record) => record,
      send: (record, request) => this.executeWebhook(record, request),
      isGone: isMootedWebhookGone,
      isForbidden: isMootedWebhookForbidden,
      notify: (channelId) => this.notifyChannel(channelId),
    });
  }

  notifyMissingPermission(channelId: string): Promise<void> {
    return this.sender.notifyMissingPermission(channelId);
  }

  deliver(
    payload: Parameters<RelayWebhookSender<WebhookRecord>["deliver"]>[0],
    guildId: string,
    channelId: string,
    files: RelayOutgoingFile[],
    options: { maxLength: number; extraLines?: string[] },
  ): Promise<string> {
    return this.sender.deliver(payload, guildId, channelId, files, options);
  }

  private retryDelay(response: Response): number {
    // Mooted returns Retry-After: 60 on a webhook 429. Honor it up to 60 seconds.
    const header = response.headers.get("retry-after");
    if (header) {
      const seconds = Number(header.trim());
      if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60_000);
    }
    return 1000;
  }

  private async request(url: string, init: RequestInit, auth: "bot" | "none"): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      const response = await this.fetchImpl(url, {
        ...init,
        headers: {
          ...(auth === "bot" ? { Authorization: `Bot ${this.token}` } : {}),
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          ...(init.headers as Record<string, string> | undefined),
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status !== 429 || attempt >= this.maxAttempts) return response;
      await this.sleep(this.retryDelay(response));
    }
  }

  private async errorFromResponse(response: Response, prefix: string): Promise<MootedWebhookHttpError> {
    let code: string | undefined;
    let raw = "";
    let detail = "";
    try {
      raw = (await response.text()).slice(0, 500);
      detail = raw;
      const body = JSON.parse(raw) as { code?: string; error?: string; message?: string };
      code = typeof body.code === "string" ? body.code : undefined;
      detail = body.error ?? body.message ?? raw;
    } catch {
      // Keep the raw text.
    }
    const suffix = code && !detail.includes(code) ? ` ${code}` : "";
    return new MootedWebhookHttpError(
      `${prefix}: HTTP ${response.status} ${detail}${suffix}`.trim(),
      response.status,
      code,
      raw,
    );
  }

  private logFailure(prefix: string, error: MootedWebhookHttpError, hint = ""): void {
    const body = error.body ? ` body=${error.body}` : "";
    const code = error.code ? ` code=${error.code}` : "";
    this.log(`[n-sync:mooted] ${prefix}: status=${error.status}${code}${body}${hint ? ` (${hint})` : ""}`);
  }

  private async createWebhook(channelId: string): Promise<{ record: WebhookRecord; target: WebhookRecord }> {
    const url = `${this.apiBase}/channels/${encodeURIComponent(String(channelId))}/webhooks`;
    const response = await this.request(url, { method: "POST", body: JSON.stringify({ name: MOOTED_WEBHOOK_NAME }) }, "bot");
    if (!response.ok) {
      const error = await this.errorFromResponse(response, "Mooted webhook create failed");
      const hint =
        response.status === 403
          ? "the bot lacks Manage webhooks in this community or channel; reinstall or reauthorize the Mooted app with Manage webhooks ticked"
          : error.code === "WEBHOOK_LIMIT"
            ? "the community already has 15 webhooks"
            : "";
      this.logFailure("webhook create failed", error, hint);
      throw error;
    }
    const data = (await response.json()) as { id?: number | string; token?: string; url?: string };
    let token = typeof data.token === "string" ? data.token.trim() : "";
    if (!token && typeof data.url === "string") {
      token = data.url.replace(/\/+$/, "").split("/").pop() ?? "";
    }
    if (data.id == null || data.id === "" || !token) {
      const message = `Mooted webhook create returned no id or token: HTTP ${response.status} body=${JSON.stringify(data).slice(0, 300)}`;
      this.log(`[n-sync:mooted] ${message}`);
      throw new Error(message);
    }
    const record: WebhookRecord = { id: String(data.id), token };
    this.log(`[n-sync:mooted] created webhook ${record.id} in channel ${channelId}`);
    return { record, target: record };
  }

  private async executeWebhook(record: WebhookRecord, request: WebhookSendRequest): Promise<{ id: string }> {
    const url = `${this.webhookBase}/${encodeURIComponent(String(record.token))}?wait=true`;
    // The webhook token is in the URL. Send no bot auth and a JSON body.
    const response = await this.request(
      url,
      { method: "POST", body: JSON.stringify(mootedWebhookBody(request)) },
      "none",
    );
    if (!response.ok) {
      const error = await this.errorFromResponse(response, "Mooted webhook send failed");
      this.logFailure("webhook send failed", error);
      throw error;
    }
    // wait=true returns 200 with the message. An empty body or missing id is still a sent message.
    if (response.status === 204) return { id: "" };
    const text = await response.text().catch(() => "");
    if (!text) return { id: "" };
    try {
      const sent = JSON.parse(text) as { id?: number | string };
      return { id: sent.id == null ? "" : String(sent.id) };
    } catch {
      return { id: "" };
    }
  }

  private async notifyChannel(channelId: string): Promise<void> {
    const url = `${this.apiBase}/channels/${encodeURIComponent(String(channelId))}/messages`;
    const response = await this.request(
      url,
      {
        method: "POST",
        body: JSON.stringify({ content: MOOTED_WEBHOOK_NOTICE, allowed_mentions: { parse: [] } }),
      },
      "bot",
    );
    if (!response.ok) {
      throw await this.errorFromResponse(response, "Mooted webhook notice failed");
    }
  }
}
