import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import {
  createRelayServer,
  decodeRelayTag,
  decodeRelayTagFromEmbeds,
  encodeRelayTag,
  formatRelayedContent,
  listen,
  parseRelayPayload,
  planRelayTargets,
  RecentCache,
  RelayDispatcher,
  RelayReceiver,
  stripRelayTag,
  truncateRelayedContent,
  truncateText,
} from "../src/core.js";
import type { RelayPayload } from "../src/core.js";

function makePayload(overrides: Partial<RelayPayload> = {}): RelayPayload {
  return {
    source: "discord",
    source_guild_id: "g1",
    source_message_id: "m1",
    source_channel_id: "c1",
    author: { id: "u1", name: "Sam" },
    content: "hello",
    attachments: [],
    reply_to: null,
    created_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("relay tag encodes, decodes and strips cleanly", () => {
  const tag = encodeRelayTag("fluxer", "123456");
  assert.deepEqual(decodeRelayTag(`hello ${tag}`), { source: "fluxer", message_id: "123456" });
  assert.equal(stripRelayTag(`hello ${tag}`), "hello");
  assert.equal(decodeRelayTag("plain text"), null);
});

test("truncateRelayedContent keeps the origin tag", () => {
  const long = "x".repeat(3000);
  const text = truncateRelayedContent(long, 2000, "mooted", "42");
  assert.ok(text.length <= 2000);
  assert.deepEqual(decodeRelayTag(text), { source: "mooted", message_id: "42" });
  assert.ok(stripRelayTag(text).startsWith("xxx"));
});

test("formatRelayedContent adds platform and author", () => {
  assert.equal(formatRelayedContent(makePayload({ content: "hi" })), "[Discord] Sam: hi");
  assert.equal(
    formatRelayedContent(makePayload({ content: "", attachments: [] }), ["https://example.com/a.png"]),
    "[Discord] Sam:\nhttps://example.com/a.png",
  );
});

test("parseRelayPayload validates required fields and target fields", () => {
  const parsed = parseRelayPayload({
    ...makePayload(),
    target_guild_id: "g2",
    target_channel_id: "c2",
  });
  assert.ok(parsed);
  assert.equal(parsed.source_guild_id, "g1");
  assert.equal(parsed.target_guild_id, "g2");
  assert.equal(parsed.target_channel_id, "c2");

  const { source_guild_id: _missing, ...withoutGuild } = makePayload();
  assert.equal(parseRelayPayload(withoutGuild), null);
  assert.equal(parseRelayPayload({ ...makePayload(), source: "nope" }), null);
});

test("parseRelayPayload keeps the author avatar and one-level reply quote", () => {
  const parsed = parseRelayPayload({
    ...makePayload(),
    author: { id: "u1", name: "Sam", avatar_url: "https://cdn.example.com/a.png" },
    reply_to: {
      source: "fluxer",
      message_id: "f7",
      author_name: "Alice",
      author_avatar_url: "https://cdn.example.com/b.png",
      content: "quoted text",
    },
  });
  assert.ok(parsed);
  assert.equal(parsed.author.avatar_url, "https://cdn.example.com/a.png");
  assert.deepEqual(parsed.reply_to, {
    source: "fluxer",
    message_id: "f7",
    author_name: "Alice",
    author_avatar_url: "https://cdn.example.com/b.png",
    content: "quoted text",
  });

  const unsafe = parseRelayPayload({
    ...makePayload(),
    author: { id: "u1", name: "Sam", avatar_url: "javascript:alert(1)" },
    reply_to: {
      source: "fluxer",
      message_id: "f8",
      author_name: "Alice",
      author_avatar_url: "not a url",
    },
  });
  assert.ok(unsafe);
  assert.equal("avatar_url" in unsafe.author, false);
  assert.equal(unsafe.reply_to?.author_name, "Alice");
  assert.equal("author_avatar_url" in (unsafe.reply_to ?? {}), false);
});

test("decodeRelayTagFromEmbeds finds tags in embed descriptions and fields", () => {
  const tag = encodeRelayTag("discord", "77");
  assert.deepEqual(decodeRelayTagFromEmbeds([{ description: `hello ${tag}` }]), {
    source: "discord",
    message_id: "77",
  });
  assert.deepEqual(
    decodeRelayTagFromEmbeds([{ description: "plain", fields: [{ value: `quote ${tag}` }] }]),
    { source: "discord", message_id: "77" },
  );
  assert.equal(decodeRelayTagFromEmbeds([{ description: "plain text" }]), null);
  assert.deepEqual(decodeRelayTagFromEmbeds([{ description: "text", author: { name: tag } }]), {
    source: "discord",
    message_id: "77",
  });
  assert.deepEqual(decodeRelayTagFromEmbeds([{ footer: { text: `footer ${tag}` } }]), {
    source: "discord",
    message_id: "77",
  });
});

test("truncateText keeps the UTF-16 length and does not split emoji", () => {
  assert.equal(truncateText("hello", 10), "hello");
  assert.equal(truncateText("hello", 4), "hel…");
  const emoji = "🙂".repeat(10);
  const cut = truncateText(emoji, 7);
  assert.ok(cut.length <= 7);
  assert.ok(cut.endsWith("…"));
  assert.equal(truncateText("abc", 0), "");
});

test("planRelayTargets skips the origin server and channel and removes duplicates", () => {
  const payload = makePayload({ source: "discord", source_guild_id: "g1", source_channel_id: "c1" });
  const targets = planRelayTargets(payload, [
    { platform: "discord", guild_id: "g1", channel_id: "c1" },
    { platform: "discord", guild_id: "g1", channel_id: "c9" },
    { platform: "discord", guild_id: "g2", channel_id: "c2" },
    { platform: "fluxer", guild_id: "g3", channel_id: "c3" },
    { platform: "fluxer", guild_id: "g3", channel_id: "c3" },
  ]);
  assert.deepEqual(
    targets.map((t) => `${t.platform}:${t.guild_id}:${t.channel_id}`),
    ["discord:g2:c2", "fluxer:g3:c3"],
  );
});

test("RelayDispatcher posts one request per destination with the target channel", async () => {
  const calls: { url: string; body: RelayPayload }[] = [];
  const dispatcher = new RelayDispatcher({
    targets: [
      { platform: "fluxer", url: "http://fluxer/relay" },
      { platform: "mooted", url: "http://mooted/relay" },
    ],
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) as RelayPayload });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  await dispatcher.dispatch(makePayload({ source: "discord" }), [
    { platform: "fluxer", guild_id: "gf", channel_id: "cf" },
    { platform: "mooted", guild_id: "gm", channel_id: "cm" },
  ]);
  assert.equal(calls.length, 2);
  const fluxerCall = calls.find((call) => call.url === "http://fluxer/relay");
  assert.equal(fluxerCall?.body.target_channel_id, "cf");
  assert.equal(fluxerCall?.body.target_guild_id, "gf");
  const mootedCall = calls.find((call) => call.url === "http://mooted/relay");
  assert.equal(mootedCall?.body.target_channel_id, "cm");
});

test("RelayDispatcher retries 429 responses and reports to the right platform", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const dispatcher = new RelayDispatcher({
    targets: [{ platform: "fluxer", url: "http://fluxer/relay" }],
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return new Response("slow", { status: 429, headers: { "retry-after": "2" } });
      return new Response("{}", { status: 200 });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    maxAttempts: 3,
  });
  await dispatcher.dispatch(makePayload(), [{ platform: "fluxer", guild_id: "g", channel_id: "c" }]);
  assert.equal(calls, 2);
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
  await dispatcher.dispatch(makePayload(), [{ platform: "mooted", guild_id: "g", channel_id: "c" }]);
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [250, 500]);
});

