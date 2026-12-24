import test from "node:test";
import assert from "node:assert/strict";
import {
  canManageFluxer,
  canViewAndSendFluxer,
  computeFluxerChannelPermissions,
  computeFluxerGuildPermissions,
  FLUXER_PERMISSIONS,
} from "../src/permissions.js";

test("Fluxer Manage Server check accepts Manage Guild and Administrator", () => {
  assert.equal(canManageFluxer(FLUXER_PERMISSIONS.MANAGE_GUILD), true);
  assert.equal(canManageFluxer(FLUXER_PERMISSIONS.ADMINISTRATOR), true);
  assert.equal(canManageFluxer(FLUXER_PERMISSIONS.MANAGE_GUILD | FLUXER_PERMISSIONS.SEND_MESSAGES), true);
  assert.equal(canManageFluxer(FLUXER_PERMISSIONS.SEND_MESSAGES), false);
  assert.equal(canManageFluxer(0n), false);
});

test("Fluxer permissions combine @everyone and member roles, owner gets all", () => {
  const guildId = "g1";
  const roles = [
    { id: guildId, permissions: String(FLUXER_PERMISSIONS.VIEW_CHANNEL) },
    { id: "r1", permissions: String(FLUXER_PERMISSIONS.MANAGE_GUILD) },
    { id: "r2", permissions: String(FLUXER_PERMISSIONS.SEND_MESSAGES) },
  ];
  const manager = computeFluxerGuildPermissions({
    guildId,
    ownerId: "owner",
    userId: "u1",
    roles,
    memberRoleIds: ["r1"],
  });
  assert.equal(canManageFluxer(manager), true);
  assert.equal((manager & FLUXER_PERMISSIONS.VIEW_CHANNEL) !== 0n, true);

  const plain = computeFluxerGuildPermissions({
    guildId,
    ownerId: "owner",
    userId: "u2",
    roles,
    memberRoleIds: ["r2"],
  });
  assert.equal(canManageFluxer(plain), false);
  assert.deepEqual(canViewAndSendFluxer(plain), { canView: true, canSend: true });

  const owner = computeFluxerGuildPermissions({
    guildId,
    ownerId: "owner",
    userId: "owner",
    roles: [],
    memberRoleIds: [],
  });
  assert.equal(canManageFluxer(owner), true);
  assert.deepEqual(canViewAndSendFluxer(owner), { canView: true, canSend: true });
});

test("Fluxer channel overwrites deny send or view", () => {
  const guildId = "g1";
  const roles = [
    {
      id: guildId,
      permissions: String(FLUXER_PERMISSIONS.VIEW_CHANNEL | FLUXER_PERMISSIONS.SEND_MESSAGES),
    },
  ];
  const deniedSend = computeFluxerChannelPermissions({
    guildId,
    ownerId: "owner",
    userId: "bot",
    roles,
    memberRoleIds: [],
    channelType: 0,
    overwrites: [
      {
        id: "bot",
        type: 1,
        allow: "0",
        deny: String(FLUXER_PERMISSIONS.SEND_MESSAGES),
      },
    ],
  });
  assert.deepEqual(canViewAndSendFluxer(deniedSend), { canView: true, canSend: false });

  const deniedView = computeFluxerChannelPermissions({
    guildId,
    ownerId: "owner",
    userId: "bot",
    roles,
    memberRoleIds: [],
    channelType: 0,
    overwrites: [
      {
        id: guildId,
        type: 0,
        allow: "0",
        deny: String(FLUXER_PERMISSIONS.VIEW_CHANNEL),
      },
    ],
  });
  assert.deepEqual(canViewAndSendFluxer(deniedView), { canView: false, canSend: false });

  const allowedAgain = computeFluxerChannelPermissions({
    guildId,
    ownerId: "owner",
    userId: "bot",
    roles,
    memberRoleIds: [],
    channelType: 0,
    overwrites: [
      { id: guildId, type: 0, allow: "0", deny: String(FLUXER_PERMISSIONS.VIEW_CHANNEL) },
      {
        id: "bot",
        type: 1,
        allow: String(FLUXER_PERMISSIONS.VIEW_CHANNEL),
        deny: "0",
      },
    ],
  });
  assert.deepEqual(canViewAndSendFluxer(allowedAgain), { canView: true, canSend: true });
});
