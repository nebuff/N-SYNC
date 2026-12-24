import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Store, DEFAULT_LINK_CODE_TTL_MS } from "../src/store.js";
import { executeCommand, NEED_MANAGE_MESSAGE } from "../src/commands.js";
import type { CommandContext } from "../src/commands.js";
import {
  decodeRelayTag,
  encodeRelayTag,
  formatRelayedContent,
  planRelayTargets,
  truncateRelayedContent,
} from "../src/core.js";
import type { Platform, RelayPayload } from "../src/core.js";

function makeStore() {
  const clock = { t: 1_000_000 };
  const store = new Store(new DatabaseSync(":memory:"), { now: () => clock.t });
  return { store, clock };
}

function syncGeneral(store: Store, platform: Platform, guildId: string, names: string[]) {
  store.syncChannels({
    platform,
    guildId,
    guildName: `${platform}-${guildId}`,
    channels: names.map((name, index) => ({
      channel_id: `${guildId}-${name}-${index}`,
      name,
      can_view: true,
      can_send: true,
    })),
  });
}

function makeCtx(
  store: Store,
  options: {
    platform?: Platform;
    guildId?: string;
    channelId?: string;
    canManage?: boolean;
    localChannel?: { channelId: string; name: string } | null;
  } = {},
): CommandContext {
  const platform = options.platform ?? "discord";
  const guildId = options.guildId ?? "g1";
  return {
    platform,
    guildId,
    guildName: `${platform}-${guildId}`,
    channelId: options.channelId ?? `${guildId}-general-0`,
    userId: "u1",
    canManage: options.canManage ?? true,
    refreshChannels: async () => undefined,
    resolveLocalChannel: async () => options.localChannel ?? { channelId: `${guildId}-general-0`, name: "general" },
  };
}

test("link code: create, single use, expiry and cleanup", async () => {
  const { store, clock } = makeStore();
  const created = store.createLinkCode({ platform: "discord", guildId: "g1", guildName: "One", createdBy: "u1" });
  assert.match(created.code, /^[A-Z2-9]{6}$/);
  assert.equal(created.expiresAt, clock.t + DEFAULT_LINK_CODE_TTL_MS);

  assert.equal(store.redeemLinkCode({ code: "ZZZZZZ", platform: "fluxer", guildId: "g2" }).status, "invalid");

  // A code for the same server does not link and is not used up.
  assert.equal(
    store.redeemLinkCode({ code: created.code, platform: "discord", guildId: "g1" }).status,
    "self",
  );
  const linked = store.redeemLinkCode({ code: created.code, platform: "fluxer", guildId: "g2" });
  assert.equal(linked.status, "ok");
  assert.ok(linked.groupId);
  assert.equal(linked.otherName, "One");
  assert.equal(linked.otherPlatform, "discord");

  // The same code cannot be used twice.
  assert.equal(
    store.redeemLinkCode({ code: created.code, platform: "mooted", guildId: "g3" }).status,
    "invalid",
  );

  // Expired codes are rejected and removed.
  const expiring = store.createLinkCode({ platform: "discord", guildId: "g1", ttlMs: 1000 });
  clock.t += 1001;
  assert.equal(
    store.redeemLinkCode({ code: expiring.code, platform: "mooted", guildId: "g9" }).status,
    "expired",
  );

  store.createLinkCode({ platform: "discord", guildId: "g1", ttlMs: 100 });
  clock.t += 101;
  assert.equal(store.cleanupExpiredCodesNow(), 1);
});

test("linking forms a group of three and merges existing groups", () => {
  const { store } = makeStore();
  const codeA = store.createLinkCode({ platform: "discord", guildId: "g1", guildName: "A" });
  assert.equal(store.redeemLinkCode({ code: codeA.code, platform: "fluxer", guildId: "g2", guildName: "B" }).status, "ok");

  // Link again to add a third server to the same group.
  const codeC = store.createLinkCode({ platform: "mooted", guildId: "g3", guildName: "C" });
  assert.equal(store.redeemLinkCode({ code: codeC.code, platform: "discord", guildId: "g1", guildName: "A" }).status, "ok");

  const status = store.getStatus("mooted", "g3");
  assert.equal(status.linked, true);
  assert.deepEqual(status.servers.map((s) => s.guild_id).sort(), ["g1", "g2", "g3"]);

  // Two groups can merge into one.
  const codeD = store.createLinkCode({ platform: "discord", guildId: "g4", guildName: "D" });
  store.redeemLinkCode({ code: codeD.code, platform: "fluxer", guildId: "g5", guildName: "E" });
  const codeE = store.createLinkCode({ platform: "fluxer", guildId: "g5", guildName: "E" });
  store.redeemLinkCode({ code: codeE.code, platform: "mooted", guildId: "g3", guildName: "C" });
  assert.deepEqual(
    store.getStatus("discord", "g1").servers.map((s) => s.guild_id).sort(),
    ["g1", "g2", "g3", "g4", "g5"],
  );

  // Unlinking one server keeps the rest linked.
  const left = store.unlinkServer("fluxer", "g5");
  assert.equal(left.unlinked, true);
  assert.equal(left.remaining, 4);
  assert.equal(store.getStatus("fluxer", "g5").linked, false);
});

