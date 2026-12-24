export interface MootedMemberLike {
  id?: number | string;
  userId?: number | string;
  owner?: boolean;
  roleIds?: (number | string)[];
  permissions?: string[];
}

export interface MootedOverwriteLike {
  id: number | string;
  type: "role" | "member" | number;
  allow?: string[];
  deny?: string[];
}

// Manage Server check for Mooted: owner, Administrator or Manage community.
export function canManageMooted(member: MootedMemberLike | null | undefined): boolean {
  if (!member) return false;
  if (member.owner) return true;
  const permissions = member.permissions ?? [];
  return permissions.includes("manageCommunity") || permissions.includes("administrator");
}

// Resolve the bot's channel permissions: community permissions plus channel overwrites.
export function canViewAndSendMooted(input: {
  member: MootedMemberLike | null | undefined;
  everyoneRoleId?: number | string | null;
  overwrites?: MootedOverwriteLike[];
}): { canView: boolean; canSend: boolean } {
  const member = input.member;
  if (!member) return { canView: false, canSend: false };
  const base = new Set(member.permissions ?? []);
  if (member.owner || base.has("administrator")) return { canView: true, canSend: true };

  const allow = new Set(base);
  const deny = new Set<string>();
  const memberId = member.id ?? member.userId;
  const apply = (overwrite: MootedOverwriteLike): void => {
    for (const permission of overwrite.allow ?? []) {
      allow.add(permission);
      deny.delete(permission);
    }
    for (const permission of overwrite.deny ?? []) {
      allow.delete(permission);
      deny.add(permission);
    }
  };

  const overwrites = input.overwrites ?? [];
  const roleIds = new Set((member.roleIds ?? []).map(String));
  for (const overwrite of overwrites) {
    if (overwrite.type === "role" || overwrite.type === 0) {
      if (input.everyoneRoleId != null && String(overwrite.id) === String(input.everyoneRoleId)) apply(overwrite);
    }
  }
  for (const overwrite of overwrites) {
    if ((overwrite.type === "role" || overwrite.type === 0) && roleIds.has(String(overwrite.id))) {
      if (input.everyoneRoleId != null && String(overwrite.id) === String(input.everyoneRoleId)) continue;
      apply(overwrite);
    }
  }
  for (const overwrite of overwrites) {
    if ((overwrite.type === "member" || overwrite.type === 1) && memberId != null && String(overwrite.id) === String(memberId)) {
      apply(overwrite);
    }
  }

  const has = (permission: string): boolean => allow.has(permission) && !deny.has(permission);
  const canView = has("viewChannel");
  const canSend = canView && has("sendMessages");
  return { canView, canSend };
}
