import test from "node:test";
import assert from "node:assert/strict";
import { buildFluxerRelayEmbed, fluxerAvatarUrl } from "../src/embed.js";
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

test("Fluxer embed shows the author, avatar and text with no visible platform marker", () => {
  const payload = makePayload();
  const embed = buildFluxerRelayEmbed(payload);
  assert.equal(embed.author.name, "Robin");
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

test("Fluxer embed skips a missing avatar and adds a reply quote field", () => {
  const embed = buildFluxerRelayEmbed(
    makePayload({
      author: { id: "u1", name: "Robin" },
      reply_to: {
        source: "mooted",
        message_id: "9",
        author_name: "Casey",
        content: "quoted line",
      },
    }),
  );
  assert.equal("icon_url" in embed.author, false);
  assert.equal(embed.fields?.length, 1);
  assert.equal(embed.fields?.[0].name, "↪ Replying to Casey");
  assert.equal(embed.fields?.[0].value, "> quoted line");
});

test("Fluxer embed shows the uploaded image and links other files", () => {
  const payload = makePayload({
    attachments: [
      { url: "https://cdn.example.com/shot.png", filename: "my shot.png", content_type: "image/png" },
      { url: "https://cdn.example.com/notes.txt", filename: "notes.txt", content_type: "text/plain" },
    ],
  });
  const uploaded = buildFluxerRelayEmbed(payload, { uploadedImageName: "my_shot.png" });
  assert.equal(uploaded.image?.url, "attachment://my_shot.png");
  assert.ok(uploaded.description.includes("[notes.txt](https://cdn.example.com/notes.txt)"));

  const linked = buildFluxerRelayEmbed(payload);
  assert.equal(linked.image?.url, "https://cdn.example.com/shot.png");
});

test("Fluxer embed truncates long text, reply quotes and names safely", () => {
  const embed = buildFluxerRelayEmbed(
    makePayload({
      content: "y".repeat(12_000),
      author: { id: "u1", name: "N".repeat(400) },
      reply_to: {
        source: "discord",
        message_id: "d2",
        author_name: "R".repeat(400),
        content: "q".repeat(4_000),
      },
    }),
  );
  assert.ok(embed.description.length <= EMBED_LIMITS.description);
  assert.ok(embed.description.startsWith("yyyy"));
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

test("Fluxer avatar URL uses the media endpoint and a default avatar when missing", () => {
  assert.equal(
    fluxerAvatarUrl("42", "abc123", { media: "https://media.test/", staticCdn: "https://static.test" }),
    "https://media.test/avatars/42/abc123.png?size=128",
  );
  assert.equal(
    fluxerAvatarUrl("42", "a_anim", { media: "https://media.test", staticCdn: "https://static.test" }),
    "https://media.test/avatars/42/anim.gif?size=128",
  );
  assert.equal(
    fluxerAvatarUrl("14", null, { media: "https://media.test", staticCdn: "https://static.test" }),
    "https://static.test/avatars/2.png",
  );
  assert.equal(fluxerAvatarUrl("not-a-number", "", {}), "https://fluxerstatic.com/avatars/0.png");
  assert.equal(
    fluxerAvatarUrl("7", undefined, {}),
    "https://fluxerstatic.com/avatars/1.png",
  );
});
