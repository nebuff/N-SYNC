import { RelayWebhookSender, parseRetryAfter } from "./core.js";
import type { RelayOutgoingFile, WebhookRecord, WebhookSendRequest, WebhookStore } from "./core.js";

export const FLUXER_WEBHOOK_NAME = "N-SYNC";
export const FLUXER_WEBHOOK_NOTICE =
  "N-SYNC needs the Manage Webhooks permission in this channel to show relayed messages as the real sender. Relayed messages will appear as embeds until the permission is added.";

export type FluxerWebhookFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class FluxerWebhookHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly body?: string,
  ) {
    super(message);
    this.name = "FluxerWebhookHttpError";
  }
}

// Fluxer error checks. 404 / UNKNOWN_WEBHOOK means the webhook was deleted. 403 means the bot
// lacks Manage Webhooks in the channel.
export function isFluxerWebhookGone(error: unknown): boolean {
  if (!(error instanceof FluxerWebhookHttpError)) return false;
  return error.status === 404 || error.code === "UNKNOWN_WEBHOOK";
}

export function isFluxerWebhookForbidden(error: unknown): boolean {
  if (!(error instanceof FluxerWebhookHttpError)) return false;
  return error.status === 403 || error.code === "MISSING_PERMISSIONS" || error.code === "TWO_FACTOR_REQUIRED";
}

export interface FluxerWebhookClientOptions {
  apiPublic: string;
  token: string;
  store: WebhookStore;
  fetchImpl?: FluxerWebhookFetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  // Log line sink for failed create or execute calls. Defaults to console.warn.
  log?: (line: string) => void;
}

// JSON body for one webhook part. username and avatar_url override the sender for this message
// only. The avatar is left out when it is missing or not an http(s) URL.
export function fluxerWebhookBody(request: WebhookSendRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    username: request.username,
    content: request.content,
    allowed_mentions: { parse: [] },
  };
  if (request.avatarUrl) body.avatar_url = request.avatarUrl;
  return body;
}

export class FluxerWebhookClient {
  private readonly apiPublic: string;
  private readonly token: string;
  private readonly store: WebhookStore;
  private readonly fetchImpl: FluxerWebhookFetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;
  private readonly log: (line: string) => void;
  private readonly sender: RelayWebhookSender<WebhookRecord>;