test("RelayReceiver drops own-platform payloads, verifies pairs and dedupes per target", async () => {
  const sent: RelayPayload[] = [];
  let allowed = true;
  const receiver = new RelayReceiver({
    platform: "discord",
    send: async (payload) => {
      sent.push(payload);
    },
    verify: () => allowed,
  });

  const own = await receiver.handle(
    makePayload({ source: "discord", target_guild_id: "g2", target_channel_id: "c2" }),
  );
  assert.equal(own.duplicate, true);

  const payload = makePayload({
    source: "fluxer",
    target_guild_id: "g2",
    target_channel_id: "c2",
  });
  allowed = false;
  assert.equal((await receiver.handle(payload)).duplicate, true);
  assert.equal(sent.length, 0);

  allowed = true;
  assert.equal((await receiver.handle(payload)).duplicate, false);
  assert.equal((await receiver.handle(payload)).duplicate, true);
  assert.equal(sent.length, 1);

  // Another target channel with the same origin message is not a duplicate.
  const otherTarget = { ...payload, target_channel_id: "c3" };
  assert.equal((await receiver.handle(otherTarget)).duplicate, false);
  assert.equal(sent.length, 2);
});

test("RelayReceiver releases the dedupe key when send fails", async () => {
  let attempts = 0;
  const receiver = new RelayReceiver({
    platform: "discord",
    send: async () => {
      attempts++;
      if (attempts === 1) throw new Error("send failed");
    },
  });
  const payload = makePayload({ source: "fluxer", target_guild_id: "g2", target_channel_id: "c2" });
  await assert.rejects(() => receiver.handle(payload), /send failed/);
  assert.deepEqual(await receiver.handle(payload), { duplicate: false });
  assert.equal(attempts, 2);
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

    const body = JSON.stringify(
      makePayload({ source: "fluxer", target_guild_id: "g2", target_channel_id: "c2" }),
    );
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
      body: JSON.stringify(
        makePayload({
          source: "discord",
          source_message_id: "new",
          target_guild_id: "g2",
          target_channel_id: "c2",
        }),
      ),
    });
    assert.deepEqual(await loop.json(), { ok: true, duplicate: true });

    const missingTarget = await fetch(`${base}/relay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makePayload({ source: "fluxer" })),
    });
    assert.equal(missingTarget.status, 400);

    const invalid = await fetch(`${base}/relay`, { method: "POST", body: "not json" });
    assert.equal(invalid.status, 400);

    const missing = await fetch(`${base}/nope`);
    assert.equal(missing.status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("RecentCache expires entries", () => {
  let now = 0;
  const cache = new RecentCache<string>(10, 100, () => now);
  cache.set("a", "1");
  assert.equal(cache.get("a"), "1");
  now = 101;
  assert.equal(cache.get("a"), undefined);
});