test("commands refuse link, unlink, pair and unpair without Manage Server", async () => {
  const { store } = makeStore();
  syncGeneral(store, "discord", "g1", ["general"]);
  syncGeneral(store, "fluxer", "g2", ["general"]);

  const code = store.createLinkCode({ platform: "discord", guildId: "g1", guildName: "One" });
  const listenerCtx = makeCtx(store, { platform: "fluxer", guildId: "g2", canManage: false });

  assert.equal(await executeCommand(store, listenerCtx, { name: "link", code: code.code }), NEED_MANAGE_MESSAGE);
  assert.equal(store.getStatus("fluxer", "g2").linked, false);

  // The code was not used up by the refused attempt.
  const managerCtx = makeCtx(store, { platform: "fluxer", guildId: "g2", canManage: true });
  const linked = await executeCommand(store, managerCtx, { name: "link", code: code.code });
  assert.match(linked, /Linked with One/);
  assert.equal(store.getStatus("fluxer", "g2").linked, true);

  assert.equal(await executeCommand(store, listenerCtx, { name: "pair", channel: "general" }), NEED_MANAGE_MESSAGE);
  assert.equal(await executeCommand(store, listenerCtx, { name: "unpair", channel: "general" }), NEED_MANAGE_MESSAGE);
  assert.equal(await executeCommand(store, listenerCtx, { name: "unlink" }), NEED_MANAGE_MESSAGE);
  // Pairing and the link are unchanged.
  assert.equal(store.getRelayTargets("fluxer", "g2-general-0").length, 1);
  assert.equal(store.getStatus("fluxer", "g2").linked, true);
});

