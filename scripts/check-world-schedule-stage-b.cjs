const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const ts = require("typescript");
require("fake-indexeddb/auto");
const { window } = require("linkedom").parseHTML('<html><body><div id="root"></div></body></html>');

Object.assign(global, {
  window,
  document: window.document,
  HTMLElement: window.HTMLElement,
  Node: window.Node,
  Event: window.Event,
  CustomEvent: window.CustomEvent,
});

const local = new Map();
global.localStorage = window.localStorage = {
  getItem: key => local.get(key) ?? null,
  setItem: (key, value) => local.set(key, value),
  removeItem: key => local.delete(key),
  key: index => [...local.keys()][index],
  get length() { return local.size; },
};

const project = path.resolve(__dirname, "..");
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  return resolve.call(
    this,
    request.startsWith("@/") ? path.join(project, request.slice(2)) : request,
    parent,
    ...rest,
  );
};
for (const ext of [".ts", ".tsx"]) {
  require.extensions[ext] = (module, filename) =>
    module._compile(
      ts.transpileModule(fs.readFileSync(filename, "utf8"), {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.CommonJS,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      }).outputText,
      filename,
    );
}

const load = name => require(path.join(project, name));
function mock(name, exports) {
  const id = path.join(project, name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

let llmCalls = 0;
mock("lib/chat-engine.ts", {
  sendLLMRequest: async () => {
    llmCalls += 1;
    throw new Error("Stage B map presence & NPC rules must never invoke LLM");
  },
});

async function main() {
  await load("lib/kv-db.ts").hydrateKvDb();
  await load("lib/settings-db.ts").hydrateSettingsDb();

  const charStorage = load("lib/character-storage.ts");
  const lifeStorage = load("lib/life-engine-storage.ts");
  const calStorage = load("lib/calendar-storage.ts");
  const mapStorage = load("lib/facing-map-storage.ts");
  const worlds = load("lib/character-world-storage.ts");
  const worldSettings = load("lib/world-schedule-settings.ts");
  const presence = load("lib/world-map-presence.ts");
  const scheduleEngine = load("lib/world-schedule-engine.ts");
  const memStorage = load("lib/memory-storage.ts");
  const parser = load("lib/rich-message-parser.ts");
  const thumbCache = load("lib/avatar-thumb-cache.ts");

  const world = worlds.createCharacterWorldGroup("海风市");
  let atlas = await mapStorage.createFacingAtlas(world.id, "海风市中心", ["char_main"], []);
  atlas = await mapStorage.saveMapPage(atlas.id, {
    ...atlas.pages[0],
    scaleMetersPer1000: 10000,
    places: [
      { id: "home", name: "海景公寓", category: "home", description: "住处", x: 100, y: 100, homeCharacterIds: ["char_main"] },
      { id: "office", name: "星辰大厦", category: "work", description: "公司", x: 500, y: 100 },
      { id: "cafe", name: "梧桐咖啡馆", category: "food", description: "咖啡店", x: 500, y: 450 },
      { id: "park", name: "北郊湿地", category: "park", description: "公园", x: 880, y: 860 },
    ],
    vectorLayer: {
      style: "city",
      zones: [],
      roads: [
        {
          id: "r1",
          name: "滨海大道",
          kind: "avenue",
          points: [{ x: 100, y: 100 }, { x: 300, y: 100 }, { x: 500, y: 100 }],
        },
        {
          id: "r2",
          name: "",
          kind: "street",
          points: [{ x: 500, y: 100 }, { x: 500, y: 450 }],
        },
      ],
    },
  });
  const page = atlas.pages[0];

  const chars = [
    { id: "char_main", name: "林雾", avatar: "https://example.com/a.png", chatAvatar: "https://example.com/chat_a.png", chatAvatarEnabled: true, persona: "主角色", createdAt: "", updatedAt: "" },
    { id: "char_off", name: "未开生活角色", avatar: null, persona: "不上地图", createdAt: "", updatedAt: "" },
    {
      id: "npc_barista",
      name: "阿哲店长",
      avatar: null,
      persona: "咖啡馆老板",
      createdAt: "",
      updatedAt: "",
      npcConfig: {
        enabled: true,
        npcKind: "fixed",
        relationToChar: "咖啡馆店长",
        defaultLocationNodeId: `map:${atlas.id}:cafe`,
        defaultLocationName: "梧桐咖啡馆",
        businessHours: { start: "09:00", end: "21:00" },
        canTriggerStory: true,
      },
    },
    {
      id: "npc_assistant",
      name: "小周助理",
      avatar: null,
      persona: "贴身助理",
      createdAt: "",
      updatedAt: "",
      npcConfig: {
        enabled: true,
        npcKind: "major",
        relatedCharacterId: "char_main",
        relationToChar: "助理",
        followRule: "work",
        defaultLocationNodeId: `map:${atlas.id}:office`,
        defaultLocationName: "星辰大厦",
        canTriggerStory: true,
      },
    },
    {
      id: "npc_driver",
      name: "老陈司机",
      avatar: null,
      persona: "专职司机",
      createdAt: "",
      updatedAt: "",
      npcConfig: {
        enabled: true,
        npcKind: "major",
        relatedCharacterId: "char_main",
        relationToChar: "司机",
        followRule: "on_call",
        canTriggerStory: false,
      },
    },
    {
      id: "npc_nanny",
      name: "张姨",
      avatar: null,
      persona: "住家保姆",
      createdAt: "",
      updatedAt: "",
      npcConfig: {
        enabled: true,
        npcKind: "major",
        relatedCharacterId: "char_main",
        relationToChar: "保姆",
        followRule: "home",
        canTriggerStory: true,
      },
    },
  ];
  charStorage.saveCharacters(chars);
  for (const c of chars) {
    worlds.moveCharacterToWorld(c.id, world.id);
  }
  lifeStorage.saveCharacterLifeState({ ...lifeStorage.createDefaultLifeState("char_main"), enabled: true });
  lifeStorage.saveCharacterLifeState({ ...lifeStorage.createDefaultLifeState("char_off"), enabled: false });

  // ── 校验 1：头像读取优先聊天头像并缓存缩略图 ──
  assert.equal(thumbCache.resolveWorldAvatarSource(chars[0]), "https://example.com/chat_a.png");
  await thumbCache.ensureAvatarThumb("char_main", thumbCache.resolveWorldAvatarSource(chars[0]));
  assert.ok(thumbCache.getAvatarThumbCacheSize() >= 1);

  // ── 校验 2：道路名严格规则（有道路名写道路名，无道路名必须留空 ""，绝不造假路程地名） ──
  const nodes = scheduleEngine.buildWorldLocationNodesForCharacter("char_main");
  const homeNode = nodes.find(n => n.placeId === "home");
  const officeNode = nodes.find(n => n.placeId === "office");
  const cafeNode = nodes.find(n => n.placeId === "cafe");
  const parkNode = nodes.find(n => n.placeId === "park");
  assert.equal(presence.findRoadNameBetweenNodes(homeNode, officeNode), "滨海大道");
  assert.equal(presence.findRoadNameBetweenNodes(officeNode, cafeNode), "", "无名称道路不得编造道路名");
  assert.equal(presence.findRoadNameBetweenNodes(homeNode, parkNode), "", "无连接道路必须返回空字符串");

  // 验证日程校验器生成移动块时遵循严格道路名规则
  const validatedNamed = scheduleEngine.validateAndAdjustProposedBlocks({
    cutoffMs: new Date("2026-04-12T08:30:00").getTime(),
    startFromMs: new Date("2026-04-12T08:30:00").getTime(),
    windowMaxMinutes: 30,
    previousNode: homeNode,
    nodes,
    proposed: [{ durationMinutes: 20, locationNodeId: officeNode.id, activity: "晨会", activityState: "working" }],
    blockSource: "rolling",
  });
  const movingNamed = validatedNamed.items.find(i => i.activityState === "moving");
  assert.equal(movingNamed?.location, "滨海大道", "有真实道路名时移动块地点写道路名");

  const validatedUnnamed = scheduleEngine.validateAndAdjustProposedBlocks({
    cutoffMs: new Date("2026-04-12T12:00:00").getTime(),
    startFromMs: new Date("2026-04-12T12:00:00").getTime(),
    windowMaxMinutes: 30,
    previousNode: officeNode,
    nodes,
    proposed: [{ durationMinutes: 20, locationNodeId: cafeNode.id, activity: "喝咖啡", activityState: "out" }],
    blockSource: "rolling",
  });
  const movingUnnamed = validatedUnnamed.items.find(i => i.activityState === "moving");
  assert.equal(movingUnnamed?.location, "", "无道路名时移动块 location 必须为空串，不写路程文案");

  // ── 校验 3：移动中沿路线插值 + 司机随叫随到伴随移动 + 写入极简 NPC 联动记忆（零 AI 调用） ──
  calStorage.replaceCharacterFutureScheduleItems("char_main", new Date("2026-04-12T08:00:00"), [
    {
      id: "move_1",
      date: "2026-04-12",
      weekday: "周日",
      startTime: "08:30",
      endTime: "08:50",
      startAt: new Date("2026-04-12T08:30:00").toISOString(),
      endAt: new Date("2026-04-12T08:50:00").toISOString(),
      location: "滨海大道",
      locationNodeId: officeNode.id,
      fromNodeId: homeNode.id,
      fromLocationName: "海景公寓",
      toNodeId: officeNode.id,
      toLocationName: "星辰大厦",
      title: "前往星辰大厦",
      colorKey: "blue",
      source: "generated",
      blockSource: "rolling",
      activityState: "moving",
      availability: "available",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    {
      id: "work_1",
      date: "2026-04-12",
      weekday: "周日",
      startTime: "09:30",
      endTime: "11:00",
      startAt: new Date("2026-04-12T09:30:00").toISOString(),
      endAt: new Date("2026-04-12T11:00:00").toISOString(),
      location: "星辰大厦",
      locationNodeId: officeNode.id,
      title: "召开季度评审会",
      colorKey: "green",
      source: "generated",
      blockSource: "rolling",
      activityState: "working",
      availability: "busy",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ]);

  const movingTime = new Date("2026-04-12T08:40:00"); // 50% 移动进度 + 08:40 未到咖啡馆 09:00 营业时间
  const snapMoving = presence.deriveMapPresenceSnapshot({
    atlas,
    page,
    characters: chars,
    now: movingTime,
    focusCharacterIds: ["char_main"],
  });

  // 未开启生活系统的 char_off 不应上地图
  assert.equal(snapMoving.allEntities.some(e => e.id === "char_off"), false, "未开生活系统角色不上地图");
  // 08:40 咖啡馆尚未营业（09:00-21:00），固定 NPC 不应出现
  assert.equal(snapMoving.allEntities.some(e => e.id === "npc_barista"), false, "非营业时段固定 NPC 不应出现");
  // 主角色沿滨海大道中点 (300, 100) 插值
  const mainMoving = snapMoving.allEntities.find(e => e.id === "char_main");
  assert.ok(mainMoving && mainMoving.isMoving);
  assert.ok(Math.abs(mainMoving.point.x - 300) <= 5 && Math.abs(mainMoving.point.y - 100) <= 5, "移动中头像应沿路线插值到中点");
  // 司机随叫随到实时伴随在路线上
  const driverMoving = snapMoving.allEntities.find(e => e.id === "npc_driver");
  assert.ok(driverMoving && driverMoving.isMoving && Math.abs(driverMoving.point.x - 300) <= 5, "司机应在移动中伴随");
  // 保姆常驻主角色住处
  const nannyEntity = snapMoving.allEntities.find(e => e.id === "npc_nanny");
  assert.equal(nannyEntity?.placeId, "home", "保姆应驻守在关联角色住处");

  // ── 校验 4：营业时段固定 NPC 出现 + 主角上班时助理跟随到工作地 + 写入极简联动记忆 ──
  const workTime = new Date("2026-04-12T10:00:00");
  const snapWork = presence.deriveMapPresenceSnapshot({
    atlas,
    page,
    characters: chars,
    now: workTime,
    focusCharacterIds: ["char_main"],
  });
  const barista = snapWork.allEntities.find(e => e.id === "npc_barista");
  assert.ok(barista && barista.placeId === "cafe" && barista.canTriggerStory === true, "营业时段固定 NPC 应出现在默认地点并可触发剧情");
  const assistant = snapWork.allEntities.find(e => e.id === "npc_assistant");
  assert.ok(assistant && assistant.placeId === "office" && assistant.activity.includes("季度评审会"), "助理应随 char 上班日程同步到工作地");

  // 等待异步 IndexedDB 记忆写入落盘，校验 NPC 联动记忆存在且极简小体积（<= 6 条槽位）
  await new Promise(r => setTimeout(r, 60));
  const assistantMemories = await memStorage.loadMemoryEntries("npc_assistant");
  assert.ok(assistantMemories.some(m => m.metadata?.kind === "world_npc_link" && m.content.includes("林雾")), "主要 NPC 联动事件应写入该 NPC 的极简长期记忆");
  assert.ok(assistantMemories.every(m => m.content.length <= 60 && !m.embedding), "NPC 联动记忆必须简短且不存向量以保证极小存储体积");

  // ── 校验 5：位置共享（设置项 + 聊天控制标记）与同屏上限聚合 ──
  const parsedShare = parser.parseAIResponse("我把定位开给你了。\n[位置共享:开启]", []);
  assert.equal(parsedShare.locationShareUpdate, true);
  worldSettings.saveWorldScheduleSettings({ mapVisibilityMode: "shared_only", sharedLocationCharacterIds: [] });
  const snapHidden = presence.deriveMapPresenceSnapshot({ atlas, page, characters: chars, now: workTime });
  assert.equal(snapHidden.allEntities.some(e => e.id === "char_main"), false, "shared_only 且未共享时隐藏角色位置");
  assert.equal(snapHidden.hiddenByVisibilityCount, 1);

  worldSettings.setCharacterLocationShared("char_main", true);
  worldSettings.saveWorldScheduleSettings({ mapMaxVisibleAvatars: 2 });
  const snapClustered = presence.deriveMapPresenceSnapshot({ atlas, page, characters: chars, now: workTime, focusCharacterIds: ["char_main"] });
  assert.ok(snapClustered.singles.length + snapClustered.clusters.length <= 2, "同屏渲染槽位不得超过设置上限");
  assert.ok(snapClustered.clusters.length >= 1, "同地点多人超限时应自动聚合为簇");

  // ── 校验 6：直接套用「角色」APP 原生配角标签 + 关系连线，且严格隔离不同世界的角色 ──
  const otherWorld = worlds.createCharacterWorldGroup("平行世界·雪都");
  const otherChar = { id: "char_other_world", name: "异世界角色", avatar: null, persona: "另一世界", createdAt: "", updatedAt: "" };
  const taggedNpc = { id: "npc_tagged_sister", name: "林小妹", avatar: null, persona: "主角亲妹妹", tags: ["配角"], createdAt: "", updatedAt: "" };
  charStorage.saveCharacters([...chars, otherChar, taggedNpc]);
  worlds.moveCharacterToWorld("char_main", world.id);
  worlds.moveCharacterToWorld("npc_tagged_sister", world.id);
  worlds.addCharacterWorldRelation(world.id, "npc_tagged_sister", "char_main", "亲妹妹");
  worlds.moveCharacterToWorld("char_other_world", otherWorld.id);
  lifeStorage.saveCharacterLifeState({ ...lifeStorage.createDefaultLifeState("char_other_world"), enabled: true });
  calStorage.replaceCharacterFutureScheduleItems("char_other_world", new Date("2026-04-12T09:00:00"), [
    {
      id: "other_work",
      date: "2026-04-12",
      weekday: "周日",
      startTime: "09:00",
      endTime: "12:00",
      startAt: new Date("2026-04-12T09:00:00").toISOString(),
      endAt: new Date("2026-04-12T12:00:00").toISOString(),
      location: "星辰大厦",
      locationNodeId: officeNode.id,
      title: "在平行世界办公",
      colorKey: "blue",
      source: "generated",
      blockSource: "rolling",
      activityState: "working",
      availability: "busy",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ]);

  worldSettings.saveWorldScheduleSettings({ mapVisibilityMode: "all", mapMaxVisibleAvatars: 12 });
  const snapScoped = presence.deriveMapPresenceSnapshot({
    atlas,
    page,
    characters: charStorage.loadCharacters(),
    now: workTime,
    focusCharacterIds: ["char_main"],
  });
  assert.equal(snapScoped.allEntities.some(e => e.id === "char_other_world"), false, "不同世界的角色绝不可以出现在同一张地图上");
  const sisterEntity = snapScoped.allEntities.find(e => e.id === "npc_tagged_sister");
  assert.ok(sisterEntity && sisterEntity.kind === "major_npc" && sisterEntity.placeId === "home" && sisterEntity.relationToChar === "亲妹妹", "原生「配角」标签 + 世界关系连线应自动套用为主要 NPC 联动");

  // 全程零 AI 调用
  assert.equal(llmCalls, 0, "阶段 B 地图派生、固定 NPC、主要 NPC 与联动记忆必须全程零 AI 调用");

  console.log("PASS world schedule stage B: road-name guard, smooth route interpolation, zero-call fixed/major NPCs, inherited tags/relations, cross-world isolation, compact NPC linkage memory, visibility sharing, and avatar cap clustering.");
}

main()
  .then(() => process.exit(0))
  .catch(err => {
    console.error(err instanceof Error ? err.stack : String(err));
    process.exit(1);
  });
