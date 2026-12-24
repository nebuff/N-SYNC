import test from "node:test";
import assert from "node:assert/strict";
import { buildMootedRelayEmbed } from "../src/embed.js";
import { MootedClient } from "../src/client.js";
import { decodeRelayTag, decodeRelayTagFromEmbeds, EMBED_LIMITS } from "../src/core.js";
import type { RelayPayload } from "../src/core.js";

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

test("Mooted embed shows the author, avatar and text with no visible platform marker", () => {
  const payload = makePayload();
  const embed = buildMootedRelayEmbed(payload);
  assert.equal(embed.author.name, "Dana");
  assert.equal(embed.author.icon_url, "https://cdn.discordapp.com/avatars/1/hash.png");
  assert.equal("footer" in embed, false);
  assert.ok(!embed.description.includes("via "));
  assert.equal(embed.color, 0x5865f2);
  assert.equal(embed.timestamp, payload.created_at);
  assert.ok(embed.description.includes("hello from Discord"));
  assert.deepEqual(decodeRelayTag(embed.description), { source: "discord", message_id: "m1" });
  assert.deepEqual(decodeRelayTagFromEmbeds([embed]), { source: "discord", message_id: "m1" });
  assert.equal(embed.fields, undefined);
});

test("Mooted embed adds a reply quote and drops non-HTTPS icons and images", () => {
  const embed = buildMootedRelayEmbed(
    makePayload({
      author: { id: "u1", name: "Dana", avatar_url: "http://insecure.example.com/a.png" },
      reply_to: {
        source: "fluxer",
        message_id: "f3",
        author_name: "Lee",
        content: "the original message",
      },
      attachments: [
        { url: "http://insecure.example.com/pic.png", filename: "pic.png", content_type: "image/png" },
        { url: "https://cdn.example.com/doc.pdf", filename: "doc.pdf", content_type: "application/pdf" },
      ],
    }),
  );
  assert.equal("icon_url" in embed.author, false);
  assert.equal(embed.image, undefined);
  assert.ok(embed.description.includes("[pic.png](http://insecure.example.com/pic.png)"));
  assert.ok(embed.description.includes("[doc.pdf](https://cdn.example.com/doc.pdf)"));
  assert.equal(embed.fields?.length, 1);
  assert.equal(embed.fields?.[0].name, "↪ Replying to Lee");
  assert.equal(embed.fields?.[0].value, "> the original message");
});

test("Mooted embed shows an HTTPS image attachment by URL and links other files", () => {
  const embed = buildMootedRelayEmbed(
    makePayload({
      attachments: [
        { url: "https://cdn.example.com/pic.png", filename: "pic.png", content_type: "image/png" },
        { url: "https://cdn.example.com/doc.pdf", filename: "doc.pdf", content_type: "application/pdf" },
      ],
    }),
  );
  assert.equal(embed.image?.url, "https://cdn.example.com/pic.png");
  assert.ok(embed.description.includes("[doc.pdf](https://cdn.example.com/doc.pdf)"));
  assert.ok(!embed.description.includes("pic.png"));
});

test("Mooted embed truncates long text and reply quotes safely", () => {
  const embed = buildMootedRelayEmbed(
    makePayload({
      content: "z".repeat(9_000),
      author: { id: "u1", name: "N".repeat(400) },
      reply_to: {
        source: "discord",
        message_id: "d2",
        author_name: "R".repeat(400),
        content: "q".repeat(3_000),
      },
    }),
  );
  assert.ok(embed.description.length <= EMBED_LIMITS.description);
  assert.ok(embed.description.startsWith("zzzz"));
  assert.ok(embed.description.includes("…"));
  assert.deepEqual(decodeRelayTag(embed.description), { source: "discord", message_id: "m1" });
  assert.ok(embed.author.name.length <= EMBED_LIMITS.authorName);
  assert.ok((embed.fields?.[0].name.length ?? 0) <= EMBED_LIMITS.fieldName);
  assert.ok((embed.fields?.[0].value.length ?? 0) <= EMBED_LIMITS.fieldValue);
  const total =
    embed.author.name.length +
    embed.description.length +
    (embed.footer?.text.length ?? 0) +
    (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);
  assert.ok(total <= EMBED_LIMITS.total);
});

test("MootedClient sends embeds and reads a single message for reply quotes", async () => {
  const requests: { url: string; method: string; body: unknown }[] = [];
  const client = new MootedClient({
    token: "secret",
    baseUrl: "https://mooted.test/api/v1",
    fetchImpl: async (input, init) => {
      requests.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify({ id: 500, channelId: 100 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const embed = buildMootedRelayEmbed(makePayload());
  await client.sendMessage(100, {
    embeds: [embed],
    replyToId: 200,
    allowedMentions: { parse: [] },
    idempotencyKey: "n-sync:discord:m1:100",
  });
  assert.equal(requests[0].url, "https://mooted.test/api/v1/channels/100/messages");
  assert.equal(requests[0].method, "POST");
  assert.deepEqual(requests[0].body, {
    embeds: [embed],
    replyToId: 200,
    allowed_mentions: { parse: [] },
  });

  await client.getMessage(100, 200);
  assert.equal(requests[1].url, "https://mooted.test/api/v1/channels/100/messages/200");
  assert.equal(requests[1].method, "GET");
});
