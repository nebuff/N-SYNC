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
  private readonly sender: RelayWebhookSender<WebhookRecord>;

  constructor(options: FluxerWebhookClientOptions) {
    this.apiPublic = options.apiPublic.replace(/\/+$/, "");
    this.token = options.token;
    this.store = options.store;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxAttempts = options.maxAttempts ?? 3;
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
    let detail = "";
    try {
      const text = await response.text();
      detail = text.slice(0, 200);
      const body = JSON.parse(text) as { code?: string; message?: string; error?: string };
      code = typeof body.code === "string" ? body.code : undefined;
      detail = body.message ?? body.error ?? detail;
    } catch {
      // Keep the raw text.
    }
    return new FluxerWebhookHttpError(`${prefix}: HTTP ${response.status} ${detail}`.trim(), response.status, code);
  }

  private async createWebhook(channelId: string): Promise<{ record: WebhookRecord; target: WebhookRecord }> {
    const url = `${this.apiPublic}/v1/channels/${encodeURIComponent(channelId)}/webhooks`;
    const response = await this.request(
      url,
      { method: "POST", body: JSON.stringify({ name: FLUXER_WEBHOOK_NAME }) },
      "bot",
    );
    if (!response.ok) {
      const error = await this.errorFromResponse(response, "Fluxer webhook create failed");
      if (response.status === 403 || response.status === 429) throw error;
      // Any other failure falls back to embeds at the caller.
      throw error;
    }
    const data = (await response.json()) as { id?: string; token?: string };
    if (!data.id || !data.token) throw new Error("Fluxer webhook create returned no id or token");
    const record: WebhookRecord = { id: String(data.id), token: String(data.token) };
    return { record, target: record };
  }

  private async executeWebhook(record: WebhookRecord, request: WebhookSendRequest): Promise<{ id: string }> {
    const url = `${this.apiPublic}/v1/webhooks/${encodeURIComponent(record.id)}/${encodeURIComponent(record.token)}?wait=true`;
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
      response = await this.request(url, { method: "POST", body: form }, "none");
    } else {
      response = await this.request(url, { method: "POST", body: JSON.stringify(body) }, "none");
    }
    if (!response.ok) {
      throw await this.errorFromResponse(response, "Fluxer webhook send failed");
    }
    const sent = (await response.json()) as { id?: string };
    if (!sent.id) throw new Error("Fluxer webhook send returned no message id");
    return { id: String(sent.id) };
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
