import test from "node:test";
import assert from "node:assert/strict";
import { buildDiscordRelayEmbed } from "../src/embed.js";
import { decodeRelayTag, decodeRelayTagFromEmbeds, EMBED_LIMITS } from "../src/core.js";
import type { RelayPayload } from "../src/core.js";

function makePayload(overrides: Partial<RelayPayload> = {}): RelayPayload {
  return {
    source: "fluxer",
    source_guild_id: "g1",
    source_message_id: "m1",
    source_channel_id: "c1",
    author: {
      id: "u1",
      name: "Sam",
      avatar_url: "https://cdn.example.com/avatars/sam.png",
    },
    content: "hello from Fluxer",
    attachments: [],
    reply_to: null,
    created_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("Discord embed shows the author, avatar and text with no visible platform marker", () => {
  const payload = makePayload();
  const embed = buildDiscordRelayEmbed(payload);
  assert.equal(embed.author.name, "Sam");
  assert.equal(embed.author.icon_url, "https://cdn.example.com/avatars/sam.png");
  assert.equal("footer" in embed, false);
  assert.ok(!embed.description.includes("via "));
  assert.equal(embed.color, 0x4641d9);
  assert.equal(embed.timestamp, payload.created_at);
  assert.ok(embed.description.includes("hello from Fluxer"));
  assert.deepEqual(decodeRelayTag(embed.description), { source: "fluxer", message_id: "m1" });
  assert.deepEqual(decodeRelayTagFromEmbeds([embed]), { source: "fluxer", message_id: "m1" });
  assert.equal(embed.fields, undefined);
  assert.equal(embed.image, undefined);
});

test("Discord embed skips a missing or invalid avatar without breaking", () => {
  const embed = buildDiscordRelayEmbed(
    makePayload({ author: { id: "u1", name: "Sam" } }),
  );
  assert.equal(embed.author.name, "Sam");
  assert.equal("icon_url" in embed.author, false);

  const bad = buildDiscordRelayEmbed(
    makePayload({ author: { id: "u1", name: "Sam", avatar_url: "javascript:alert(1)" } }),
  );
  assert.equal("icon_url" in bad.author, false);
});

test("Discord embed adds a one-level reply quote field with author and text", () => {
  const embed = buildDiscordRelayEmbed(
    makePayload({
      reply_to: {
        source: "discord",
        message_id: "d9",
        author_name: "Alice",
        author_avatar_url: "https://cdn.discordapp.com/avatars/1/a.png",
        content: "original text\nsecond line",
      },
    }),
  );
  assert.equal(embed.fields?.length, 1);
  assert.equal(embed.fields?.[0].name, "↪ Replying to Alice");
  assert.equal(embed.fields?.[0].value, "> original text\n> second line");
  assert.equal(embed.fields?.[0].inline, false);
});

test("Discord embed relays an image attachment and links other files", () => {
  const payload = makePayload({
    attachments: [
      { url: "https://cdn.example.com/pic.png", filename: "my pic.png", content_type: "image/png" },
      { url: "https://cdn.example.com/report.pdf", filename: "report.pdf", content_type: "application/pdf" },
    ],
  });
  const embed = buildDiscordRelayEmbed(payload);
  assert.equal(embed.image?.url, "https://cdn.example.com/pic.png");
  assert.ok(embed.description.includes("[report.pdf](https://cdn.example.com/report.pdf)"));
  assert.ok(!embed.description.includes("my pic.png"));

  const uploaded = buildDiscordRelayEmbed(payload, { uploadedImageName: "my_pic.png" });
  assert.equal(uploaded.image?.url, "attachment://my_pic.png");
  assert.ok(uploaded.description.includes("[report.pdf](https://cdn.example.com/report.pdf)"));
});

test("Discord embed keeps extra lines for attachments that could not be copied", () => {
  const embed = buildDiscordRelayEmbed(
    makePayload({
      attachments: [{ url: "https://cdn.example.com/pic.png", content_type: "image/png" }],
    }),
    { extraLines: ["https://cdn.example.com/pic.png"] },
  );
  assert.ok(embed.description.includes("https://cdn.example.com/pic.png"));
  assert.deepEqual(decodeRelayTag(embed.description), { source: "fluxer", message_id: "m1" });
});

test("Discord embed truncates long text, reply quotes and names safely", () => {
  const longBody = "x".repeat(10_000);
  const embed = buildDiscordRelayEmbed(
    makePayload({
      content: longBody,
      author: { id: "u1", name: "N".repeat(400) },
      reply_to: {
        source: "fluxer",
        message_id: "f2",
        author_name: "R".repeat(400),
        content: "q".repeat(5_000),
      },
      attachments: [
        { url: "https://cdn.example.com/pic.png", filename: "pic.png", content_type: "image/png" },
        { url: "https://cdn.example.com/a.pdf", filename: "a.pdf" },
        { url: "https://cdn.example.com/b.pdf", filename: "b.pdf" },
      ],
    }),
  );
  assert.ok(embed.description.length <= EMBED_LIMITS.description);
  assert.ok(embed.description.startsWith("xxxx"));
  assert.ok(embed.description.includes("…"));
  assert.ok(embed.description.includes("[a.pdf]("));
  assert.deepEqual(decodeRelayTag(embed.description), { source: "fluxer", message_id: "m1" });
  assert.ok(embed.author.name.length <= EMBED_LIMITS.authorName);
  assert.equal(embed.fields?.length, 1);
  assert.ok((embed.fields?.[0].name.length ?? 0) <= EMBED_LIMITS.fieldName);
  assert.ok((embed.fields?.[0].value.length ?? 0) <= EMBED_LIMITS.fieldValue);
  assert.ok(embed.fields?.[0].value.startsWith("> qqq"));

  const total =
    embed.author.name.length +
    embed.description.length +
    (embed.footer?.text.length ?? 0) +
    (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);
  assert.ok(total <= EMBED_LIMITS.total);
});

test("Discord embed truncation keeps the text when links are very long", () => {
  const links = Array.from({ length: 10 }, (_, index) => ({
    url: `https://cdn.example.com/${"p".repeat(380)}-${index}.pdf`,
    filename: `file-${index}.pdf`,
  }));
  const embed = buildDiscordRelayEmbed(makePayload({ content: "keep this message", attachments: links }));
  assert.ok(embed.description.includes("keep this message"));
  assert.ok(embed.description.length <= EMBED_LIMITS.description);
  assert.deepEqual(decodeRelayTag(embed.description), { source: "fluxer", message_id: "m1" });
});
