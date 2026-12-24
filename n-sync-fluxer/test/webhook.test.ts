import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  decodeRelayTag,
  isRelayLoopMessage,
  splitMessageText,
  WebhookFallbackError,
  buildRelayWebhookParts,
} from "../src/core.js";
import type { RelayPayload } from "../src/core.js";
import {
  FluxerWebhookClient,
  FluxerWebhookHttpError,
  FLUXER_WEBHOOK_NOTICE,
  fluxerWebhookBody,
  isFluxerWebhookForbidden,
  isFluxerWebhookGone,
} from "../src/webhook.js";
import { canManageWebhooksFluxer, FLUXER_PERMISSIONS } from "../src/permissions.js";
import { Store } from "../src/store.js";

function makePayload(overrides: Partial<RelayPayload> = {}): RelayPayload {
  return {
    source: "discord",
    source_guild_id: "g1",
    source_message_id: "m1",
    source_channel_id: "c1",
    author: {
      id: "u1",
      name: "Robin",
      avatar_url: "https://cdn.discordapp.com/avatars/1/hash.png",
    },
    content: "hello from Discord",
    attachments: [],
    reply_to: null,
    created_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

interface RecordedRequest {
  url: string;
  method: string;
  authorization: string | null;
  contentType: string | null;
  body: BodyInit | null | undefined;
  json?: Record<string, unknown>;
}

function makeClient(handler: (request: RecordedRequest) => Response) {
  const store = new Store(new DatabaseSync(":memory:"));
  const requests: RecordedRequest[] = [];
  const logs: string[] = [];
  const client = new FluxerWebhookClient({
    apiPublic: "https://api.fluxer.test",
    token: "bot-secret",
    store,
    log: (line) => logs.push(line),
    fetchImpl: async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = init?.body ?? null;
      const request: RecordedRequest = {
        url: String(input),
        method: init?.method ?? "GET",
        authorization: headers.Authorization ?? headers.authorization ?? null,
        contentType: headers["content-type"] ?? headers["Content-Type"] ?? (body instanceof FormData ? "multipart/form-data" : null),
        body,
      };
      if (typeof body === "string") request.json = JSON.parse(body) as Record<string, unknown>;
      requests.push(request);
      return handler(request);
    },
  });
  return { client, store, requests, logs };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("Fluxer webhook creates one webhook per channel and reuses it", async () => {
  let sentCount = 0;
  const { client, store, requests } = makeClient((request) => {
    if (request.url.endsWith("/v1/channels/chan1/webhooks") && request.method === "POST") {
      return jsonResponse({ id: "wh1", token: "tok1" });
    }
    if (request.url.includes("/v1/webhooks/wh1/tok1?wait=true")) {
      sentCount++;
      return jsonResponse({ id: `msg-${sentCount}` });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const firstId = await client.deliver(makePayload(), "g1", "chan1", [], { maxLength: 4000 });
  assert.equal(firstId, "msg-1");
  const create = requests[0];
  assert.equal(create.url, "https://api.fluxer.test/v1/channels/chan1/webhooks");
  assert.equal(create.authorization, "Bot bot-secret");
  // Create body is only the name: no avatar hash or other field.
  assert.deepEqual(create.json, { name: "N-SYNC" });
  assert.equal(create.contentType, "application/json");

  const execute = requests[1];
  assert.equal(execute.url, "https://api.fluxer.test/v1/webhooks/wh1/tok1?wait=true");
  // Execute needs no bot auth and sends JSON.
  assert.equal(execute.authorization, null);
  assert.equal(execute.contentType, "application/json");
  assert.equal(execute.json?.username, "Robin");
  assert.equal(execute.json?.avatar_url, "https://cdn.discordapp.com/avatars/1/hash.png");
  assert.ok(String(execute.json?.content).includes("hello from Discord"));
  assert.deepEqual(execute.json?.allowed_mentions, { parse: [] });
  assert.equal(store.getWebhook("fluxer", "g1", "chan1")?.webhook_id, "wh1");

  // Second message reuses the webhook and falls back to no avatar_url when the avatar is missing.
  const before = requests.length;
  await client.deliver(
    makePayload({ source_message_id: "m2", author: { id: "u2", name: "Lee" }, content: "second" }),
    "g1",
    "chan1",
    [],
    { maxLength: 4000 },
  );
  assert.equal(requests.length, before + 1);
  assert.equal(requests.filter((r) => r.url.endsWith("/webhooks")).length, 1);
  assert.equal(requests[before].json?.username, "Lee");
  assert.equal("avatar_url" in (requests[before].json ?? {}), false);
});

test("Fluxer webhook uploads files, draws the quote and splits long text with the loop tag", async () => {
  const { client, requests } = makeClient((request) => {
    if (request.url.endsWith("/v1/channels/chan1/webhooks")) return jsonResponse({ id: "wh1", token: "tok1" });
    if (request.url.includes("/webhooks/wh1/tok1")) return jsonResponse({ id: "msg1" });
    return jsonResponse({ error: "unexpected" }, 500);
  });
  const longBody = "word ".repeat(1600).trim();
  await client.deliver(
    makePayload({
      content: longBody,
      reply_to: { source: "mooted", message_id: "9", author_name: "Dana", content: "quoted text" },
    }),
    "g1",
    "chan1",
    [{ name: "shot.png", data: Buffer.from("png"), contentType: "image/png" }],
    { maxLength: 4000 },
  );

  const executes = requests.filter((r) => r.url.includes("/webhooks/wh1/tok1"));
  assert.ok(executes.length >= 3);
  const first = executes[0];
  assert.ok(first.body instanceof FormData);
  const form = first.body as FormData;
  const meta = JSON.parse(String(form.get("payload_json"))) as Record<string, unknown>;
  assert.equal(meta.username, "Robin");
  assert.equal(meta.avatar_url, "https://cdn.discordapp.com/avatars/1/hash.png");
  assert.ok(String(meta.content).startsWith("> **Dana**\n> quoted text\n"));
  assert.deepEqual(meta.attachments, [{ id: 0, filename: "shot.png", content_type: "image/png" }]);
  assert.ok(form.get("files[0]") instanceof Blob);
  assert.equal((form.get("files[0]") as File).name, "shot.png");

  let joined = "";
  let lastContent = "";
  for (const request of executes) {
    const payload =
      request.body instanceof FormData
        ? (JSON.parse(String(request.body.get("payload_json"))) as Record<string, unknown>)
        : request.json;
    assert.ok(payload);
    const content = String(payload.content);
    assert.ok(content.length <= 4000);
    assert.deepEqual(decodeRelayTag(content), { source: "discord", message_id: "m1" });
    joined += `${content}\n`;
    lastContent = content;
  }
  for (const word of longBody.split(" ")) assert.ok(joined.includes(word));
  for (const request of executes) {
    const payload =
      request.body instanceof FormData
        ? (JSON.parse(String(request.body.get("payload_json"))) as Record<string, unknown>)
        : request.json;
    assert.ok(!/via\s+(Discord|Fluxer|Mooted)/i.test(String(payload?.content ?? "")));
  }
  assert.ok(lastContent.length > 0);
});

test("Fluxer webhook is recreated after 404 and falls back with one notice on 403", async () => {
  {
    const { client, store, requests } = makeClient((request) => {
      if (request.url.endsWith("/v1/channels/chan1/webhooks")) {
        return jsonResponse({ id: "new", token: "newtok" });
      }
      if (request.url.includes("/webhooks/old/oldtok")) return jsonResponse({ code: "UNKNOWN_WEBHOOK" }, 404);
      if (request.url.includes("/webhooks/new/newtok")) return jsonResponse({ id: "msg1" });
      return jsonResponse({}, 500);
    });
    store.saveWebhook({ platform: "fluxer", guildId: "g1", channelId: "chan1", webhookId: "old", token: "oldtok" });
    const id = await client.deliver(makePayload(), "g1", "chan1", [], { maxLength: 4000 });
    assert.equal(id, "msg1");
    assert.equal(store.getWebhook("fluxer", "g1", "chan1")?.webhook_id, "new");
    assert.equal(requests.filter((r) => r.url.endsWith("/webhooks")).length, 1);
    assert.equal(isFluxerWebhookGone(new FluxerWebhookHttpError("x", 404)), true);
    assert.equal(isFluxerWebhookGone(new FluxerWebhookHttpError("x", 500)), false);
  }
  {
    const { client, store, requests, logs } = makeClient((request) => {
      if (request.url.endsWith("/v1/channels/chan1/webhooks")) {
        return jsonResponse({ code: "MISSING_PERMISSIONS", message: "Missing Permissions" }, 403);
      }
      if (request.url.endsWith("/v1/channels/chan1/messages")) return jsonResponse({ id: "notice" });
      return jsonResponse({}, 500);
    });
    await assert.rejects(
      client.deliver(makePayload(), "g1", "chan1", [], { maxLength: 4000 }),
      (error: unknown) => error instanceof WebhookFallbackError,
    );
    await assert.rejects(
      client.deliver(makePayload({ source_message_id: "m2" }), "g1", "chan1", [], { maxLength: 4000 }),
      (error: unknown) => error instanceof WebhookFallbackError,
    );
    const notices = requests.filter((r) => r.url.endsWith("/v1/channels/chan1/messages"));
    assert.equal(notices.length, 1);
    assert.equal(notices[0].authorization, "Bot bot-secret");
    assert.equal(notices[0].json?.content, FLUXER_WEBHOOK_NOTICE);
    assert.equal(store.getWebhook("fluxer", "g1", "chan1"), undefined);
    assert.equal(isFluxerWebhookForbidden(new FluxerWebhookHttpError("x", 403)), true);
    assert.equal(isFluxerWebhookForbidden(new FluxerWebhookHttpError("x", 500)), false);
    // The log shows the real HTTP status and body, and names Manage Webhooks for a 403.
    const failed = logs.find((line) => line.includes("webhook create failed"));
    assert.ok(failed);
    assert.ok(failed!.includes("status=403"));
    assert.ok(failed!.includes("MISSING_PERMISSIONS"));
    assert.ok(failed!.includes("Manage Webhooks"));
  }
});

test("Fluxer webhook logs execute failures and keeps string ids", async () => {
  const { client, store, requests, logs } = makeClient((request) => {
    if (request.url.endsWith("/v1/channels/chan1/webhooks")) {
      // Numeric id in the response must still become a string in the URL and the database.
      return jsonResponse({ id: 15013144000, token: "tok-num" });
    }
    if (request.url.includes("/webhooks/15013144000/tok-num?wait=true")) {
      return jsonResponse({ code: "INVALID_FORM_BODY", message: "Invalid body" }, 400);
    }
    return jsonResponse({}, 500);
  });
  store.deleteWebhook("fluxer", "g1", "chan1");
  await assert.rejects(
    client.deliver(makePayload(), "g1", "chan1", [], { maxLength: 4000 }),
    (error: unknown) => error instanceof WebhookFallbackError,
  );
  assert.equal(store.getWebhook("fluxer", "g1", "chan1")?.webhook_id, "15013144000");
  assert.equal(typeof store.getWebhook("fluxer", "g1", "chan1")?.webhook_id, "string");
  assert.ok(requests.some((r) => r.url === "https://api.fluxer.test/v1/webhooks/15013144000/tok-num?wait=true"));
  const failed = logs.find((line) => line.includes("webhook send failed"));
  assert.ok(failed);
  assert.ok(failed!.includes("status=400"));
  assert.ok(failed!.includes("INVALID_FORM_BODY"));
});

test("Loop protection skips Fluxer webhook, bot and system messages", () => {
  assert.equal(isRelayLoopMessage({ webhook_id: "w1" }), true);
  assert.equal(isRelayLoopMessage({ authorBot: true }), true);
  assert.equal(isRelayLoopMessage({ system: true }), true);
  assert.equal(isRelayLoopMessage({ webhook_id: null, authorBot: false, system: false }), false);
});

test("Fluxer webhook helpers and Manage Webhooks permission check", () => {
  const body = fluxerWebhookBody({ username: "Sam", content: "hi", files: [] });
  assert.deepEqual(body, { username: "Sam", content: "hi", allowed_mentions: { parse: [] } });
  assert.equal("avatar_url" in fluxerWebhookBody({ username: "Sam", avatarUrl: "https://a.test/x.png", content: "hi", files: [] }), true);

  assert.equal(canManageWebhooksFluxer(FLUXER_PERMISSIONS.MANAGE_WEBHOOKS), true);
  assert.equal(canManageWebhooksFluxer(FLUXER_PERMISSIONS.ADMINISTRATOR), true);
  assert.equal(canManageWebhooksFluxer(FLUXER_PERMISSIONS.SEND_MESSAGES), false);
  assert.equal(canManageWebhooksFluxer(FLUXER_PERMISSIONS.MANAGE_WEBHOOKS | FLUXER_PERMISSIONS.SEND_MESSAGES), true);

  const parts = buildRelayWebhookParts(makePayload({ content: "😀".repeat(400), author: { id: "u1", name: "N".repeat(200) } }), { maxLength: 500 });
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(part.content.length <= 500);
    assert.deepEqual(decodeRelayTag(part.content), { source: "discord", message_id: "m1" });
  }
  const tiny = splitMessageText("abcdefghij", 4);
  assert.deepEqual(tiny, ["abcd", "efgh", "ij"]);
});
