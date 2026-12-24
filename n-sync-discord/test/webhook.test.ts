import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { PermissionsBitField } from "discord.js";
import {
  decodeRelayTag,
  isRelayLoopMessage,
  stripRelayDecorations,
  WebhookFallbackError,
  buildRelayWebhookParts,
  splitMessageText,
  webhookUsername,
} from "../src/core.js";
import type { RelayPayload } from "../src/core.js";
import {
  createDiscordWebhookSenderWith,
  discordWebhookSendOptions,
  DISCORD_WEBHOOK_NOTICE,
  isDiscordWebhookForbidden,
  isDiscordWebhookGone,
  safeAttachmentName,
} from "../src/webhook.js";
import type { DiscordWebhookApi } from "../src/webhook.js";
import { canManageWebhooks } from "../src/permissions.js";
import { Store } from "../src/store.js";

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

function makeStore(): Store {
  return new Store(new DatabaseSync(":memory:"));
}

test("Discord webhook sender creates one webhook per channel and reuses it", async () => {
  const store = makeStore();
  const created: string[] = [];
  const sent: { username?: string; avatarURL?: string; content?: string }[] = [];
  const notices: string[] = [];
  const api: DiscordWebhookApi = {
    create: async (channelId) => {
      created.push(channelId);
      return { id: "wh1", token: "tok1" };
    },
    send: async (_record, request) => {
      // Use the real Discord option mapping so username/avatar handling is checked.
      const options = discordWebhookSendOptions(request);
      sent.push({
        username: options.username,
        ...(options.avatarURL ? { avatarURL: options.avatarURL } : {}),
        content: options.content,
      });
      return { id: `msg${sent.length}` };
    },
    notify: async (channelId) => {
      notices.push(channelId);
    },
  };
  const sender = createDiscordWebhookSenderWith(api, store);

  const firstId = await sender.deliver(makePayload(), "g1", "chan1", [], { maxLength: 2000 });
  assert.equal(firstId, "msg1");
  assert.deepEqual(created, ["chan1"]);
  assert.equal(sent[0].username, "Sam");
  assert.equal(sent[0].avatarURL, "https://cdn.example.com/avatars/sam.png");
  assert.ok(sent[0].content?.includes("hello from Fluxer"));
  assert.deepEqual({ ...store.getWebhook("discord", "g1", "chan1") }, {
    platform: "discord",
    guild_id: "g1",
    channel_id: "chan1",
    webhook_id: "wh1",
    token: "tok1",
  });

  // Second message reuses the saved webhook, uses its own username and has no avatar.
  const secondId = await sender.deliver(
    makePayload({ source_message_id: "m2", author: { id: "u2", name: "Alex" }, content: "second" }),
    "g1",
    "chan1",
    [],
    { maxLength: 2000 },
  );
  assert.equal(secondId, "msg2");
  assert.deepEqual(created, ["chan1"]);
  assert.equal(sent[1].username, "Alex");
  assert.equal("avatarURL" in sent[1], false);
  assert.equal(notices.length, 0);
});

test("Discord webhook sender recreates a deleted webhook", async () => {
  const store = makeStore();
  store.saveWebhook({ platform: "discord", guildId: "g1", channelId: "chan1", webhookId: "old", token: "oldtok" });
  let creates = 0;
  const used: string[] = [];
  const api: DiscordWebhookApi = {
    create: async () => {
      creates++;
      return { id: "new", token: "newtok" };
    },
    send: async (record, request) => {
      used.push(record.id);
      if (record.id === "old") throw { code: 10015, status: 404 };
      assert.equal(request.username, "Sam");
      return { id: "msg1" };
    },
    notify: async () => undefined,
  };
  const sender = createDiscordWebhookSenderWith(api, store);
  const id = await sender.deliver(makePayload(), "g1", "chan1", [], { maxLength: 2000 });
  assert.equal(id, "msg1");
  assert.equal(creates, 1);
  assert.deepEqual(used, ["old", "new"]);
  assert.equal(store.getWebhook("discord", "g1", "chan1")?.webhook_id, "new");
  assert.equal(isDiscordWebhookGone({ code: 10015 }), true);
  assert.equal(isDiscordWebhookGone({ status: 404 }), true);
  assert.equal(isDiscordWebhookGone(new Error("other")), false);
});