  constructor(options: FluxerWebhookClientOptions) {
    this.apiPublic = options.apiPublic.replace(/\/+$/, "");
    this.token = options.token;
    this.store = options.store;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxAttempts = options.maxAttempts ?? 3;
    this.log = options.log ?? ((line) => console.warn(line));
    this.sender = new RelayWebhookSender<WebhookRecord>({
      platform: "fluxer",
      store: this.store,
      create: (_guildId, channelId) => this.createWebhook(channelId),
      load: (record) => record,
      send: (record, request) => this.executeWebhook(record, request),
      isGone: isFluxerWebhookGone,
      isForbidden: isFluxerWebhookForbidden,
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

  private async request(url: string, init: RequestInit, auth: "bot" | "none"): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      const response = await this.fetchImpl(url, {
        ...init,
        headers: {
          ...(auth === "bot" ? { Authorization: `Bot ${this.token}` } : {}),
          ...(init.body !== undefined && !(init.body instanceof FormData)
            ? { "content-type": "application/json" }
            : {}),
          ...(init.headers as Record<string, string> | undefined),
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status !== 429 || attempt >= this.maxAttempts) return response;
      let delay = parseRetryAfter(response.headers.get("retry-after"), 500);
      try {
        const body = (await response.clone().json()) as { retry_after?: number };
        if (typeof body.retry_after === "number" && body.retry_after >= 0) {
          delay = Math.min(body.retry_after * 1000, 30_000);
        }
      } catch {
        // Keep the Retry-After header value.
      }
      await this.sleep(delay);
    }
  }

  private async errorFromResponse(response: Response, prefix: string): Promise<FluxerWebhookHttpError> {
    let code: string | undefined;
    let raw = "";
    let detail = "";
    try {
      raw = (await response.text()).slice(0, 500);
      detail = raw;
      const body = JSON.parse(raw) as { code?: string; message?: string; error?: string };
      code = typeof body.code === "string" ? body.code : undefined;
      detail = body.message ?? body.error ?? raw;
    } catch {
      // Keep the raw text.
    }
    const suffix = code && !detail.includes(code) ? ` ${code}` : "";
    return new FluxerWebhookHttpError(
      `${prefix}: HTTP ${response.status} ${detail}${suffix}`.trim(),
      response.status,
      code,
      raw,
    );
  }

  // Log the real status and body so a failed create or execute can be diagnosed from the logs.
  private logFailure(prefix: string, error: FluxerWebhookHttpError, hint = ""): void {
    const body = error.body ? ` body=${error.body}` : "";
    const code = error.code ? ` code=${error.code}` : "";
    this.log(`[n-sync:fluxer] ${prefix}: status=${error.status}${code}${body}${hint ? ` (${hint})` : ""}`);
  }

  private async createWebhook(channelId: string): Promise<{ record: WebhookRecord; target: WebhookRecord }> {
    // Fluxer create body is name plus optional base64 avatar. Send only the name.
    const url = `${this.apiPublic}/v1/channels/${encodeURIComponent(String(channelId))}/webhooks`;
    const response = await this.request(
      url,
      { method: "POST", body: JSON.stringify({ name: FLUXER_WEBHOOK_NAME }) },
      "bot",
    );
    if (!response.ok) {
      const error = await this.errorFromResponse(response, "Fluxer webhook create failed");
      const hint =
        response.status === 403
          ? "the bot lacks Manage Webhooks in this channel or the guild; reauthorize the Fluxer app with Manage Webhooks"
          : response.status === 400
            ? "check the channel webhook limit or channel type"
            : "";
      this.logFailure("webhook create failed", error, hint);
      throw error;
    }
    const data = (await response.json()) as { id?: string | number; token?: string };
    if (data.id == null || data.id === "" || !data.token) {
      const message = `Fluxer webhook create returned no id or token: HTTP ${response.status} body=${JSON.stringify(data).slice(0, 300)}`;
      this.log(`[n-sync:fluxer] ${message}`);
      throw new Error(message);
    }
    // Ids are snowflakes: always use strings in the execute URL.
    const record: WebhookRecord = { id: String(data.id), token: String(data.token) };
    this.log(`[n-sync:fluxer] created webhook ${record.id} in channel ${channelId}`);
    return { record, target: record };
  }

  private async executeWebhook(record: WebhookRecord, request: WebhookSendRequest): Promise<{ id: string }> {
    const url = `${this.apiPublic}/v1/webhooks/${encodeURIComponent(String(record.id))}/${encodeURIComponent(
      String(record.token),
    )}?wait=true`;
    const body = fluxerWebhookBody(request);
    let response: Response;
    if (request.files.length) {
      const form = new FormData();
      request.files.forEach((file, index) => {
        const blob = new Blob([new Uint8Array(file.data)], {
          type: file.contentType ?? "application/octet-stream",
        });
        form.append(`files[${index}]`, blob, file.name);
      });
      const meta = {
        ...body,
        attachments: request.files.map((file, index) => ({
          id: index,
          filename: file.name,
          content_type: file.contentType ?? "application/octet-stream",
        })),
      };
      form.append("payload_json", JSON.stringify(meta));
      // Execute takes no bot auth. multipart/form-data sets its own content type.
      response = await this.request(url, { method: "POST", body: form }, "none");
    } else {
      // Execute takes no bot auth. JSON body with content-type: application/json.
      response = await this.request(url, { method: "POST", body: JSON.stringify(body) }, "none");
    }
    if (!response.ok) {
      const error = await this.errorFromResponse(response, "Fluxer webhook send failed");
      this.logFailure("webhook send failed", error);
      throw error;
    }
    // wait=true returns 200 with the message. An empty body or missing id is still a sent message.
    if (response.status === 204) return { id: "" };
    const text = await response.text().catch(() => "");
    if (!text) return { id: "" };
    try {
      const sent = JSON.parse(text) as { id?: string | number };
      return { id: sent.id == null ? "" : String(sent.id) };
    } catch {
      return { id: "" };
    }
  }

  private async notifyChannel(channelId: string): Promise<void> {
    const url = `${this.apiPublic}/v1/channels/${encodeURIComponent(channelId)}/messages`;
    const response = await this.request(
      url,
      {
        method: "POST",
        body: JSON.stringify({ content: FLUXER_WEBHOOK_NOTICE, allowed_mentions: { parse: [] } }),
      },
      "bot",
    );
    if (!response.ok) {
      throw await this.errorFromResponse(response, "Fluxer webhook notice failed");
    }
  }
}
