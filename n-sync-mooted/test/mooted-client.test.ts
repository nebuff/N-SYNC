import test from "node:test";
import assert from "node:assert/strict";
import { MootedApiError, MootedClient } from "../src/client.js";

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeClient(responses: (Response | (() => Response))[], overrides: { sleep?: (ms: number) => Promise<void> } = {}) {
  const requests: CapturedRequest[] = [];
  const sleeps: number[] = [];
  const client = new MootedClient({
    token: "mbot_test_token",
    baseUrl: "https://mooted.test/api/v1/",
    fetchImpl: async (input, init) => {
      requests.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const next = responses.shift();
      if (!next) throw new Error("unexpected request");
      return typeof next === "function" ? next() : next;
    },
    sleep:
      overrides.sleep ??
      (async (ms) => {
        sleeps.push(ms);
      }),
    maxRetries: 2,
  });
  return { client, requests, sleeps };
}

test("sendMessage posts JSON with bot auth and idempotency key", async () => {
  const { client, requests } = makeClient([
    jsonResponse({ id: 205, channelId: 100, content: "hello" }, 201),
  ]);
  const sent = await client.sendMessage(100, {
    content: "hello",
    replyToId: 200,
    allowedMentions: { parse: [] },
    idempotencyKey: "n-sync:discord:1",
  });
  assert.equal(sent.id, 205);
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.url, "https://mooted.test/api/v1/channels/100/messages");
  assert.equal(request.method, "POST");
  assert.equal(request.headers.Authorization, "Bot mbot_test_token");
  assert.equal(request.headers["content-type"], "application/json");
  assert.equal(request.headers["Idempotency-Key"], "n-sync:discord:1");
  assert.deepEqual(request.body, {
    content: "hello",
    replyToId: 200,
    allowed_mentions: { parse: [] },
  });
});

test("getHistory reads message history with query params", async () => {
  const { client, requests } = makeClient([
    jsonResponse({ messages: [{ id: 202, content: "new" }, { id: 200, content: "old" }] }),
  ]);
  const messages = await client.getHistory(100, { limit: 50, before: 200 });
  assert.deepEqual(messages.map((message) => message.id), [202, 200]);
  assert.equal(requests[0].url, "https://mooted.test/api/v1/channels/100/messages?limit=50&before=200");
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].headers.Authorization, "Bot mbot_test_token");
});

test("gateway info and long-poll events", async () => {
  const { client, requests } = makeClient([
    jsonResponse({ transport: "long-poll", cursor: 1500, bot: { messageContent: true } }),
    jsonResponse({
      events: [{ id: 1501, type: "MESSAGE_CREATE", data: { id: 200, channelId: 100, content: "hi" } }],
      cursor: 1501,
    }),
  ]);
  const gateway = await client.getGateway();
  assert.equal(gateway.cursor, 1500);

  const result = await client.getGatewayEvents(1500);
  assert.equal(result.cursor, 1501);
  assert.equal(result.events[0].type, "MESSAGE_CREATE");
  assert.equal(requests[0].url, "https://mooted.test/api/v1/gateway");
  assert.equal(requests[1].url, "https://mooted.test/api/v1/gateway/events?after=1500");
});

test("429 waits Retry-After and retries", async () => {
  const { client, requests, sleeps } = makeClient([
    jsonResponse({ error: "REST budget exceeded." }, 429, { "retry-after": "2" }),
    jsonResponse({ id: 300, content: "after retry" }, 201),
  ]);
  const sent = await client.sendMessage(100, { content: "after retry" });
  assert.equal(sent.id, 300);
  assert.equal(requests.length, 2);
  assert.deepEqual(sleeps, [2000]);
  assert.deepEqual(requests[1].body, { content: "after retry" });
});

test("429 uses retry_after from the JSON body when present", async () => {
  const { client, sleeps } = makeClient([
    jsonResponse({ error: "Slowmode", retry_after: 0.5 }, 429),
    jsonResponse({ id: 301 }, 201),
  ]);
  await client.sendMessage(100, { content: "hello" });
  assert.deepEqual(sleeps, [500]);
});

test("a 429 that keeps failing stops after maxRetries and throws", async () => {
  const { client, requests, sleeps } = makeClient([
    jsonResponse({ error: "limit" }, 429, { "retry-after": "1" }),
    jsonResponse({ error: "limit" }, 429, { "retry-after": "1" }),
    jsonResponse({ error: "limit" }, 429, { "retry-after": "1" }),
  ]);
  await assert.rejects(
    () => client.sendMessage(100, { content: "hello" }),
    (error: unknown) => error instanceof MootedApiError && error.status === 429,
  );
  assert.equal(requests.length, 3);
  assert.deepEqual(sleeps, [1000, 1000]);
});

test("other API errors throw MootedApiError with code and status", async () => {
  const { client } = makeClient([
    jsonResponse({ error: "Missing channel access or permission.", code: "MISSING_PERMISSIONS" }, 403),
  ]);
  await assert.rejects(
    () => client.getHistory(100),
    (error: unknown) =>
      error instanceof MootedApiError &&
      error.status === 403 &&
      error.code === "MISSING_PERMISSIONS" &&
      /403/.test(error.message),
  );
});

test("getCurrentUser returns the bot user", async () => {
  const { client, requests } = makeClient([jsonResponse({ id: 321, username: "orbit#0001" })]);
  const user = await client.getCurrentUser();
  assert.equal(user.id, 321);
  assert.equal(requests[0].url, "https://mooted.test/api/v1/users/@me");
});