test("Discord webhook sends a quote block, files and split text with the loop tag", async () => {
  const store = makeStore();
  const requests: { username: string; avatarURL?: string; content: string; fileNames: string[] }[] = [];
  const api: DiscordWebhookApi = {
    create: async () => ({ id: "wh1", token: "tok1" }),
    send: async (_record, request) => {
      const options = discordWebhookSendOptions(request);
      requests.push({
        username: request.username,
        ...(options.avatarURL ? { avatarURL: options.avatarURL } : {}),
        content: options.content ?? "",
        fileNames: request.files.map((file) => file.name),
      });
      return { id: "msg1" };
    },
    notify: async () => undefined,
  };
  const sender = createDiscordWebhookSenderWith(api, store);
  const longBody = "word ".repeat(800).trim();
  const id = await sender.deliver(
    makePayload({
      content: longBody,
      reply_to: {
        source: "fluxer",
        message_id: "f2",
        author_name: "Alice",
        content: "> **Nested**\n> old quote\noriginal reply text\n-# via Fluxer",
      },
    }),
    "g1",
    "chan1",
    [{ name: "pic.png", data: Buffer.from("png"), contentType: "image/png" }],
    { maxLength: 2000 },
  );
  assert.equal(id, "msg1");
  assert.ok(requests.length > 1);
  assert.equal(requests[0].username, "Sam");
  assert.equal(requests[0].avatarURL, "https://cdn.example.com/avatars/sam.png");
  // One-level quote: author and text only, nested quote and old marker are gone.
  assert.ok(requests[0].content.startsWith("> **Alice**\n> original reply text\n"));
  assert.ok(!requests[0].content.includes("Nested"));
  assert.ok(!requests[0].content.includes("via Fluxer"));
  assert.deepEqual(requests[0].fileNames, ["pic.png"]);
  for (const request of requests.slice(1)) assert.deepEqual(request.fileNames, []);

  let joined = "";
  for (const request of requests) {
    assert.ok(request.content.length <= 2000);
    assert.deepEqual(decodeRelayTag(request.content), { source: "fluxer", message_id: "m1" });
    joined += `${request.content}\n`;
  }
  for (const word of longBody.split(" ")) assert.ok(joined.includes(word));
  // No visible platform marker on any part.
  for (const request of requests) assert.ok(!/via\s+(Discord|Fluxer|Mooted)/i.test(request.content));
});

test("Discord webhook falls back and sends one permission notice when forbidden", async () => {
  const store = makeStore();
  let notices = 0;
  const api: DiscordWebhookApi = {
    create: async () => {
      throw { code: 50013, status: 403 };
    },
    send: async () => ({ id: "never" }),
    notify: async () => {
      notices++;
    },
  };
  const sender = createDiscordWebhookSenderWith(api, store);
  await assert.rejects(
    sender.deliver(makePayload(), "g1", "chan1", [], { maxLength: 2000 }),
    (error: unknown) => error instanceof WebhookFallbackError,
  );
  await assert.rejects(
    sender.deliver(makePayload({ source_message_id: "m2" }), "g1", "chan1", [], { maxLength: 2000 }),
    (error: unknown) => error instanceof WebhookFallbackError,
  );
  assert.equal(notices, 1);
  assert.equal(store.getWebhook("discord", "g1", "chan1"), undefined);
  assert.equal(isDiscordWebhookForbidden({ code: 50013 }), true);
  assert.equal(isDiscordWebhookForbidden({ status: 403 }), true);
  assert.equal(DISCORD_WEBHOOK_NOTICE.includes("Manage Webhooks"), true);
});

