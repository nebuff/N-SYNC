import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import {
  createRelayServer,
  decodeRelayTag,
  encodeRelayTag,
  formatRelayedContent,
  listen,
  messageKey,
  parseEnabledPlatforms,
  parseRelayPayload,
  RecentCache,
  RelayDispatcher,
  RelayReceiver,
  relayTargets,
  resolveReplyTarget,
  stripRelayTag,
  truncateRelayedContent,
} from "../src/core.js";
import type { RelayPayload } from "../src/core.js";

function makePayload(overrides: Partial<RelayPayload> = {}): RelayPayload {
  return {
    source: "discord",
    source_message_id: "111",
    source_channel_id: "222",
    author: { id: "333", name: "Asumi" },
    content: "hello there",
    attachments: [],
    reply_to: null,
    created_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("parseRelayPayload accepts a valid payload", () => {
  const parsed = parseRelayPayload({
    source: "fluxer",
    source_message_id: 123,
    source_channel_id: "456",
    author: { id: 9, name: " Sam " },
    content: "hi",
    attachments: [{ url: "https://example.com/a.png", filename: "a.png", content_type: "image/png" }, { bad: true }],
    reply_to: { source: "discord", message_id: "789" },
  });
  assert.ok(parsed);
  assert.equal(parsed.source, "fluxer");
  assert.equal(parsed.source_message_id, "123");
  assert.equal(parsed.author.name, "Sam");
  assert.equal(parsed.attachments.length, 1);
  assert.deepEqual(parsed.reply_to, { source: "discord", message_id: "789" });
});

test("parseRelayPayload rejects malformed payloads", () => {
  assert.equal(parseRelayPayload(null), null);
  assert.equal(parseRelayPayload({ ...makePayload(), source: "slack" }), null);
  assert.equal(parseRelayPayload({ ...makePayload(), source_message_id: "" }), null);
  assert.equal(parseRelayPayload({ ...makePayload(), author: { id: "1", name: " " } }), null);
  assert.equal(parseRelayPayload({ ...makePayload(), reply_to: { source: "discord", message_id: "" } }), null);
  assert.equal(parseRelayPayload({ ...makePayload(), attachments: "nope" }), null);
});

test("relay tag round trips and is invisible", () => {
  for (const source of ["discord", "fluxer", "mooted"] as const) {
    const tag = encodeRelayTag(source, "1234567890");
    assert.deepEqual(decodeRelayTag(`hello${tag}`), { source, message_id: "1234567890" });
    assert.equal(stripRelayTag(`hello${tag}`), "hello");
    assert.ok(!tag.includes("discord"));
  }
  assert.equal(decodeRelayTag("plain text"), null);
});

test("formatted relayed content shows platform and author", () => {
  const formatted = formatRelayedContent(makePayload());
  assert.ok(formatted.startsWith("[Discord] Asumi: hello there"));

  const withTag = truncateRelayedContent(
    formatRelayedContent(makePayload({ content: `text${encodeRelayTag("discord", "111")}` })),
    2000,
    "discord",
    "111",
  );
  assert.deepEqual(decodeRelayTag(withTag), { source: "discord", message_id: "111" });
  assert.equal(stripRelayTag(withTag), "[Discord] Asumi: text");

  const attachmentOnly = formatRelayedContent(
    makePayload({ source: "mooted", content: "", attachments: [{ url: "https://example.com/a.png" }] }),
    ["https://example.com/a.png"],
  );
  assert.equal(stripRelayTag(attachmentOnly), "[Mooted] Asumi:\nhttps://example.com/a.png");
});

test("truncateRelayedContent keeps the relay tag", () => {
  const payload = makePayload({ source: "mooted", source_message_id: "555", content: "x".repeat(500) });
  const text = truncateRelayedContent(formatRelayedContent(payload), 200, "mooted", "555");
  assert.ok(text.length <= 200);
  assert.deepEqual(decodeRelayTag(text), { source: "mooted", message_id: "555" });
});

test("loop protection drops payloads from the target platform", async () => {
  let calls = 0;
  const receiver = new RelayReceiver({
    platform: "fluxer",
    send: async () => {
      calls++;
    },
  });
  const result = await receiver.handle(makePayload({ source: "fluxer" }));
  assert.deepEqual(result, { duplicate: true });
  assert.equal(calls, 0);
});

test("dedupe drops repeated source message ids and keeps different platforms apart", async () => {
  const sent: string[] = [];
  const receiver = new RelayReceiver({
    platform: "mooted",
    send: async (payload) => {
      sent.push(messageKey(payload.source, payload.source_message_id));
    },
  });
  assert.deepEqual(await receiver.handle(makePayload({ source: "discord", source_message_id: "1" })), { duplicate: false });
  assert.deepEqual(await receiver.handle(makePayload({ source: "discord", source_message_id: "1" })), { duplicate: true });
  assert.deepEqual(await receiver.handle(makePayload({ source: "fluxer", source_message_id: "1" })), { duplicate: false });
  assert.deepEqual(sent, ["discord:1", "fluxer:1"]);
});

test("a failed send is not cached, so a retry can succeed", async () => {
  let calls = 0;
  const receiver = new RelayReceiver({
    platform: "discord",
    send: async () => {
      calls++;
      if (calls === 1) throw new Error("boom");
    },
  });
  const payload = makePayload({ source: "fluxer", source_message_id: "abc" });
  await assert.rejects(() => receiver.handle(payload), /boom/);
  assert.deepEqual(await receiver.handle(payload), { duplicate: false });
  assert.equal(calls, 2);
});

test("RecentCache expires and evicts entries", () => {
  let now = 0;
  const cache = new RecentCache<string>(2, 1000, () => now);
  cache.set("a", "1");
  cache.set("b", "2");
  cache.set("c", "3");
  assert.equal(cache.size, 2);
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.get("c"), "3");
  now = 2000;
  assert.equal(cache.get("c"), undefined);
});

test("resolveReplyTarget maps origin ids to local ids", () => {
  const map = new RecentCache<string>();
  map.set("discord:D1", "F9");
  assert.equal(resolveReplyTarget({ source: "fluxer", message_id: "F1" }, "fluxer", map), "F1");
  assert.equal(resolveReplyTarget({ source: "discord", message_id: "D1" }, "fluxer", map), "F9");
  assert.equal(resolveReplyTarget({ source: "discord", message_id: "missing" }, "fluxer", map), undefined);
  assert.equal(resolveReplyTarget(null, "fluxer", map), undefined);
});

test("parseEnabledPlatforms and relayTargets", () => {
  const all = parseEnabledPlatforms("discord, fluxer");
  assert.deepEqual([...all].sort(), ["discord", "fluxer"]);
  assert.equal(parseEnabledPlatforms("").size, 3);
  assert.equal(parseEnabledPlatforms("discord,nope").size, 1);

  const targets = relayTargets({
    platform: "discord",
    enabled: all,
    env: { FLUXER_RELAY_URL: "http://custom:9000/relay" },
  });
  assert.deepEqual(targets, [{ platform: "fluxer", url: "http://custom:9000/relay" }]);
});

test("RelayDispatcher retries a 429 and then succeeds", async () => {
  const calls: string[] = [];
  const sleeps: number[] = [];
  const responses = [
    new Response("slow down", { status: 429, headers: { "retry-after": "2" } }),
    new Response(JSON.stringify({ ok: true }), { status: 200 }),
  ];
  const dispatcher = new RelayDispatcher({
    targets: [
      { platform: "discord", url: "http://discord/relay" },
      { platform: "fluxer", url: "http://fluxer/relay" },
    ],
    fetchImpl: async (input) => {
      calls.push(String(input));
      return responses.shift() as Response;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    maxAttempts: 3,
  });
  await dispatcher.dispatch(makePayload({ source: "discord" }));
  assert.deepEqual(calls, ["http://fluxer/relay", "http://fluxer/relay"]);
  assert.deepEqual(sleeps, [2000]);
});

test("RelayDispatcher retries network errors and stops after max attempts", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const dispatcher = new RelayDispatcher({
    targets: [{ platform: "mooted", url: "http://mooted/relay" }],
    fetchImpl: async () => {
      calls++;
      throw new Error("offline");
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    maxAttempts: 3,
  });
  await dispatcher.dispatch(makePayload({ source: "discord" }));
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [250, 500]);
});

test("relay server exposes health and relay endpoints", async () => {
  const sentPayloads: RelayPayload[] = [];
  const receiver = new RelayReceiver({
    platform: "discord",
    send: async (payload) => {
      sentPayloads.push(payload);
    },
  });
  const server = createRelayServer({ platform: "discord", receiver });
  await listen(server, 0, "127.0.0.1");
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, service: "discord" });

    const body = JSON.stringify(makePayload({ source: "fluxer" }));
    const first = await fetch(`${base}/relay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, duplicate: false });

    const second = await fetch(`${base}/relay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    assert.deepEqual(await second.json(), { ok: true, duplicate: true });
    assert.equal(sentPayloads.length, 1);

    const loop = await fetch(`${base}/relay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makePayload({ source: "discord", source_message_id: "new" })),
    });
    assert.deepEqual(await loop.json(), { ok: true, duplicate: true });

    const invalid = await fetch(`${base}/relay`, { method: "POST", body: "not json" });
    assert.equal(invalid.status, 400);

    const missing = await fetch(`${base}/nope`);
    assert.equal(missing.status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
