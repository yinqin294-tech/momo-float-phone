"use client";

import { useMemo, useRef, useState, type ChangeEvent } from "react";
import { Check, ChevronLeft, ImagePlus, Sparkles, UserCheck } from "lucide-react";
import { getActiveChatActor } from "@/lib/chat-scope-storage";
import { compressAndSaveXhsImage } from "@/lib/xiaohongshu-media";
import {
  buildChatIdentityRegistrationDraft,
  isValidXhsId,
  loadXhsAccountsBucket,
  normalizeXhsIdInput,
  registerXhsMainAccount,
} from "@/lib/xiaohongshu-v2-storage";
import { XHS_V2_DEFAULT_AVATARS, type XhsAccountProfile } from "@/lib/xiaohongshu-v2-types";
import { XhsGenderIcon, resolveXhsGenderKind } from "./xhs-gender-badge";

type XhsOnboardingViewProps = {
  ownerUserId: string;
  onClose: () => void;
  onRegistered: (account: XhsAccountProfile) => void;
  onNotice?: (message: string) => void;
};

export function XhsOnboardingView({
  ownerUserId,
  onClose,
  onRegistered,
  onNotice,
}: XhsOnboardingViewProps) {
  const actor = useMemo(() => getActiveChatActor(), []);
  const chatDraft = useMemo(
    () => buildChatIdentityRegistrationDraft(actor.ownerIdentity),
    [actor.ownerIdentity],
  );

  const [mode, setMode] = useState<"quick" | "custom">("quick");
  const [nickname, setNickname] = useState(chatDraft.nickname);
  const [xhsIdInput, setXhsIdInput] = useState("");
  const [avatar, setAvatar] = useState(chatDraft.avatar);
  const [avatarAssetId, setAvatarAssetId] = useState<string | undefined>(undefined);
  const [bio, setBio] = useState(chatDraft.bio);
  const [gender, setGender] = useState(chatDraft.gender);
  const [ipLocation, setIpLocation] = useState(chatDraft.ipLocation);
  const [formError, setFormError] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);

  const xhsIdStatus = useMemo(() => {
    const trimmed = xhsIdInput.trim();
    if (!trimmed) return { kind: "auto" as const, text: "留空将自动分配全站唯一 9 位小红书号" };
    const normalized = normalizeXhsIdInput(trimmed);
    if (!isValidXhsId(normalized)) {
      return { kind: "invalid" as const, text: "小红书号需为 4~24 位字母、数字、下划线或连字符" };
    }
    const bucket = loadXhsAccountsBucket(ownerUserId);
    if (bucket.xhsIdIndex[normalized.toLowerCase()]) {
      return { kind: "taken" as const, text: `小红书号「${normalized}」已被占用` };
    }
    return { kind: "ok" as const, text: `可用：${normalized}` };
  }, [ownerUserId, xhsIdInput]);

  async function handleAvatarUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const saved = await compressAndSaveXhsImage(file, { maxWidth: 400, maxHeight: 400, quality: 0.85 });
      setAvatar(saved.previewUrl);
      setAvatarAssetId(saved.assetId);
    } catch (err) {
      onNotice?.(err instanceof Error ? err.message : "上传头像失败");
    }
  }

  function handleQuickRegister() {
    const { account } = registerXhsMainAccount(ownerUserId, {
      nickname: chatDraft.nickname,
      avatar: chatDraft.avatar,
      bio: chatDraft.bio,
      gender: chatDraft.gender,
      ipLocation: chatDraft.ipLocation,
      syncedFromChatIdentity: true,
    });
    onNotice?.(`欢迎加入小红书，${account.nickname}（小红书号：${account.xhsId}）`);
    onRegistered(account);
  }

  function handleCustomRegister() {
    const cleanNick = nickname.trim();
    if (!cleanNick) {
      setFormError("请先给自己起一个小红书昵称");
      return;
    }
    if (xhsIdStatus.kind === "invalid" || xhsIdStatus.kind === "taken") {
      setFormError(xhsIdStatus.text);
      return;
    }
    setFormError("");
    const { account } = registerXhsMainAccount(ownerUserId, {
      nickname: cleanNick,
      xhsId: xhsIdInput.trim() ? normalizeXhsIdInput(xhsIdInput) : undefined,
      avatar: avatarAssetId ? XHS_V2_DEFAULT_AVATARS[0] : avatar,
      avatarAssetId,
      bio: bio.trim() || "记录一点日常。",
      gender,
      ipLocation: ipLocation.trim() || "上海",
      syncedFromChatIdentity: false,
    });
    onNotice?.(`注册完成！小红书号：${account.xhsId}`);
    onRegistered(account);
  }

  return (
    <section className="xhs-app cp-xhs-module xhs-onboarding-shell">
      <header className="xhs-onboarding-topbar">
        <button type="button" className="cp-float-back" onClick={onClose} aria-label="返回桌面">
          <ChevronLeft size={22} strokeWidth={2.2} />
        </button>
        <span className="xhs-onboarding-owner-pill">
          当前用户：{actor.ownerIdentity?.name || ownerUserId}
        </span>
      </header>

      <div className="xhs-onboarding-scroll">
        <div className="xhs-onboarding-hero">
          <div className="xhs-onboarding-logo">小红书</div>
          <h1>标记我的生活</h1>
          <p>每个用户身份拥有独立的小红书空间、专属小红书号与世界观生态</p>
        </div>

        <div className="xhs-onboarding-mode-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "quick"}
            className={mode === "quick" ? "is-active" : ""}
            onClick={() => {
              setMode("quick");
              setFormError("");
            }}
          >
            <UserCheck size={15} />
            一键沿用聊天资料
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "custom"}
            className={mode === "custom" ? "is-active" : ""}
            onClick={() => {
              setMode("custom");
              setFormError("");
            }}
          >
            <Sparkles size={15} />
            自定义注册
          </button>
        </div>

        {mode === "quick" ? (
          <div className="xhs-onboarding-card">
            <div className="xhs-onboarding-preview-head">
              <div className="xhs-onboarding-preview-avatar">
                <img src={chatDraft.avatar} alt="" />
              </div>
              <div className="xhs-onboarding-preview-meta">
                <strong>{chatDraft.nickname}</strong>
                <span className="xhs-onboarding-preview-sub">
                  <XhsGenderIcon
                    gender={chatDraft.gender}
                    size={12}
                    className={resolveXhsGenderKind(chatDraft.gender) === "male" ? "is-male" : "is-female"}
                  />
                  <span>· IP {chatDraft.ipLocation}</span>
                </span>
                <p>{chatDraft.bio}</p>
              </div>
            </div>
            <div className="xhs-onboarding-hint">
              将自动生成全站唯一小红书号，注册后可随时编辑资料或创建多个小号。
            </div>
            <button
              type="button"
              className="xhs-onboarding-primary-btn"
              onClick={handleQuickRegister}
            >
              一键同步并开启小红书
            </button>
          </div>
        ) : (
          <div className="xhs-onboarding-card xhs-onboarding-form">
            <div className="xhs-onboarding-avatar-row">
              <button
                type="button"
                className="xhs-onboarding-avatar-btn"
                onClick={() => fileRef.current?.click()}
                aria-label="上传自定义头像"
              >
                <img src={avatar} alt="" />
                <span className="xhs-onboarding-avatar-badge">
                  <ImagePlus size={13} />
                </span>
              </button>
              <input ref={fileRef} type="file" accept="image/*" hidden onChange={handleAvatarUpload} />
              <div className="xhs-onboarding-avatar-presets">
                <span>点击头像上传，或挑选默认头像</span>
                <div>
                  {XHS_V2_DEFAULT_AVATARS.map((src) => (
                    <button
                      key={src}
                      type="button"
                      className={avatar === src ? "is-selected" : ""}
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

            <label className="xhs-onboarding-field">
              <span>小红书昵称 *</span>
              <input
                value={nickname}
                onChange={e => setNickname(e.target.value)}
                placeholder="给自己起一个有活人感的昵称"
                maxLength={40}
              />
            </label>

            <label className="xhs-onboarding-field">
              <span>小红书号（可选，全站唯一可搜索）</span>
              <input
                value={xhsIdInput}
                onChange={e => setXhsIdInput(e.target.value)}
                placeholder="如 lin_0421 或留空自动分配"
                maxLength={24}
              />
              <em className={`xhs-id-hint is-${xhsIdStatus.kind}`}>
                {xhsIdStatus.kind === "ok" ? <Check size={12} /> : null}
                {xhsIdStatus.text}
              </em>
            </label>

            <div className="xhs-onboarding-row-2">
              <div className="xhs-onboarding-field">
                <span>性别</span>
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
              </div>
              <label className="xhs-onboarding-field">
                <span>IP 属地</span>
                <input
                  value={ipLocation}
                  onChange={e => setIpLocation(e.target.value)}
                  placeholder="如 上海 / 北京 / 东京"
                  maxLength={24}
                />
              </label>
            </div>

            <label className="xhs-onboarding-field">
              <span>个人简介</span>
              <textarea
                value={bio}
                onChange={e => setBio(e.target.value)}
                placeholder="写一句简介，让别人认识你..."
                rows={2}
                maxLength={160}
              />
            </label>

            {formError ? <div className="xhs-onboarding-error">{formError}</div> : null}

            <button
              type="button"
              className="xhs-onboarding-primary-btn"
              onClick={handleCustomRegister}
            >
              完成注册并进入小红书
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