test("Discord webhook permission check needs Manage Webhooks or Administrator", () => {
  const perms = (...flags: bigint[]) => new PermissionsBitField(flags);
  assert.equal(canManageWebhooks(perms(PermissionsBitField.Flags.ManageWebhooks)), true);
  assert.equal(canManageWebhooks(perms(PermissionsBitField.Flags.Administrator)), true);
  assert.equal(canManageWebhooks(perms(PermissionsBitField.Flags.SendMessages)), false);
  assert.equal(canManageWebhooks(null), false);
});

test("Relay quote, split and username helpers keep text safe", () => {
  assert.equal(webhookUsername("  Sam   Lee  "), "Sam Lee");
  assert.equal(webhookUsername("N".repeat(200)).length, 80);
  assert.equal(webhookUsername(""), "unknown");
  assert.equal(safeAttachmentName("a/b\\c.png"), "a_b_c.png");

  const text = "😀".repeat(5) + " tail";
  const parts = splitMessageText(text, 4);
  for (const part of parts) assert.ok(part.length <= 4);
  assert.equal(parts.join("").replace(/\s+/g, ""), text.replace(/\s+/g, ""));

  assert.equal(stripRelayDecorations("> **A**\n> quoted\nanswer\n-# via Discord"), "answer");
  const payload = makePayload({
    content: "x".repeat(5000),
    reply_to: { source: "discord", message_id: "d1", author_name: "Alice", content: "quoted" },
  });
  const built = buildRelayWebhookParts(payload, { maxLength: 2000 });
  assert.ok(built.length >= 3);
  for (const part of built) {
    assert.ok(part.content.length <= 2000);
    assert.deepEqual(decodeRelayTag(part.content), { source: "fluxer", message_id: "m1" });
  }
  assert.ok(built[0].content.startsWith("> **Alice**\n> quoted\n"));
  for (const part of built) assert.ok(!/via\s+(Discord|Fluxer|Mooted)/i.test(part.content));
});

test("Loop protection skips webhook, bot and system messages without a visible marker", () => {
  assert.equal(isRelayLoopMessage({ webhookId: "wh1" }), true);
  assert.equal(isRelayLoopMessage({ webhook_id: "wh2" }), true);
  assert.equal(isRelayLoopMessage({ webhookId: 12 }), true);
  assert.equal(isRelayLoopMessage({ authorBot: true }), true);
  assert.equal(isRelayLoopMessage({ authorBot: 1 }), true);
  assert.equal(isRelayLoopMessage({ system: true }), true);
  assert.equal(isRelayLoopMessage({ webhookId: null, authorBot: false, system: false }), false);
  assert.equal(isRelayLoopMessage({ webhookId: "", authorBot: 0 }), false);
  assert.equal(isRelayLoopMessage({}), false);
  // A normal user message is still relayed.
  assert.equal(isRelayLoopMessage({ webhookId: null, authorBot: false, system: false }), false);
});

test("Store saves, reads and clears per-channel webhooks", () => {
  const store = makeStore();
  store.saveWebhook({ platform: "discord", guildId: "g1", channelId: "c1", webhookId: "w1", token: "t1" });
  assert.equal(store.getWebhook("discord", "g1", "c1")?.webhook_id, "w1");
  store.saveWebhook({ platform: "discord", guildId: "g1", channelId: "c1", webhookId: "w2", token: "t2" });
  assert.equal(store.getWebhook("discord", "g1", "c1")?.webhook_id, "w2");
  store.deleteWebhook("discord", "g1", "c1");
  assert.equal(store.getWebhook("discord", "g1", "c1"), undefined);
  store.saveWebhook({ platform: "discord", guildId: "g1", channelId: "c1", webhookId: "w3", token: "t3" });
  store.removeServer("discord", "g1");
  assert.equal(store.getWebhook("discord", "g1", "c1"), undefined);
});
