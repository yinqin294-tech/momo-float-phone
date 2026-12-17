"use client";

import { useState } from "react";
import { loadChatContacts, resolveChatCharacterAvatar } from "@/lib/chat-storage";
import { loadCharacters } from "@/lib/character-storage";
import { loadUserIdentities } from "@/lib/settings-storage";
import { characterMatchesChatScope, getActiveChatActor, resolveChatScopeUserIdentity } from "@/lib/chat-scope-storage";
import { makeAltEntityId, makeUserEntityId } from "@/lib/entity-id";
import { Character } from "@/lib/character-types";
import { Input } from "@/components/ui/form";
import { ChatFallbackAvatar } from "./chat-fallback-avatar";

type GroupCreateModalProps = {
    onClose: () => void;
    onCreate: (groupName: string, participantIds: string[], isSpectator: boolean, userParticipantIds?: string[]) => void;
};

export function GroupCreateModal({ onClose, onCreate }: GroupCreateModalProps) {
    const activeActor = getActiveChatActor();
    const identities = loadUserIdentities();
    const defaultUserEntity = activeActor.chatAccountId
        ? makeAltEntityId(activeActor.chatAccountId)
        : (activeActor.ownerUserId ? makeUserEntityId(activeActor.ownerUserId) : (identities[0] ? makeUserEntityId(identities[0].id) : ""));

    const [step, setStep] = useState<"pick" | "name">("pick");
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const [selectedUserEntities, setSelectedUserEntities] = useState<Set<string>>(
        () => new Set(defaultUserEntity ? [defaultUserEntity] : []),
    );
    const [groupName, setGroupName] = useState("");
    const [isSpectator, setIsSpectator] = useState(false);

    const contacts = loadChatContacts();
    const chars = loadCharacters();

    const enriched = contacts
        .map(c => ({ ...c, char: chars.find(ch => ch.id === c.characterId) }))
        .filter(c => c.char && characterMatchesChatScope(c.characterId)) as (typeof contacts[number] & { char: Character })[];

    const toggle = (id: string) => {
        setSelectedIds(prev => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
        });
    };

    const toggleUser = (entityId: string) => {
        setSelectedUserEntities(prev => {
            const next = new Set(prev);
            if (next.has(entityId)) {
                // 非围观模式下至少保留一位用户
                if (next.size > 1) next.delete(entityId);
            } else {
                next.add(entityId);
            }
            return next;
        });
    };

    const selectedChars = [...selectedIds]
        .map(id => chars.find(c => c.id === id))
        .filter(Boolean) as Character[];

    const selectedUserNames = [...selectedUserEntities].map(entityId => {
        if (activeActor.chatAccountId && entityId === makeAltEntityId(activeActor.chatAccountId)) {
            return activeActor.identity?.name || "小号";
        }
        const rawUid = entityId.replace(/^user:/, "");
        return identities.find(u => u.id === rawUid)?.name || "用户";
    });
    const fallbackUserName = resolveChatScopeUserIdentity(undefined, "group_chat")?.name || "我";
    const defaultName = isSpectator
        ? selectedChars.map(c => c.name).join("、")
        : [...selectedChars.map(c => c.name), ...(selectedUserNames.length ? selectedUserNames : [fallbackUserName])].join("、");

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div className="modal-dialog" onClick={e => e.stopPropagation()}>
                {step === "pick" ? (
                    <>
                        <span className="modal-header-title">选择群成员</span>
                        {enriched.length === 0 ? (
                            <span className="menu-desc">暂无联系人，请先添加好友</span>
                        ) : (
                            <div className="chat-contact-list">
                                {enriched.map(c => {
                                    const isSelected = selectedIds.has(c.characterId);
                                    return (
                                        <div
                                            key={c.characterId}
                                            className="chat-contact-item"
                                            onClick={() => toggle(c.characterId)}
                                        >
                                            <div className="chat-contact-avatar" style={isSelected ? { outline: "3px solid var(--c-success)", outlineOffset: "2px" } : undefined}>
                                                {resolveChatCharacterAvatar(c.char) ? (
                                                    <img src={resolveChatCharacterAvatar(c.char)} alt="" />
                                                ) : (
                                                    <ChatFallbackAvatar />
                                                )}
                                            </div>
                                            <span className="chat-contact-name">{c.char.name}</span>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                        {selectedIds.size >= 2 && (
                            <button
                                onClick={() => setStep("name")}
                                className="ui-btn ui-btn-success w-full"
                            >
                                下一步 ({selectedIds.size} 人)
                            </button>
                        )}
                        {selectedIds.size === 1 && (
                            <p className="ts-12 text-[var(--c-icon)] text-center m-0">至少选择 2 位成员</p>
                        )}
                    </>
                ) : (
                    <>
                        <span className="modal-header-title">群聊名称</span>
                        <div className="w-full">
                            <Input
                                autoFocus
                                value={groupName}
                                onChange={e => setGroupName(e.target.value)}
                                placeholder={defaultName || "请输入群名"}
                                className="ui-input w-full"
                            />
                        </div>
                        <div className="chat-contact-list">
                            {selectedChars.map(c => (
                                <div key={c.id} className="chat-contact-item">
                                    <div className="chat-contact-avatar">
                                        {resolveChatCharacterAvatar(c) ? (
                                            <img src={resolveChatCharacterAvatar(c)} alt="" />
                                        ) : (
                                            <ChatFallbackAvatar />
                                        )}
                                    </div>
                                    <span className="chat-contact-name">{c.name}</span>
                                </div>
                            ))}
                        </div>
                        {!isSpectator && identities.length > 0 && (
                            <div className="flex flex-col gap-1.5 w-full">
                                <span className="ts-12 font-semibold text-[var(--c-text-title)]">
                                    加入群聊的用户身份（可单选或多选）
                                </span>
                                <div className="flex flex-wrap gap-1.5">
                                    {activeActor.chatAccountId && (
                                        <button
                                            type="button"
                                            onClick={() => toggleUser(makeAltEntityId(activeActor.chatAccountId!))}
                                            className={`ui-btn ts-12 py-1 px-2.5 ${selectedUserEntities.has(makeAltEntityId(activeActor.chatAccountId)) ? "ui-btn-primary" : "ui-btn-outline"}`}
                                        >
                                            小号：{activeActor.identity?.name || "小号"}
                                        </button>
                                    )}
                                    {identities.map(u => {
                                        const entityId = makeUserEntityId(u.id);
                                        const picked = selectedUserEntities.has(entityId);
                                        return (
                                            <button
                                                key={u.id}
                                                type="button"
                                                onClick={() => toggleUser(entityId)}
                                                className={`ui-btn ts-12 py-1 px-2.5 ${picked ? "ui-btn-primary" : "ui-btn-outline"}`}
                                            >
                                                {u.name || "未命名用户"}
                                            </button>
                                        );
                                    })}
                                </div>
                                <span className="ts-11 text-[var(--c-icon)]">
                                    每个用户切换身份后以自己的名字发言，视图中的“我”会自动对应当前操作用户。
                                </span>
                            </div>
                        )}
                        <label
                            className="flex items-start gap-2 w-full cursor-pointer select-none"
                            onClick={() => setIsSpectator(prev => !prev)}
                        >
                            <input
                                type="checkbox"
                                checked={isSpectator}
                                onChange={() => {}}
                                className="mt-[3px] shrink-0"
                            />
                            <span className="ts-13 text-[var(--c-text)]">
                                围观模式：我不加入群聊
                                <span className="block ts-12 text-[var(--c-icon)]">只围观他们自己聊天，你不能发言，群主是第一位成员</span>
                            </span>
                        </label>
                        <div className="flex gap-2 w-full">
                            <button
                                onClick={() => setStep("pick")}
                                className="ui-btn ui-btn-ghost flex-1"
                            >
                                返回
                            </button>
                            <button
                                onClick={() => onCreate(
                                    groupName.trim() || defaultName,
                                    [...selectedIds],
                                    isSpectator,
                                    isSpectator ? [] : [...selectedUserEntities],
                                )}
                                className="ui-btn ui-btn-success flex-1"
                            >
                                创建
                            </button>
                        </div>
                    </>
                )}
            </div>
        </div>
    );
}
