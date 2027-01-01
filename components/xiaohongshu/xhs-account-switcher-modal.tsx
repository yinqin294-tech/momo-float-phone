"use client";

import { useMemo, useRef, useState, type ChangeEvent } from "react";
import { Check, ImagePlus, Plus, Trash2 } from "lucide-react";
import { compressAndSaveXhsImage } from "@/lib/xiaohongshu-media";
import {
  createXhsUserAltAccount,
  deleteXhsUserAltAccount,
  isValidXhsId,
  loadXhsAccountsBucket,
  normalizeXhsIdInput,
  resolveXhsAccountAvatar,
  switchActiveXhsUserAccount,
} from "@/lib/xiaohongshu-v2-storage";
import { switchActorAccountForPerspective } from "@/lib/xiaohongshu-perspective";
import { XHS_V2_DEFAULT_AVATARS, type XhsAccountProfile, type XhsActorPerspective } from "@/lib/xiaohongshu-v2-types";
import { XhsGenderIcon, resolveXhsGenderKind } from "./xhs-gender-badge";

type XhsAccountSwitcherModalProps = {
  ownerUserId: string;
  perspective?: XhsActorPerspective;
  allowCreateAlt?: boolean;
  userAccounts: XhsAccountProfile[];
  activeAccountId: string | null;
  imageMap?: Record<string, string>;
  chatUserAvatarUrl?: string;
  onAvatarAssetCreated?: (assetId: string, previewUrl: string) => void;
  onUpdated: () => void;
  onClose: () => void;
  onNotice?: (message: string) => void;
};

