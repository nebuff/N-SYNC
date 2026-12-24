import test from "node:test";
import assert from "node:assert/strict";
import { canManageMooted, canViewAndSendMooted } from "../src/permissions.js";

test("Mooted Manage Server check accepts owner, administrator and manageCommunity", () => {
  assert.equal(canManageMooted({ owner: true, permissions: [] }), true);
  assert.equal(canManageMooted({ owner: false, permissions: ["administrator"] }), true);
  assert.equal(canManageMooted({ owner: false, permissions: ["manageCommunity"] }), true);
  assert.equal(canManageMooted({ owner: false, permissions: ["sendMessages", "viewChannel"] }), false);
  assert.equal(canManageMooted({}), false);
  assert.equal(canManageMooted(null), false);
});

test("Mooted channel rights use view and send permissions with overwrites", () => {
  assert.deepEqual(
    canViewAndSendMooted({
      member: { permissions: ["viewChannel", "sendMessages"] },
    }),
    { canView: true, canSend: true },
  );
  assert.deepEqual(
    canViewAndSendMooted({
      member: { permissions: ["viewChannel"] },
    }),
    { canView: true, canSend: false },
  );
  assert.deepEqual(
    canViewAndSendMooted({
      member: { permissions: ["viewChannel", "sendMessages"] },
      everyoneRoleId: 1,
      overwrites: [{ id: 1, type: "role", allow: [], deny: ["sendMessages"] }],
    }),
    { canView: true, canSend: false },
  );
  assert.deepEqual(
    canViewAndSendMooted({
      member: { id: 321, roleIds: [7], permissions: ["viewChannel"] },
      everyoneRoleId: 1,
      overwrites: [
        { id: 1, type: "role", deny: ["viewChannel"] },
        { id: 7, type: "role", allow: ["viewChannel", "sendMessages"] },
      ],
    }),
    { canView: true, canSend: true },
  );
  assert.deepEqual(
    canViewAndSendMooted({
      member: { id: 321, roleIds: [7], permissions: ["viewChannel", "sendMessages"] },
      everyoneRoleId: 1,
      overwrites: [{ id: 321, type: "member", deny: ["sendMessages"] }],
    }),
    { canView: true, canSend: false },
  );
  assert.deepEqual(
    canViewAndSendMooted({
      member: { permissions: ["administrator"] },
    }),
    { canView: true, canSend: true },
  );
});
