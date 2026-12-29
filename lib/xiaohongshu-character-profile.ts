import type { Character } from "./character-types";
import type { CheckPhoneXiaohongshuPayload } from "./checkphone-config";
import { readPhoneSnapshotCache } from "./checkphone-storage";
import { getCharacterXhsRosterEntry, resolveCurrentXhsOwnerUserId } from "./xiaohongshu-v2-storage";

export function resolveCharacterXiaohongshuDisplayName(
  character: Pick<Character, "id" | "name">,
  ownerUserId?: string,
): string {
  if (typeof window !== "undefined") {
    try {
      const uid = ownerUserId || resolveCurrentXhsOwnerUserId();
      const roster = getCharacterXhsRosterEntry(uid, character.id);
      // 仅使用公开大号或已掉马账号昵称，绝不向公开展示名泄露未掉马的隐藏马甲
      if (roster.publicAccount?.nickname?.trim()) {
        return roster.publicAccount.nickname.trim();
      }
    } catch {
      // ignore and fall back safely
    }
  }
  const snapshot = readPhoneSnapshotCache<CheckPhoneXiaohongshuPayload>(character.id, "xiaohongshu");
  const profileName = snapshot?.payload?.profile?.name?.trim();
  return profileName || character.name;
}