export function XhsAccountSwitcherModal({
  ownerUserId,
  perspective,
  allowCreateAlt = true,
  userAccounts,
  activeAccountId,
  imageMap,
  chatUserAvatarUrl,
  onAvatarAssetCreated,
  onUpdated,
  onClose,
  onNotice,
}: XhsAccountSwitcherModalProps) {
  const isCharacterPerspective = perspective?.kind === "character";
  const canCreateAlt = allowCreateAlt && !isCharacterPerspective;
  const [creating, setCreating] = useState(false);
  const [nickname, setNickname] = useState("");
  const [xhsIdInput, setXhsIdInput] = useState("");
  const [bio, setBio] = useState("");
  const [ipLocation, setIpLocation] = useState("上海");
  const [gender, setGender] = useState("♀");
  const [avatar, setAvatar] = useState<string>(XHS_V2_DEFAULT_AVATARS[1]);
  const [avatarAssetId, setAvatarAssetId] = useState<string | undefined>(undefined);
  const [errMsg, setErrMsg] = useState("");
  const altAvatarFileRef = useRef<HTMLInputElement | null>(null);

  async function handleAltAvatarUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const saved = await compressAndSaveXhsImage(file, { maxWidth: 400, maxHeight: 400, quality: 0.85 });
      setAvatar(saved.previewUrl);
      setAvatarAssetId(saved.assetId);
      onAvatarAssetCreated?.(saved.assetId, saved.previewUrl);
    } catch (err) {
      onNotice?.(err instanceof Error ? err.message : "上传小号头像失败");
    }
  }

  const xhsIdHint = useMemo(() => {
    const trimmed = xhsIdInput.trim();
    if (!trimmed) return { ok: true, text: "留空自动生成全站唯一小红书号" };
    const normalized = normalizeXhsIdInput(trimmed);
    if (!isValidXhsId(normalized)) return { ok: false, text: "需为 4~24 位字母、数字或下划线" };
    const bucket = loadXhsAccountsBucket(ownerUserId);
    if (bucket.xhsIdIndex[normalized.toLowerCase()]) {
      return { ok: false, text: `「${normalized}」已被占用` };
    }
    return { ok: true, text: `可用：${normalized}` };
  }, [ownerUserId, xhsIdInput]);

  function handleSwitch(account: XhsAccountProfile) {
    if (account.id === activeAccountId) {
      onClose();
      return;
    }
    if (perspective) {
      const res = switchActorAccountForPerspective(perspective, account.id);
      if (!res.ok) {
        onNotice?.(res.error || "切换账号失败");
        return;
      }
    } else {
      switchActiveXhsUserAccount(ownerUserId, account.id);
    }
    onUpdated();
    onNotice?.(`已切换至「${account.nickname}」`);
    onClose();
  }

  function handleCreateAlt() {
    const cleanNick = nickname.trim();
    if (!cleanNick) {
      setErrMsg("请填写小号昵称");
      return;
    }
    if (!xhsIdHint.ok) {
      setErrMsg(xhsIdHint.text);
      return;
    }
    setErrMsg("");
    const { account } = createXhsUserAltAccount(ownerUserId, {
      nickname: cleanNick,
      xhsId: xhsIdInput.trim() ? normalizeXhsIdInput(xhsIdInput) : undefined,
      avatar: avatarAssetId ? XHS_V2_DEFAULT_AVATARS[1] : avatar,
      avatarAssetId,
      bio: bio.trim() || "小号随便发点日常。",
      gender,
      ipLocation: ipLocation.trim() || "未知",
      switchImmediately: true,
    });
    onUpdated();
    onNotice?.(`已创建并切换到小号「${account.nickname}」（小红书号：${account.xhsId}）`);
    onClose();
  }

  function handleDeleteAlt(account: XhsAccountProfile) {
    const res = deleteXhsUserAltAccount(ownerUserId, account.id);
    if (!res.ok) {
      onNotice?.(res.error || "删除小号失败");
      return;
    }
    onUpdated();
    onNotice?.(`已注销小号「${account.nickname}」`);
  }

  return (
    <div className="xhs-modal-backdrop" onClick={onClose}>
      <section
        className="xhs-profile-edit-sheet xhs-v2-sheet"
        onClick={event => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="切换账号与管理小号"
      >
        <header className="xhs-profile-edit-header">
          <strong>{isCharacterPerspective ? "切换账号 / 隐藏马甲" : "切换账号 / 小号管理"}</strong>
          <button type="button" className="xhs-sheet-close-btn" onClick={onClose} aria-label="关闭">×</button>
        </header>

        <div className="xhs-profile-edit-body">
          <div className="xhs-v2-account-list">
            {userAccounts.map((acc) => {
              const isActive = acc.id === activeAccountId;
              const kindLabel =
                acc.kind === "character_main"
                  ? "大号"
                  : acc.kind === "character_alt"
                    ? "马甲"
                    : acc.kind === "user_main"
                      ? "主号"
                      : "小号";
              return (
                <div key={acc.id} className={`xhs-v2-account-row ${isActive ? "is-active" : ""}`}>
                  <button
                    type="button"
                    className="xhs-v2-account-pick"
                    onClick={() => handleSwitch(acc)}
                  >
                    <img
                      src={resolveXhsAccountAvatar(acc, [], { imageMap, chatUserAvatarUrl })}
                      alt=""
                      className="xhs-v2-account-avatar"
                    />
                    <div className="xhs-v2-account-meta">
                      <div>
                        <strong>{acc.nickname}</strong>
                        <span className="xhs-v2-kind-pill">
                          {kindLabel}
                        </span>
                      </div>
                      <em>小红书号：{acc.xhsId} · IP {acc.ipLocation}</em>
                    </div>
                    {isActive ? <Check size={16} className="xhs-v2-active-check" /> : null}
                  </button>
                  {canCreateAlt && acc.kind === "user_alt" ? (
                    <button
                      type="button"
                      className="xhs-v2-saved-del"
                      onClick={() => handleDeleteAlt(acc)}
                      aria-label="删除小号"
                    >
                      <Trash2 size={14} />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>

          {!canCreateAlt ? null : !creating ? (
            <button
              type="button"
              className="xhs-v2-ghost-btn"
              onClick={() => setCreating(true)}
            >
              <Plus size={15} />
              创建一个新的小红书小号
            </button>
          ) : (
            <div className="xhs-v2-ai-box">
              <span className="xhs-profile-edit-section-title">NEW ALT <em>新建小号</em></span>
              <div className="xhs-onboarding-avatar-row">
                <button
                  type="button"
                  className="xhs-onboarding-avatar-btn"
                  onClick={() => altAvatarFileRef.current?.click()}
                  aria-label="上传小号自定义头像"
                >
                  <img src={avatar} alt="" />
                  <span className="xhs-onboarding-avatar-badge">
                    <ImagePlus size={13} />
                  </span>
                </button>
                <input
                  ref={altAvatarFileRef}
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={handleAltAvatarUpload}
                />
                <div className="xhs-onboarding-avatar-presets">
                  <span>点击头像从相册上传，或选默认头像</span>
                  <div>
                    {XHS_V2_DEFAULT_AVATARS.map((src) => (
                      <button
                        key={src}
                        type="button"
                        className={!avatarAssetId && avatar === src ? "is-selected" : ""}
                        onClick={() => {
                          setAvatar(src);
                          setAvatarAssetId(undefined);
                        }}
                      >
                        <img src={src} alt="" />
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <input
                className="xhs-profile-edit-pill"
                value={nickname}
                onChange={e => setNickname(e.target.value)}
                placeholder="小号昵称（如：momo_熬夜冠军）"
                maxLength={40}
              />
              <input
                className="xhs-profile-edit-pill"
                value={xhsIdInput}
                onChange={e => setXhsIdInput(e.target.value)}
                placeholder="自定义小红书号（留空自动分配）"
                maxLength={24}
              />
              <em className={`xhs-id-hint ${xhsIdHint.ok ? "is-auto" : "is-invalid"}`}>
                {xhsIdHint.text}
              </em>
              <div className="xhs-profile-edit-row-2">
                <div className="xhs-profile-edit-gender">
                  <button
                    type="button"
                    className={`is-female ${resolveXhsGenderKind(gender) === "female" ? "is-active" : ""}`}
                    onClick={() => setGender("♀")}
                    aria-label="女"
                  >
                    <XhsGenderIcon gender="female" size={15} />
                  </button>
                  <button
                    type="button"
                    className={`is-male ${resolveXhsGenderKind(gender) === "male" ? "is-active" : ""}`}
                    onClick={() => setGender("♂")}
                    aria-label="男"
                  >
                    <XhsGenderIcon gender="male" size={15} />
                  </button>
                </div>
                <input
                  className="xhs-profile-edit-pill"
                  value={ipLocation}
                  onChange={e => setIpLocation(e.target.value)}
                  placeholder="IP属地"
                  maxLength={24}
                />
              </div>
              <input
                className="xhs-profile-edit-pill"
                value={bio}
                onChange={e => setBio(e.target.value)}
                placeholder="小号签名（可选）"
                maxLength={160}
              />
              {errMsg ? <div className="xhs-onboarding-error">{errMsg}</div> : null}
              <div className="xhs-v2-inline-actions">
                <button type="button" className="xhs-profile-edit-footer-cancel" onClick={() => setCreating(false)}>
                  取消
                </button>
                <button type="button" className="xhs-profile-edit-footer-save" onClick={handleCreateAlt}>
                  创建并切换
                </button>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
