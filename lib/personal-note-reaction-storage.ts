import { loadMemoryEntries } from "./memory-storage";
import { announceMemorySourceDeletion, appendMemorySourceDeletions, isNativeMemorySourceDeleted, memorySourceDeletionKey } from "./memory-source-deletions";
import { kvGet, kvUpdatePersistedEntries, registerKvMigration } from "./kv-db";
import { hiddenMemoryKeys, isMemoryEntryDeleted, isShortTermMemoryIndependentEnabled, loadManualShortMemories, preserveShortMemories, removeManualShortMemoryUpdate } from "./short-term-memory-records";
import type { PersonalNote } from "./personal-notes-storage";
import type { NativeTimelineEntry } from "./short-term-assembler";

export const PERSONAL_NOTE_REACTIONS_EVENT = "personal-note-reactions-updated";
const REACTIONS_KEY = "ai_phone_personal_note_reactions_v1";
registerKvMigration(REACTIONS_KEY);

export type NotePeekMode = "online" | "offline";
export type NoteReaction = {
  id: string;
  identityId: string | null;
  characterId: string;
  characterName: string;
  notes: Array<Pick<PersonalNote, "id" | "date" | "kind"> & { title: string }>;
  premise: string;
  text: string;
  createdAt: string;
  stopped?: boolean;
  proactiveMessage?: string;
  mode?: NotePeekMode;
  trigger?: "manual" | "automatic";
  memoryText?: string;
};

export const PRIVATE_NOTE_GUIDANCE = "偷看是角色私下知道的事。与手记作者互动时，可以按人设自然关心或安慰，避免主动交代消息来源、引用手记原文，或刻意说出「我看了你的日记」。只有人设和当前互动确实需要时才自然提起。";
export const noteReactionMemoryId = (reactionId: string) => `personal_note_reaction_${reactionId}`;

function parseReactions(raw: string | null): NoteReaction[] {
  const parsed: unknown = JSON.parse(raw ?? "[]");
  if (!Array.isArray(parsed)) throw new Error("无法读取偷看观后感。");
  return parsed;
}

export function loadPersonalNoteReactions(identityId: string | null): NoteReaction[] {
  return parseReactions(kvGet(REACTIONS_KEY)).filter(entry => entry && entry.identityId === identityId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function loadNoteReactionMemoryEntries(characterId: string, identityId?: string | null): NativeTimelineEntry[] {
  let reactions: NoteReaction[];
  try { reactions = parseReactions(kvGet(REACTIONS_KEY)); } catch { return []; }
  return reactions.filter(entry => entry?.memoryText && entry.characterId === characterId
    && (identityId === undefined || entry.identityId === identityId)).map(entry => ({
    id: noteReactionMemoryId(entry.id), sourceApp: "diary", sourceDetail: "personal_note_reaction",
    authorType: "character", memoryScope: "short", timestamp: entry.createdAt, content: entry.memoryText!,
  }));
}

export function hasNoteReactionMemory(entry: NoteReaction) {
  const id = noteReactionMemoryId(entry.id);
  const projected = { id, sourceApp: "diary", sourceDetail: "personal_note_reaction", timestamp: entry.createdAt,
    content: entry.memoryText ?? "" } satisfies NativeTimelineEntry;
  if (isNativeMemorySourceDeleted(entry.characterId, projected)
    || isMemoryEntryDeleted(projected, hiddenMemoryKeys(entry.characterId))) return false;
  return Boolean(entry.memoryText) || loadManualShortMemories(entry.characterId).some(item =>
    item.sourceApp === "diary" && item.sourceDetail === "personal_note_reaction" && item.id === id);
}

function announce() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PERSONAL_NOTE_REACTIONS_EVENT));
}

let pendingWrite: Promise<void> = Promise.resolve();
function serialize(action: () => Promise<void>) {
  const write = pendingWrite.then(action);
  pendingWrite = write.catch(() => {});
  return write;
}

export function savePersonalNoteReaction(
  reaction: NoteReaction & { memoryExcerpt?: string }, remember: boolean,
): Promise<void> {
  const { memoryExcerpt, ...record } = reaction;
  return serialize(async () => {
    if (isNativeMemorySourceDeleted(reaction.characterId, { sourceApp: "diary", id: noteReactionMemoryId(reaction.id) })) {
      throw new Error("偷看记录已删除。");
    }
    const titles = reaction.notes.map(note => `${note.date}《${note.title}》`).join("、");
    const memoryText = remember ? [
      `[手记] ${reaction.characterName}偷看了${titles}。情境：${reaction.premise}`,
      memoryExcerpt && `手记记载的事情（作者的记录）：\n${memoryExcerpt}`,
      `角色心声：${reaction.text}`,
      `互动时：${PRIVATE_NOTE_GUIDANCE}`,
    ].filter(Boolean).join("\n") : undefined;
    await kvUpdatePersistedEntries({
      [REACTIONS_KEY]: raw => JSON.stringify([
        ...parseReactions(raw).filter(entry => entry?.id !== record.id),
        { ...record, memoryText },
      ]),
    });
    announce();
    if (remember) announceMemorySourceDeletion([reaction.characterId]);
  });
}

export function deletePersonalNoteReaction(reaction: NoteReaction, identityId: string | null): Promise<void> {
  return serialize(async () => {
    const memoryId = noteReactionMemoryId(reaction.id);
    const preserveMemory = isShortTermMemoryIndependentEnabled();
    if (preserveMemory) {
      const existing = parseReactions(kvGet(REACTIONS_KEY)).find(item => item?.id === reaction.id);
      if (existing?.memoryText) {
        preserveShortMemories(existing.characterId, [{
          id: memoryId,
          sourceApp: "diary",
          sourceDetail: "personal_note_reaction",
          authorType: "character",
          memoryScope: "short",
          timestamp: existing.createdAt,
          content: existing.memoryText,
        }]);
      }
      await kvUpdatePersistedEntries({
        [REACTIONS_KEY]: raw => {
          const entries = parseReactions(raw);
          const entry = entries.find(item => item?.id === reaction.id);
          if (!entry || entry.identityId !== identityId || entry.characterId !== reaction.characterId) throw new Error("记录已变化，请重新打开。");
          return JSON.stringify(entries.filter(item => item?.id !== reaction.id));
        },
      });
      announce();
      announceMemorySourceDeletion([reaction.characterId]);
      return;
    }

    const chat = await import("./chat-storage");
    await chat.hydrateChatStorage();
    await kvUpdatePersistedEntries({
      [REACTIONS_KEY]: raw => {
        const entries = parseReactions(raw);
        const entry = entries.find(item => item?.id === reaction.id);
        if (!entry || entry.identityId !== identityId || entry.characterId !== reaction.characterId) throw new Error("记录已变化，请重新打开。");
        return JSON.stringify(entries.filter(item => item?.id !== reaction.id));
      },
      [memorySourceDeletionKey(reaction.characterId)]: raw => {
        const linked = chat.loadChatSessions().filter(session => !session.isGroup && session.contactId === reaction.characterId)
          .flatMap(session => chat.loadChatMessages(session.id)
            .filter(message => message.mediaData?.personalNoteReactionId === reaction.id)
            .map(message => ({ sourceApp: "chat" as const, id: message.id })));
        return appendMemorySourceDeletions(raw, [{ sourceApp: "diary", sourceDetail: "personal_note_reaction", id: memoryId }, ...linked]);
      },
      ...removeManualShortMemoryUpdate(reaction.characterId, memoryId),
    });
    announce();
    announceMemorySourceDeletion([reaction.characterId]);
    await loadMemoryEntries(reaction.characterId).catch(() => {});
  });
}
