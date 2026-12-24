import test from "node:test";
import assert from "node:assert/strict";
import { MootedClient } from "../src/client.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("lists communities, channels and members", async () => {
  const requests: { url: string; method: string }[] = [];
  const client = new MootedClient({
    token: "secret",
    baseUrl: "https://mooted.test/api/v1",
    fetchImpl: async (input, init) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/communities")) {
        return jsonResponse({ communities: [{ communityId: 42, name: "Orbit" }] });
      }
      if (url.endsWith("/communities/42")) {
        return jsonResponse({ id: 42, name: "Orbit", ownerId: 1, everyoneRoleId: 2 });
      }
      if (url.endsWith("/communities/42/channels")) {
        return jsonResponse({ channels: [{ id: 100, name: "general", kind: "text" }] });
      }
      if (url.endsWith("/communities/42/members/@me")) {
        return jsonResponse({ id: 321, roleIds: [7], permissions: ["viewChannel", "sendMessages"] });
      }
      if (url.endsWith("/communities/42/members/123")) {
        return jsonResponse({ id: 123, owner: true, permissions: [] });
      }
      throw new Error(`unexpected ${url}`);
    },
  });

  const communities = await client.getCommunities();
  assert.equal(communities[0].communityId, 42);
  const community = await client.getCommunity(42);
  assert.equal(community.everyoneRoleId, 2);
  const channels = await client.getChannels("42");
  assert.equal(channels[0].name, "general");
  const botMember = await client.getBotMember(42);
  assert.deepEqual(botMember.permissions, ["viewChannel", "sendMessages"]);
  const member = await client.getMember(42, 123);
  assert.equal(member.owner, true);
  assert.equal(requests.length, 5);
});

test("registers slash commands and replies to interactions", async () => {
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
      if (String(input).includes("/applications/@me/commands")) {
        return jsonResponse({ commands: [{ name: "link" }] });
      }
      return jsonResponse({ id: 500, content: "ok" }, 201);
    },
  });

  await client.registerCommands([
    { name: "link", description: "Link servers", options: [{ name: "code", type: "string" }] },
  ]);
  assert.equal(requests[0].url, "https://mooted.test/api/v1/applications/@me/commands");
  assert.equal(requests[0].method, "PUT");
  assert.deepEqual(requests[0].body, {
    commands: [{ name: "link", description: "Link servers", options: [{ name: "code", type: "string" }] }],
  });

  await client.respondInteraction("int_1", "Link code: ABC123");
  assert.equal(requests[1].url, "https://mooted.test/api/v1/interactions/int_1/response");
  assert.equal(requests[1].method, "POST");
  assert.deepEqual(requests[1].body, {
    type: "reply",
    ephemeral: true,
    content: "Link code: ABC123",
    allowed_mentions: { parse: [] },
  });
});
