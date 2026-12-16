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
let llmMode = "ok"; // "ok" | "error"
let lastPrompt = "";

mock("lib/chat-engine.ts", {
  sendLLMRequest: async (_api, _preset, messages) => {
    llmCalls += 1;
    lastPrompt = messages.map(m => (typeof m.content === "string" ? m.content : "")).join("\n");
    if (llmMode === "error") {
      throw new Error("429 rate limited");
    }
    if (lastPrompt.includes("改变了接下来的计划")) {
      return JSON.stringify({
        blocks: [
          {
            durationMinutes: 25,
            locationNodeId: "cafe",
            activity: "和用户约在咖啡馆碰面",
            activityState: "out",
            availability: "available",
            companions: ["用户"],
            emoji: "☕",
            eventTag: { type: "meetup", summary: "临时改去咖啡馆", intensity: 2 },
          },
        ],
      });
    }
    return JSON.stringify({
      plans: [
        {
          characterId: "char_on",
          blocks: [
            {
              durationMinutes: 25,
              locationNodeId: "cafe",
              activity: "喝下午茶看书",
              activityState: "out",
              availability: "available",
              companions: [],
              emoji: "📖",
              eventTag: null,
            },
          ],
        },
      ],
    });
  },
});

async function main() {
  await load("lib/kv-db.ts").hydrateKvDb();
  await load("lib/settings-db.ts").hydrateSettingsDb();

  const settingsStorage = load("lib/settings-storage.ts");
  settingsStorage.saveApiConfigs([{ id: "api_mock", name: "Mock", provider: "openai", defaultModel: "mock-model" }]);
  const binding = settingsStorage.loadBindingConfig();
  binding.globalDefaults.apiConfigId = "api_mock";
  settingsStorage.saveBindingConfig(binding);

  const charStorage = load("lib/character-storage.ts");
  charStorage.saveCharacters([
    { id: "char_on", name: "林雾", persona: "独立设计师", createdAt: "", updatedAt: "" },
    { id: "char_off", name: "关灯NPC", persona: "未开启生活系统", createdAt: "", updatedAt: "" },
  ]);

  const lifeStorage = load("lib/life-engine-storage.ts");
  lifeStorage.saveCharacterLifeState({ ...lifeStorage.createDefaultLifeState("char_on"), enabled: true });
  lifeStorage.saveCharacterLifeState({ ...lifeStorage.createDefaultLifeState("char_off"), enabled: false });

  // 构造面对面地图节点（家 vs 咖啡馆，间隔明显，触发自动补「移动中」块）
  const mapStorage = load("lib/facing-map-storage.ts");
  const worlds = load("lib/character-world-storage.ts");
  const world = worlds.createCharacterWorldGroup("测试城");
  worlds.moveCharacterToWorld("char_on", world.id);
  let atlas = await mapStorage.createFacingAtlas(world.id, "星港市", ["char_on"], []);
  atlas = await mapStorage.saveMapPage(atlas.id, {
    ...atlas.pages[0],
    scaleMetersPer1000: 10000,
    places: [
      { id: "home", name: "公寓", category: "home", description: "家", x: 100, y: 100, homeCharacterIds: ["char_on"] },
      { id: "cafe", name: "街角咖啡馆", category: "food", description: "咖啡店", x: 520, y: 420 },
    ],
  });
  // 将 atlas.id 替换进 mock 的返回匹配中（resolveLocationNode 支持 placeId 匹配）

  const worldSettings = load("lib/world-schedule-settings.ts");
  const calStorage = load("lib/calendar-storage.ts");
  const timelineQuery = load("lib/world-timeline-query.ts");
  const engine = load("lib/world-schedule-engine.ts");
  const llmQueue = load("lib/world-llm-queue.ts");
  const eventBus = load("lib/world-event-bus.ts");

  // ── 校验 0：仅开启生活系统的角色参与滚动 ──
  assert.deepEqual(engine.listEligibleWorldScheduleCharacterIds(), ["char_on"]);

  // ── 校验 1：快走完时无缝预取接上 + 路程不够自动补「移动中」块 ──
  const now1 = new Date("2026-04-12T10:27:00");
  const basePastBlock = {
    id: "past_1",
    date: "2026-04-12",
    weekday: "周日",
    startTime: "09:30",
    endTime: "10:30",
    startAt: new Date("2026-04-12T09:30:00").toISOString(),
    endAt: new Date("2026-04-12T10:30:00").toISOString(),
    location: "公寓",
    locationNodeId: `map:${atlas.id}:home`,
    title: "在家整理画稿",
    colorKey: "blue",
    source: "generated",
    blockSource: "rolling",
    activityState: "home",
    availability: "available",
    createdAt: now1.toISOString(),
    updatedAt: now1.toISOString(),
  };
  calStorage.replaceCharacterFutureScheduleItems("char_on", new Date("2026-04-12T09:00:00"), [basePastBlock]);

  llmCalls = 0;
  llmMode = "ok";
  const tick1 = await engine.rollWorldSchedulesTick({ now: now1 });
  assert.equal(tick1.rolledByAi, 1, "剩余 3 分钟 <= 预取提前量 5 分钟，应触发 AI 预取");
  assert.equal(llmCalls, 1);

  const horizonAfter1 = timelineQuery.getTimelineHorizon("char_on", now1);
  assert.ok(horizonAfter1.remainingMinutes > 20, "预取后应无缝衔接下一段");
  const allBlocks1 = timelineQuery.loadCharacterTimelineBlocks("char_on", { fromDate: "2026-04-12", toDate: "2026-04-12" });
  assert.ok(allBlocks1.some(b => b.activityState === "moving"), "跨节点路程不足时应自动补移动中块");

  // 验证移动中位置插值派生
  const movingBlock = allBlocks1.find(b => b.activityState === "moving");
  const midMoveMs = (Date.parse(movingBlock.startAt) + Date.parse(movingBlock.endAt)) / 2;
  const midDerived = timelineQuery.deriveCharacterLocationFromSchedule("char_on", new Date(midMoveMs));
  assert.equal(midDerived.status, "moving");
  assert.ok(midDerived.progress >= 0.45 && midDerived.progress <= 0.55);

  // ── 校验 2：稳定状态（睡觉）续约 0 次 AI 调用 ──
  const sleepNow = new Date("2026-04-12T23:57:00");
  const sleepBlock = {
    ...basePastBlock,
    id: "sleep_1",
    startTime: "23:00",
    endTime: "23:59",
    startAt: new Date("2026-04-12T23:00:00").toISOString(),
    endAt: new Date("2026-04-12T23:59:00").toISOString(),
    title: "熟睡中",
    activityState: "sleeping",
    availability: "unreachable",
  };
  calStorage.replaceCharacterFutureScheduleItems("char_on", new Date("2026-04-12T22:50:00"), [sleepBlock]);
  const callsBeforeRenew = llmCalls;
  const tickSleep = await engine.rollWorldSchedulesTick({ now: sleepNow });
  assert.equal(tickSleep.renewed, 1, "深夜睡眠应走零调用续约");
  assert.equal(llmCalls, callsBeforeRenew, "稳定状态续约严禁产生 AI 调用");
  const afterRenewHorizon = timelineQuery.getTimelineHorizon("char_on", sleepNow);
  assert.equal(afterRenewHorizon.lastBlock?.blockSource, "renew");

  // ── 校验 3：聊天改日程后位置立刻变化，且绝不改动已发生过去块 ──
  const chatNow = new Date("2026-04-12T10:15:00");
  const changeRes = await engine.proposeScheduleChangeFromInteraction(
    {
      characterId: "char_on",
      source: "chat",
      activity: "去街角咖啡馆见用户",
      location: "街角咖啡馆",
      durationMinutes: 25,
    },
    { immediate: true, now: chatNow },
  );
  assert.equal(changeRes.applied, true);

  // 检查 09:30~10:15 的过去已发生部分保留完整，10:15 之后已变为新计划
  const pastCheck = timelineQuery.getActiveScheduleBlockAt("char_on", new Date("2026-04-12T09:45:00"));
  assert.equal(pastCheck?.title, "在家整理画稿", "聊天改日程绝不能覆盖已发生的过去块");
  assert.equal(pastCheck?.endTime, "10:15", "跨越 cutoff 的块应只截断未来部分");

  const rightNowDerived = timelineQuery.deriveCharacterLocationFromSchedule("char_on", new Date("2026-04-12T10:16:00"));
  assert.ok(
    rightNowDerived.status === "moving" || rightNowDerived.nodeName === "街角咖啡馆",
    "改日程后位置应立即变化（先移动或已到目的地）",
  );
  assert.ok(eventBus.loadRecentWorldEvents(10).some(e => e.type === "schedule_changed"));

  // 冷却期内二次改日程不增加 AI 调用但仍立即生效
  const callsBeforeCooldown = llmCalls;
  const cooldownRes = await engine.proposeScheduleChangeFromInteraction(
    {
      characterId: "char_on",
      source: "chat",
      activity: "顺路买甜品",
      location: "街角咖啡馆",
      durationMinutes: 15,
    },
    { immediate: true, now: new Date("2026-04-12T10:16:00") },
  );
  assert.equal(cooldownRes.applied, true);
  assert.equal(cooldownRes.usedAi, false, "冷却期内应跳过重复 AI 调用");
  assert.equal(llmCalls, callsBeforeCooldown);

  // ── 校验 4：限流/出错/超额时平滑降级且不留空档 + 聊天优先让路 ──
  llmMode = "error";
  worldSettings.saveWorldScheduleSettings({ dailyCallLimit: 50 });
  const failNow = new Date("2026-04-12T15:00:00");
  const tickFail = await engine.rollWorldSchedulesTick({ now: failNow });
  assert.equal(tickFail.fallbackCount, 1, "LLM 限流报错时应降级为 fallback");
  const fallbackBlock = timelineQuery.getActiveScheduleBlockAt("char_on", new Date("2026-04-12T15:05:00"));
  assert.ok(fallbackBlock, "降级后绝不能留空档");
  assert.equal(fallbackBlock.blockSource, "fallback");

  // 优先级测试：聊天进行中时 schedule_roll 暂停让路，聊天释放后才执行
  const releaseChat = llmQueue.enterChatLlmPriorityWindow();
  let rollStartedDuringChat = false;
  const deferredTask = llmQueue.enqueueWorldLlmTask({
    priority: "schedule_roll",
    skipQuota: true,
    run: async () => {
      rollStartedDuringChat = true;
      return "done";
    },
  });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(rollStartedDuringChat, false, "聊天进行中时低优滚动任务必须让路");
  releaseChat();
  assert.equal(await deferredTask, "done", "聊天结束后排队任务自动恢复执行");

  console.log("PASS world schedule stage A: rolling prefetch, travel moving block, zero-call stable renew, chat schedule change protecting past, cooldown, fallback on error, and chat priority queue.");
}

main()
  .then(() => process.exit(0))
  .catch(err => {
    console.error(err instanceof Error ? err.stack : String(err));
    process.exit(1);
  });
