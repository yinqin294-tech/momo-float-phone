// Mail system full-chain checks (Phases 1-4): multi-user isolation, 80/60 quota pruning,
// non-destructive built-in preset patching, memory projection, blacklist reachout, and background deferral.
// No real API calls or network requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
require('fake-indexeddb/auto');

const { window } = require('linkedom').parseHTML('<html><body><div id="root"></div></body></html>');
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
  setItem: (key, value) => local.set(key, String(value)),
  removeItem: key => local.delete(key),
  key: i => [...local.keys()][i],
  get length() { return local.size; },
};

const project = path.resolve(__dirname, '..');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  return origResolve.call(this, request.startsWith('@/') ? path.join(project, request.slice(2)) : request, parent, ...rest);
};
for (const ext of ['.ts', '.tsx']) {
  require.extensions[ext] = (module, filename) => {
    const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    module._compile(output, filename);
  };
}
require.extensions['.css'] = () => {};

const load = name => require(path.join(project, name));
function mock(name, exports) {
  const id = path.join(project, name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

let llmResponder = async () => '{"subject":"测试主题","body":"测试正文","saveAsDraft":false}';
const llmCalls = [];
mock('lib/chat-engine.ts', {
  sendLLMRequest: async (...args) => {
    llmCalls.push({ messages: args[2], options: args[5] });
    return llmResponder(args);
  },
});

async function main() {
  const kv = load('lib/kv-db.ts');
  await kv.hydrateKvDb();
  await load('lib/settings-db.ts').hydrateSettingsDb();

  const settings = load('lib/settings-storage.ts');
  const builtin = load('lib/builtin-preset.ts');
  const chatScope = load('lib/chat-scope-storage.ts');
  const charStorage = load('lib/character-storage.ts');
  const chatStorage = load('lib/chat-storage.ts');
  await chatStorage.hydrateChatStorage();

  // ── 1. 内置预设无损补齐校验 ──────────────────────────────────────────────
  const baseBuiltin = builtin.createBuiltinPreset();
  const customMainText = '用户自定义的主提示词，绝不能被覆盖';
  const legacyPreset = {
    ...baseBuiltin,
    prompts: baseBuiltin.prompts
      .filter(p => !p.identifier.startsWith('mail_'))
      .map(p => (p.identifier === 'main' ? { ...p, content: customMainText } : p)),
    prompt_order: (baseBuiltin.prompt_order || []).filter(e => !e.identifier.startsWith('mail_')),
  };
  settings.savePresets([legacyPreset]);
  const loadedPresets = settings.loadPresets();
  const patched = loadedPresets.find(p => p.builtIn);
  assert.ok(patched, 'built-in preset should exist');
  for (const id of ['mail_common_instruction', 'mail_reply_format', 'mail_blacklist_reachout', 'mail_proxy_reply']) {
    assert.ok(patched.prompts.some(p => p.identifier === id), `missing patched prompt ${id}`);
    assert.ok(patched.prompt_order.some(e => e.identifier === id), `missing patched prompt_order ${id}`);
  }
  assert.equal(patched.prompts.find(p => p.identifier === 'main')?.content, customMainText, 'user custom prompt must be preserved');

  // ── 2. 准备双用户与角色环境 ──────────────────────────────────────────────
  settings.saveApiConfigs([
    { id: 'api-mail', name: 'mail-test', provider: 'openai', baseUrl: 'https://example.invalid', apiKey: 'test', model: 'test' },
  ]);
  const binding = settings.loadBindingConfig();
  binding.globalDefaults.apiConfigId = 'api-mail';
  settings.saveBindingConfig(binding);

  settings.saveUserIdentities([
    { id: 'u1', name: '林初', avatarUrl: '' },
    { id: 'u2', name: '周宁', avatarUrl: '' },
  ]);
  charStorage.saveCharacters([
    { id: 'c1', name: '沈屿', avatar: null, persona: '深情但有点嘴硬', personality: '执着', wechatID: 'c1', createdAt: '', updatedAt: '' },
  ]);
  chatScope.setActiveUserIdentity('u1');

  const mailStorage = load('lib/mail-storage.ts');
  const mailMemory = load('lib/mail-memory.ts');
  const mailEngine = load('lib/mail-engine.ts');
  const worldQueue = load('lib/world-llm-queue.ts');

  // ── 3. 多用户隔离校验（用户视图 + 查手机角色视图 + 草稿隔离） ──────────────
  const userA = mailStorage.toMailParticipantFromAccount('user:u1', '林初');
  const userB = mailStorage.toMailParticipantFromAccount('user:u2', '周宁');
  const char1 = mailStorage.toMailParticipantFromAccount('char:c1', '沈屿');
  const npc = { entityId: 'npc:物业中心', name: '物业中心', address: 'service@estate.mail' };

  await mailStorage.sendMailBetweenAccounts({
    senderAccountId: 'char:c1',
    senderParticipant: char1,
    to: [userA],
    subject: '给林初的私信',
    body: '仅限林初可见的内容',
    ownerUserId: 'user:u1',
  });
  await mailStorage.saveMailDraft({
    ownerAccountId: 'char:c1',
    to: [userA],
    subject: '写给林初的草稿',
    body: '没敢发给林初的话',
    ownerUserId: 'user:u1',
  });
  await mailStorage.deliverMessageToMailbox({
    ownerAccountId: 'char:c1',
    conversationKey: 'conv_npc_notice',
    folder: 'inbox',
    category: 'work',
    from: npc,
    to: [char1],
    subject: '物业通知',
    body: '明日停水检修',
    isSystemTemplate: true,
    originKind: 'finance_bill',
  });

  const u1Threads = await mailStorage.loadVisibleMailThreadsForUser('user:u1', { folder: 'all' });
  const u2Threads = await mailStorage.loadVisibleMailThreadsForUser('user:u2', { folder: 'all' });
  assert.equal(u1Threads.length, 1);
  assert.equal(u2Threads.length, 0, 'User B must not see User A mailbox');

  const charVisibleForU1 = await mailStorage.loadVisibleMailThreadsForCharacter('c1', 'user:u1', { folder: 'all' });
  const charVisibleForU2 = await mailStorage.loadVisibleMailThreadsForCharacter('c1', 'user:u2', { folder: 'all' });
  assert.equal(charVisibleForU1.length, 3, 'User A sees own mail, own draft, and non-user mail');
  assert.equal(charVisibleForU2.length, 1, 'User B must only see non-user mail, never User A mail or draft');
  assert.equal(charVisibleForU2[0].thread.subject, '物业通知');

  const statsForU2 = await mailStorage.getVisibleCharacterMailboxStats('c1', 'user:u2');
  assert.equal(statsForU2.draftCount, 0, 'User B stats must not leak User A draft count');

  // 记忆投影过滤：普通往来进记忆，草稿和系统模板不进记忆
  const memEntries = mailMemory.loadMailProjectionEntries('c1');
  assert.equal(memEntries.length, 1);
  assert.equal(memEntries[0].ownerUserId, 'user:u1');
  assert.ok(memEntries[0].content.includes('给林初的私信'));

  // ── 4. 单邮箱 80 封 / 60 线索容量裁剪校验 ────────────────────────────────
  const quotaOwner = 'user:u2';
  // 先写 1 封星标普通邮件，确保不被优先淘汰
  const protectedRes = await mailStorage.deliverMessageToMailbox({
    ownerAccountId: quotaOwner,
    conversationKey: 'conv_starred_keep',
    folder: 'inbox',
    category: 'primary',
    from: char1,
    to: [userB],
    subject: '星标珍藏',
    body: '星标邮件必须保留',
    ownerUserId: quotaOwner,
  });
  await mailStorage.toggleMailThreadStar(protectedRes.thread.id);

  // 批量灌入 65 条系统模板线索（每条 1 封）
  const baseTs = Date.now() - 100_000;
  for (let i = 0; i < 65; i += 1) {
    await mailStorage.deliverMessageToMailbox({
      ownerAccountId: quotaOwner,
      conversationKey: `sys_promo_${i}`,
      folder: 'inbox',
      category: 'promotions',
      from: { entityId: 'sys:shop', name: '商城', address: 'promo@shop.mail' },
      to: [userB],
      subject: `活动推广 ${i}`,
      body: `推广内容 ${i}`,
      createdAt: new Date(baseTs + i * 1000).toISOString(),
      isRead: true,
      isSystemTemplate: true,
      originKind: 'shop_vip',
    });
  }
  const quotaStats = await mailStorage.getMailboxStats(quotaOwner);
  assert.ok(quotaStats.totalThreads <= 60, `threads should be <= 60, got ${quotaStats.totalThreads}`);
  assert.ok(quotaStats.totalMessages <= 80, `messages should be <= 80, got ${quotaStats.totalMessages}`);
  const keptStarred = await mailStorage.loadMailThreadById(protectedRes.thread.id);
  assert.ok(keptStarred, 'starred thread must survive quota eviction');

  // 单条超长线索 > 80 封消息时，保留最新 80 封而不清空整条线索
  const megaOwner = 'user:mega_quota_test';
  const megaUser = mailStorage.toMailParticipantFromAccount(megaOwner, '测试用户');
  for (let i = 0; i < 85; i += 1) {
    await mailStorage.deliverMessageToMailbox({
      ownerAccountId: megaOwner,
      conversationKey: 'conv_mega_single',
      folder: 'inbox',
      category: 'primary',
      from: char1,
      to: [megaUser],
      subject: '超长往来',
      body: `第 ${i + 1} 封消息`,
      createdAt: new Date(baseTs + i * 1000).toISOString(),
      isSystemTemplate: true,
    });
  }
  const megaStats = await mailStorage.getMailboxStats(megaOwner);
  assert.equal(megaStats.totalThreads, 1, 'single mega thread must not be wiped');
  assert.equal(megaStats.totalMessages, 80, 'single mega thread messages must be capped at 80');

  // ── 5. Phase 4：拉黑破冰通道 + 桌面通知隔离 + 后台避让调度 ──────────────
  const sessionU1 = chatStorage.createOrGetSession('c1');
  const setSessionBlacklisted = (sessionId, isBlacklisted) => {
    const all = chatStorage.loadChatSessions().map(s => (s.id === sessionId ? { ...s, isBlacklisted } : s));
    chatStorage.saveChatSessions(all);
  };
  setSessionBlacklisted(sessionU1.id, true);

  const targets = mailEngine.findBlacklistedPrivateTargets('c1');
  assert.equal(targets.length, 1);
  assert.equal(targets[0].ownerUserId, 'user:u1');

  // 5a. 后台队列避让校验：活跃聊天生成期间 priority="other" 必须挂起，释放后立即执行
  let bgExecuted = false;
  const releaseChatWindow = worldQueue.enterActiveChatGenerationWindow();
  const deferredTask = worldQueue.enqueueWorldLlmTask({
    priority: 'other',
    skipQuota: true,
    label: 'mail:blacklist_reachout',
    run: async () => {
      bgExecuted = true;
      return 'done';
    },
  });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(bgExecuted, false, 'other-priority mail task must defer during active chat generation');
  releaseChatWindow();
  assert.equal(await deferredTask, 'done');
  assert.equal(bgExecuted, true, 'deferred task must run once chat generation finishes');

  // 5b. 存草稿分支（saveAsDraft: true）：仅写入角色草稿箱，不投递用户收件箱，不弹通知
  const notices = [];
  window.addEventListener(mailStorage.MAIL_INCOMING_NOTICE_EVENT, e => {
    notices.push(e.detail);
  });

  llmResponder = async () => JSON.stringify({
    subject: '还是算了',
    body: '写了半天还是没敢发出去。',
    saveAsDraft: true,
  });
  const draftResult = await mailEngine.executeBlacklistMailReachout({
    target: targets[0],
    triggerSource: 'schedule_roll',
    triggerContext: '下班路上想起拉黑的事',
    bypassQueue: true,
  });
  assert.equal(draftResult.triggered, true);
  assert.equal(draftResult.outcome, 'draft');
  assert.equal(notices.length, 0, 'draft must not trigger incoming mail notice');
  assert.equal((await mailStorage.loadVisibleMailThreadsForUser('user:u1', { folder: 'all' })).length, 1);

  // 5c. 发送分支（saveAsDraft: false）：当活跃用户为 u2 时不弹桌面通知（防跨用户泄密）
  chatScope.setActiveUserIdentity('u2');
  llmResponder = async () => JSON.stringify({
    subject: '能听我解释一次吗',
    body: '消息发不过去，只能给你写邮件。',
    saveAsDraft: false,
  });
  const sentWhileU2Active = await mailEngine.executeBlacklistMailReachout({
    target: targets[0],
    triggerSource: 'sudden_event',
    bypassQueue: true,
  });
  assert.equal(sentWhileU2Active.triggered, true);
  assert.equal(sentWhileU2Active.outcome, 'sent');
  assert.equal(notices.length, 0, 'must not show desktop notice for User A when User B is active');

  // 5d. 切回 u1 为活跃用户，再次发送时弹出桌面轻通知并写入记忆投影
  chatScope.setActiveUserIdentity('u1');
  const sentWhileU1Active = await mailEngine.executeBlacklistMailReachout({
    target: targets[0],
    triggerSource: 'scheduler_tick',
    bypassQueue: true,
  });
  assert.equal(sentWhileU1Active.triggered, true);
  assert.equal(sentWhileU1Active.outcome, 'sent');
  assert.equal(notices.length, 1, 'active target user must receive incoming mail notice');
  assert.equal(notices[0].ownerAccountId, 'user:u1');
  assert.equal(notices[0].isBlacklistReachout, true);
  assert.ok(
    llmCalls.some(c => Array.isArray(c.options?.appTags) && c.options.appTags.includes('blacklist_reachout')),
    'LLM request must pass ["mail", "blacklist_reachout"] tags',
  );
  const memAfterReachout = mailMemory.loadMailProjectionEntries('c1');
  assert.ok(
    memAfterReachout.some(m => m.originKind === 'blacklist_reachout' && m.ownerUserId === 'user:u1'),
    'blacklist reachout mail must be projected into character memory with ownerUserId',
  );

  // 5e. 生成中途用户解除拉黑时，安全放弃落盘
  llmResponder = async () => {
    setSessionBlacklisted(sessionU1.id, false);
    return JSON.stringify({ subject: '不应发出', body: '已解除拉黑', saveAsDraft: false });
  };
  const abortedAfterUnblock = await mailEngine.executeBlacklistMailReachout({
    target: targets[0],
    triggerSource: 'schedule_roll',
    bypassQueue: true,
  });
  assert.equal(abortedAfterUnblock.triggered, false);
  assert.equal(abortedAfterUnblock.reason, 'unblacklisted_during_generation');

  console.log('PASS mail system: preset non-destructive patching, multi-user isolation, 80/60 quota cap, memory projection, blacklist reachout (draft/sent/abort), notice isolation, and chat queue deferral.');
}

main()
  .then(() => process.exit(0))
  .catch(err => {
    console.error(err);
    process.exit(1);
  });
