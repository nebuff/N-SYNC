import test from "node:test";
import assert from "node:assert/strict";
import { PermissionsBitField } from "discord.js";
import { canManageGuild, canViewAndSend } from "../src/permissions.js";

function perms(...flags: bigint[]): PermissionsBitField {
  return new PermissionsBitField(flags);
}

test("Discord Manage Server check accepts Manage Guild, Administrator and owner", () => {
  assert.equal(canManageGuild(perms(PermissionsBitField.Flags.ManageGuild)), true);
  assert.equal(canManageGuild(perms(PermissionsBitField.Flags.Administrator)), true);
  assert.equal(canManageGuild(perms(), true), true);
  assert.equal(canManageGuild(perms(PermissionsBitField.Flags.SendMessages)), false);
  assert.equal(canManageGuild(null), false);
});

test("Discord channel rights need view and send", () => {
  assert.deepEqual(
    canViewAndSend(perms(PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages)),
    { canView: true, canSend: true },
  );
  assert.deepEqual(canViewAndSend(perms(PermissionsBitField.Flags.ViewChannel)), {
    canView: true,
    canSend: false,
  });
  assert.deepEqual(canViewAndSend(perms(PermissionsBitField.Flags.SendMessages)), {
    canView: false,
    canSend: false,
  });
  assert.deepEqual(canViewAndSend(perms(PermissionsBitField.Flags.Administrator)), {
    canView: true,
    canSend: true,
  });
});