test("manager commands create a code, show status and unlink", async () => {
  const { store } = makeStore();
  syncGeneral(store, "discord", "g1", ["general"]);
  syncGeneral(store, "fluxer", "g2", ["general"]);
  const ctxA = makeCtx(store, { platform: "discord", guildId: "g1" });
  const ctxB = makeCtx(store, { platform: "fluxer", guildId: "g2" });

  const created = await executeCommand(store, ctxA, { name: "link" });
  const match = created.match(/Link code: ([A-Z2-9]{6})/);
  assert.ok(match);
  const joinText = await executeCommand(store, ctxB, { name: "link", code: match[1] });
  assert.match(joinText, /Linked with discord-g1 \(Discord\)/);

  const status = await executeCommand(store, ctxB, { name: "status" });
  assert.match(status, /Linked servers:/);
  assert.match(status, /Discord: discord-g1/);
  assert.match(status, /Fluxer: fluxer-g2 \(this server\)/);
  assert.match(status, /Discord #general \(discord-g1\) <-> #general/);

  const unlinked = await executeCommand(store, ctxB, { name: "unlink" });
  assert.match(unlinked, /This server is unlinked/);
  assert.equal(store.getStatus("discord", "g1").linked, false);
  assert.equal(store.getStatus("fluxer", "g2").linked, false);
});

test("channels pair by matching name and leave other channels alone", () => {
  const { store } = makeStore();
  syncGeneral(store, "discord", "g1", ["general", "random"]);
  syncGeneral(store, "fluxer", "g2", ["general", "other"]);
  const code = store.createLinkCode({ platform: "discord", guildId: "g1", guildName: "One" });
  store.redeemLinkCode({ code: code.code, platform: "fluxer", guildId: "g2", guildName: "Two" });

  const targets = store.getRelayTargets("discord", "g1-general-0");
  assert.deepEqual(
    targets.map((t) => `${t.platform}:${t.guild_id}:${t.channel_id}`),
    ["fluxer:g2:g2-general-0"],
  );
  // Unmatched channels stay untouched.
  assert.equal(store.getRelayTargets("discord", "g1-random-1").length, 0);
  assert.equal(store.getRelayTargets("fluxer", "g2-other-1").length, 0);
});

test("explicit pair and unpair allow different channel names, and unpair sticks", async () => {
  const { store } = makeStore();
  syncGeneral(store, "discord", "g1", ["news"]);
  syncGeneral(store, "fluxer", "g2", ["announcements"]);
  syncGeneral(store, "mooted", "g3", ["updates"]);
  const codeA = store.createLinkCode({ platform: "discord", guildId: "g1", guildName: "One" });
  store.redeemLinkCode({ code: codeA.code, platform: "fluxer", guildId: "g2", guildName: "Two" });
  const codeB = store.createLinkCode({ platform: "mooted", guildId: "g3", guildName: "Three" });
  store.redeemLinkCode({ code: codeB.code, platform: "discord", guildId: "g1", guildName: "One" });

  assert.equal(store.getRelayTargets("discord", "g1-news-0").length, 0);

  const ctx = makeCtx(store, {
    platform: "discord",
    guildId: "g1",
    localChannel: { channelId: "g1-news-0", name: "news" },
  });
  const paired = await executeCommand(store, ctx, { name: "pair", channel: "news", target: "announcements" });
  assert.match(paired, /Paired #news with #announcements \(Fluxer\)/);
  const targets = store.getRelayTargets("discord", "g1-news-0");
  assert.deepEqual(targets.map((t) => t.channel_id), ["g2-announcements-0"]);

  // Pair the same channel with a second server by its own name.
  const paired2 = await executeCommand(store, ctx, { name: "pair", channel: "news", target: "updates" });
  assert.match(paired2, /Paired #news with #updates \(Mooted\)/);
  assert.equal(store.getRelayTargets("discord", "g1-news-0").length, 2);

  const unpaired = await executeCommand(store, ctx, { name: "unpair", channel: "news" });
  assert.match(unpaired, /Unpaired #news/);
  assert.equal(store.getRelayTargets("discord", "g1-news-0").length, 0);

  // A later channel sync does not auto-pair the channel again unless it is paired explicitly.
  syncGeneral(store, "discord", "g1", ["news"]);
  assert.equal(store.getRelayTargets("discord", "g1-news-0").length, 0);
  const again = await executeCommand(store, ctx, { name: "pair", channel: "news", target: "announcements" });
  assert.match(again, /Paired #news/);
  assert.deepEqual(
    store.getRelayTargets("discord", "g1-news-0").map((t) => t.channel_id).sort(),
    ["g2-announcements-0", "g3-updates-0"],
  );
});

test("relay loop protection across a group of three servers", async () => {
  const { store } = makeStore();
  syncGeneral(store, "discord", "d1", ["general"]);
  syncGeneral(store, "fluxer", "f1", ["general"]);
  syncGeneral(store, "mooted", "m1", ["general"]);

  const code1 = store.createLinkCode({ platform: "discord", guildId: "d1", guildName: "Discord Server" });
  store.redeemLinkCode({ code: code1.code, platform: "fluxer", guildId: "f1", guildName: "Fluxer Server" });
  const code2 = store.createLinkCode({ platform: "mooted", guildId: "m1", guildName: "Mooted Server" });
  store.redeemLinkCode({ code: code2.code, platform: "discord", guildId: "d1", guildName: "Discord Server" });

  const nodes: Record<Platform, { guildId: string; channelId: string }> = {
    discord: { guildId: "d1", channelId: "d1-general-0" },
    fluxer: { guildId: "f1", channelId: "f1-general-0" },
    mooted: { guildId: "m1", channelId: "m1-general-0" },
  };

  const deliveries: { from: Platform; to: Platform; toGuild: string; originId: string }[] = [];
  const queue: { platform: Platform; messageId: string; content: string }[] = [];
  let processed = 0;

  function onIncoming(platform: Platform, messageId: string, content: string): void {
    // Loop protection: any message that carries a relay tag is never relayed again.
    if (decodeRelayTag(content)) return;
    const node = nodes[platform];
    const payload: RelayPayload = {
      source: platform,
      source_guild_id: node.guildId,
      source_message_id: messageId,
      source_channel_id: node.channelId,
      author: { id: "u1", name: "Sam" },
      content,
      attachments: [],
      reply_to: null,
      created_at: "2026-01-01T00:00:00.000Z",
    };
    const targets = planRelayTargets(payload, store.getRelayTargets(platform, node.channelId));
    for (const target of targets) {
      deliveries.push({
        from: platform,
        to: target.platform,
        toGuild: target.guild_id,
        originId: messageId,
      });
      // The bot posts the message with the origin tag; the platform echoes it back.
      const sent = truncateRelayedContent(
        formatRelayedContent(payload),
        4000,
        payload.source,
        payload.source_message_id,
      );
      assert.deepEqual(decodeRelayTag(sent), { source: platform, message_id: messageId });
      queue.push({
        platform: target.platform,
        messageId: `relayed-${platform}-${messageId}-${target.platform}`,
        content: sent,
      });
    }
  }

  queue.push({ platform: "discord", messageId: "d-msg-1", content: "hello from discord" });
  queue.push({ platform: "fluxer", messageId: "f-msg-1", content: "hello from fluxer" });

  while (queue.length) {
    const next = queue.shift()!;
    processed++;
    assert.ok(processed < 50, "relay loop did not stop");
    onIncoming(next.platform, next.messageId, next.content);
  }

  // Each original message goes to the two other servers, never back to its origin server.
  assert.equal(deliveries.length, 4);
  const fromDiscord = deliveries.filter((d) => d.from === "discord");
  assert.deepEqual(fromDiscord.map((d) => d.to).sort(), ["fluxer", "mooted"]);
  const fromFluxer = deliveries.filter((d) => d.from === "fluxer");
  assert.deepEqual(fromFluxer.map((d) => d.to).sort(), ["discord", "mooted"]);
  for (const delivery of deliveries) {
    assert.notEqual(delivery.from, delivery.to);
    const originNode = nodes[delivery.from];
    assert.notEqual(delivery.toGuild, originNode.guildId);
  }
  // Relay tags are also valid for every platform source.
  assert.deepEqual(decodeRelayTag(encodeRelayTag("mooted", "m-1")), { source: "mooted", message_id: "m-1" });
});
