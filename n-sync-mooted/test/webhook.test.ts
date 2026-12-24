import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  buildRelayWebhookParts,
  decodeRelayTag,
  isRelayLoopMessage,
  WebhookFallbackError,
} from "../src/core.js";
import type { RelayPayload } from "../src/core.js";
import {
  MOOTED_WEBHOOK_CONTENT_LIMIT,
  MOOTED_WEBHOOK_NAME,
  MOOTED_WEBHOOK_NOTICE,
  MootedWebhookClient,
  mootedWebhookAvatarUrl,
  mootedWebhookBody,
} from "../src/webhook.js";
import { Store } from "../src/store.js";

function makePayload(overrides: Partial<RelayPayload> = {}): RelayPayload {
  return {
    source: "discord",
    source_guild_id: "g1",
    source_message_id: "m1",
    source_channel_id: "c1",
    author: {
      id: "u1",
      name: "Dana",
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
  json?: Record<string, unknown>;
}

function makeClient(handler: (request: RecordedRequest) => Response, maxAttempts = 3) {
  const store = new Store(new DatabaseSync(":memory:"));
  const requests: RecordedRequest[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const client = new MootedWebhookClient({
    token: "mooted-secret",
    baseUrl: "https://mooted.test/api/v1",
    store,
    maxAttempts,
    log: (line) => logs.push(line),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetchImpl: async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = init?.body ?? null;
      const request: RecordedRequest = {
        url: String(input),
        method: init?.method ?? "GET",
        authorization: headers.Authorization ?? headers.authorization ?? null,
        contentType: headers["content-type"] ?? headers["Content-Type"] ?? null,
      };
      if (typeof body === "string") request.json = JSON.parse(body) as Record<string, unknown>;
      requests.push(request);
      return handler(request);
    },
  });
  return { client, store, requests, logs, sleeps };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("Mooted webhook creates with bot auth and name only, caches it and sends as the origin sender", async () => {
  let sentCount = 0;
  const { client, store, requests } = makeClient((request) => {
    if (request.url === "https://mooted.test/api/v1/channels/100/webhooks" && request.method === "POST") {
      return jsonResponse(
        {
          id: 12,
          communityId: 42,
          channelId: 100,
          name: "N-SYNC",
          token: "WEBHOOK_TOKEN",
          url: "https://mooted.test/api/webhooks/WEBHOOK_TOKEN",
        },
        201,
      );
    }
    if (request.url.startsWith("https://mooted.test/api/webhooks/WEBHOOK_TOKEN?wait=true")) {
      sentCount++;
      return jsonResponse({ id: 200 + sentCount, content: "hello" }, 200);
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const firstId = await client.deliver(makePayload(), "42", "100", [], { maxLength: MOOTED_WEBHOOK_CONTENT_LIMIT });
  assert.equal(firstId, "201");
  const create = requests[0];
  assert.equal(create.url, "https://mooted.test/api/v1/channels/100/webhooks");
  assert.equal(create.authorization, "Bot mooted-secret");
  assert.equal(create.contentType, "application/json");
  assert.deepEqual(create.json, { name: MOOTED_WEBHOOK_NAME });
  assert.equal(MOOTED_WEBHOOK_NAME, "N-SYNC");
  assert.deepEqual({ ...store.getWebhook("mooted", "42", "100") }, {
    platform: "mooted",
    guild_id: "42",
    channel_id: "100",
    webhook_id: "12",
    token: "WEBHOOK_TOKEN",
  });

  const execute = requests[1];
  assert.equal(execute.url, "https://mooted.test/api/webhooks/WEBHOOK_TOKEN?wait=true");
  assert.equal(execute.method, "POST");
  // The webhook token is in the URL: no bot auth header.
  assert.equal(execute.authorization, null);
  assert.equal(execute.contentType, "application/json");
  assert.equal(execute.json?.username, "Dana");
  assert.equal(execute.json?.avatar_url, "https://cdn.discordapp.com/avatars/1/hash.png");
  assert.ok(String(execute.json?.content).includes("hello from Discord"));
  assert.ok(!/via\s+Discord/i.test(String(execute.json?.content)));

  // Second message reuses the webhook. A non-HTTPS avatar is dropped.
  const before = requests.length;
  await client.deliver(
    makePayload({
      source_message_id: "m2",
      author: { id: "u2", name: "Lee", avatar_url: "http://insecure.test/a.png" },
      content: "second",
    }),
    "42",
    "100",
    [],
    { maxLength: MOOTED_WEBHOOK_CONTENT_LIMIT },
  );
  assert.equal(requests.length, before + 1);
  assert.equal(requests.filter((r) => r.url.endsWith("/webhooks")).length, 1);
  assert.equal(requests[before].json?.username, "Lee");
  assert.equal("avatar_url" in (requests[before].json ?? {}), false);
});

test("Mooted webhook draws the quote, sends attachments as links and splits long text under 2000 characters", async () => {
  const { client, requests } = makeClient((request) => {
    if (request.url.endsWith("/channels/100/webhooks")) {
      return jsonResponse({ id: 12, token: "TOK", url: "https://mooted.test/api/webhooks/TOK" }, 201);
    }
    if (request.url.startsWith("https://mooted.test/api/webhooks/TOK")) return jsonResponse({ id: 500 });
    return jsonResponse({}, 500);
  });
  const longBody = "word ".repeat(800).trim();
  const id = await client.deliver(
    makePayload({
      content: longBody,
      reply_to: { source: "fluxer", message_id: "f9", author_name: "Alice", content: "quoted text" },
    }),
    "42",
    "100",
    [],
    {
      maxLength: MOOTED_WEBHOOK_CONTENT_LIMIT,
      extraLines: ["[shot.png](https://cdn.example.com/shot.png)"],
    },
  );
  assert.equal(id, "500");
  const executes = requests.filter((r) => r.url.startsWith("https://mooted.test/api/webhooks/TOK"));
  assert.ok(executes.length >= 3);
  const first = String(executes[0].json?.content);
  assert.ok(first.startsWith("> **Alice**\n> quoted text\n"));
  let joined = "";
  for (const request of executes) {
    const content = String(request.json?.content);
    assert.ok(content.length <= MOOTED_WEBHOOK_CONTENT_LIMIT);
    assert.deepEqual(decodeRelayTag(content), { source: "discord", message_id: "m1" });
    assert.equal(request.json?.username, "Dana");
    assert.ok(!/via\s+(Discord|Fluxer|Mooted)/i.test(content));
    joined += `${content}\n`;
  }
  for (const word of longBody.split(" ")) assert.ok(joined.includes(word));
  // Attachments are sent as links in the content because Mooted webhooks take no files.
  assert.ok(joined.includes("[shot.png](https://cdn.example.com/shot.png)"));
});

test("Mooted webhook retries a 429 after Retry-After 60 and recreates a deleted webhook", async () => {
  {
    let calls = 0;
    const { client, requests, sleeps } = makeClient((request) => {
      if (request.url.endsWith("/channels/100/webhooks")) {
        return jsonResponse({ id: 12, token: "TOK", url: "https://mooted.test/api/webhooks/TOK" }, 201);
      }
      calls++;
      if (calls === 1) return jsonResponse({ error: "rate limited" }, 429, { "retry-after": "60" });
      return jsonResponse({ id: 700 }, 200);
    });
    await client.deliver(makePayload(), "42", "100", [], { maxLength: MOOTED_WEBHOOK_CONTENT_LIMIT });
    assert.equal(requests.filter((r) => r.url.startsWith("https://mooted.test/api/webhooks/TOK")).length, 2);
    assert.deepEqual(sleeps, [60000]);
  }
  {
    let creates = 0;
    const { client, store, requests } = makeClient((request) => {
      if (request.url.endsWith("/channels/100/webhooks")) {
        creates++;
        return jsonResponse({ id: 99, token: "NEWTOK", url: "https://mooted.test/api/webhooks/NEWTOK" }, 201);
      }
      if (request.url.startsWith("https://mooted.test/api/webhooks/OLDTOK")) {
        return jsonResponse({ error: "Unknown webhook token" }, 404);
      }
      if (request.url.startsWith("https://mooted.test/api/webhooks/NEWTOK")) return jsonResponse({ id: 701 });
      return jsonResponse({}, 500);
    });
    store.saveWebhook({ platform: "mooted", guildId: "42", channelId: "100", webhookId: "1", token: "OLDTOK" });
    const id = await client.deliver(makePayload(), "42", "100", [], { maxLength: MOOTED_WEBHOOK_CONTENT_LIMIT });
    assert.equal(id, "701");
    assert.equal(creates, 1);
    assert.equal(store.getWebhook("mooted", "42", "100")?.token, "NEWTOK");
    assert.equal(requests.filter((r) => r.url.startsWith("https://mooted.test/api/webhooks/OLDTOK")).length, 1);
    assert.equal(requests.filter((r) => r.url.startsWith("https://mooted.test/api/webhooks/NEWTOK")).length, 1);
  }
});

test("Mooted webhook falls back with one notice on 403 and logs the status and body", async () => {
  const { client, store, requests, logs } = makeClient((request) => {
    if (request.url.endsWith("/channels/100/webhooks")) {
      return jsonResponse({ error: "Missing permissions.", code: "MISSING_PERMISSIONS" }, 403);
    }
    if (request.url.endsWith("/channels/100/messages")) return jsonResponse({ id: 900 }, 201);
    return jsonResponse({}, 500);
  });
  await assert.rejects(
    client.deliver(makePayload(), "42", "100", [], { maxLength: MOOTED_WEBHOOK_CONTENT_LIMIT }),
    (error: unknown) => error instanceof WebhookFallbackError,
  );
  await assert.rejects(
    client.deliver(makePayload({ source_message_id: "m2" }), "42", "100", [], {
      maxLength: MOOTED_WEBHOOK_CONTENT_LIMIT,
    }),
    (error: unknown) => error instanceof WebhookFallbackError,
  );
  const notices = requests.filter((r) => r.url.endsWith("/channels/100/messages"));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].authorization, "Bot mooted-secret");
  assert.equal(notices[0].json?.content, MOOTED_WEBHOOK_NOTICE);
  assert.ok(MOOTED_WEBHOOK_NOTICE.includes("Manage webhooks"));
  assert.equal(store.getWebhook("mooted", "42", "100"), undefined);
  const failed = logs.find((line) => line.includes("webhook create failed"));
  assert.ok(failed);
  assert.ok(failed!.includes("status=403"));
  assert.ok(failed!.includes("MISSING_PERMISSIONS"));
  assert.ok(failed!.includes("Manage webhooks"));
});

test("Mooted webhook helpers and loop skip for webhook messages", () => {
  assert.equal(mootedWebhookAvatarUrl("https://a.test/x.png"), "https://a.test/x.png");
  assert.equal(mootedWebhookAvatarUrl("http://a.test/x.png"), undefined);
  assert.equal(mootedWebhookAvatarUrl(`https://a.test/${"x".repeat(2050)}`), undefined);
  assert.equal(mootedWebhookAvatarUrl(undefined), undefined);
  assert.deepEqual(mootedWebhookBody({ username: "Sam", content: "hi", files: [] }), {
    content: "hi",
    username: "Sam",
  });
  assert.deepEqual(
    mootedWebhookBody({
      username: "Sam",
      avatarUrl: "http://a.test/x.png",
      content: "hi",
      files: [],
    }),
    { content: "hi", username: "Sam" },
  );

  // Mooted gateway messages from webhooks carry webhookId and must be skipped.
  assert.equal(isRelayLoopMessage({ webhookId: 12, authorBot: 1 }), true);
  assert.equal(isRelayLoopMessage({ webhookId: "12" }), true);
  assert.equal(isRelayLoopMessage({ webhookId: null, authorBot: 0 }), false);

  const parts = buildRelayWebhookParts(
    makePayload({ content: "😀".repeat(1100), author: { id: "u1", name: "N".repeat(200) } }),
    { maxLength: 2000 },
  );
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(part.content.length <= 2000);
    assert.deepEqual(decodeRelayTag(part.content), { source: "discord", message_id: "m1" });
  }
});
