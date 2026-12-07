import { ConversationStore, LiveTurnTracker, NO_CAPTION_TEXT } from "../src/engine/conversation.js";
import { EchoGate, rmsInt16 } from "../src/engine/echo-gate.js";

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err && err.message ? err.message : err) });
  }
}
function eq(actual, expected, label = "") {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label} expected ${e} got ${a}`);
}
function ok(cond, label) {
  if (!cond) throw new Error(label || "assertion failed");
}

function makeEnv({ chatKey = "A", playing = false } = {}) {
  const journal = { artworkChats: {} };
  const env = { journal, saves: 0, clock: 1000, chatKey, playing, done: [] };
  env.store = new ConversationStore({
    getJournal: () => env.journal,
    persist: () => {
      env.saves += 1;
      return true;
    },
  });
  env.tracker = new LiveTurnTracker({
    store: env.store,
    getContext: () => ({ chatKey: env.chatKey, roomNum: "711" }),
    isModelAudioPlaying: () => env.playing,
    onModelMessageDone: (info) => env.done.push(info),
    now: () => env.clock,
  });
  env.view = (key = "A") => env.store.list(key).map((m) => `${m.role}:${m.status}:${m.text}`);
  return env;
}

// ---------- ConversationStore ----------
test("S1 normalize legacy entries", () => {
  const env = makeEnv();
  env.journal.artworkChats.A = [
    { role: "user", text: "老问题", source: "api", time: "10:00", retryPhotoB64: "xxx" },
    { role: "model", text: "老回答", source: "live", time: "10:01" },
    { role: "model", text: "", status: "pending" },
    { role: "model", text: "", status: "streaming" },
    { role: "model", text: "半句", status: "streaming" },
    null,
    { role: "system", text: "bad role" },
  ];
  const list = env.store.list("A");
  eq(list.map((m) => `${m.role}:${m.source}:${m.status}:${m.text}`), [
    "user:text:done:老问题",
    "model:live:done:老回答",
    "model:text:error:",
    "model:text:interrupted:半句",
  ]);
  ok(list.every((m) => m.id && !("retryPhotoB64" in m)), "ids assigned, retry photo dropped");
  ok(list[2].errorCode === "ABORTED", "pending becomes retryable error");
});

test("S2 append / update / remove / events / persistence", () => {
  const env = makeEnv();
  const kinds = [];
  env.store.addEventListener("change", (e) => kinds.push(`${e.detail.kind}:${e.detail.chatKey}`));
  const u = env.store.append("A", { role: "user", text: "你好", hasImage: true, thumb: "data:x" });
  const m = env.store.append("A", { role: "model", status: "pending" });
  eq([u.status, u.source, u.hasImage, m.status, m.text], ["done", "text", true, "pending", ""]);
  env.store.update("A", m.id, { text: "回答", status: "done" });
  eq(env.view(), ["user:done:你好", "model:done:回答"]);
  env.store.update("A", m.id, { status: "error", error: "坏了", errorCode: "HTTP_400" });
  eq(env.store.get("A", m.id).error, "坏了");
  env.store.update("A", m.id, { status: "pending", error: "", errorCode: "" });
  ok(!("error" in env.store.get("A", m.id)), "empty patch value deletes optional key");
  env.store.remove("A", m.id);
  eq(env.view(), ["user:done:你好"]);
  ok(kinds.includes("append:A") && kinds.includes("update:A") && kinds.includes("remove:A"), "events");
  ok(env.saves >= 3, "persist called");
  ok(env.journal.artworkChats.A.length === 1, "journal mutated in place");
});

test("S3 insert before + move + clear", () => {
  const env = makeEnv();
  const m = env.store.append("A", { role: "model", text: "答" });
  const u = env.store.append("A", { role: "user", text: "问" }, { before: m.id });
  eq(env.view(), ["user:done:问", "model:done:答"]);
  env.store.move("A", [u.id, m.id], "B");
  eq(env.view("A"), []);
  eq(env.view("B"), ["user:done:问", "model:done:答"]);
  env.store.clear("B");
  eq(env.view("B"), []);
  ok(!("B" in env.journal.artworkChats), "chat key deleted");
});

test("S4 buildModelContext filters, merges and starts with user", () => {
  const env = makeEnv();
  const s = env.store;
  s.append("A", { role: "model", text: "开场白（无用户）", source: "live" });
  s.append("A", { role: "user", text: "问题一" });
  s.append("A", { role: "user", text: "补充一", hasImage: true });
  s.append("A", { role: "model", text: "回答一" });
  s.append("A", { role: "user", text: "本地搜索", source: "local" });
  s.append("A", { role: "model", text: "本地结果", source: "local" });
  s.append("A", { role: "user", text: "问题二", source: "live" });
  s.append("A", { role: "model", text: "被打断的回答", source: "live", status: "interrupted" });
  s.append("A", { role: "model", text: "", status: "pending" });
  s.append("A", { role: "model", text: "出错", status: "error" });
  const nc = s.append("A", { role: "model", text: NO_CAPTION_TEXT, source: "live" });
  s.update("A", nc.id, { noCaption: true });
  const ctx = s.buildModelContext("A");
  eq(ctx.map((t) => `${t.role}:${t.text}`), [
    "user:问题一\n补充一",
    "model:回答一",
    "user:问题二",
    "model:被打断的回答",
  ]);
  ok(ctx[0].hasImage && ctx[0].imageId, "merged turn keeps image id");
  const capped = s.buildModelContext("A", { maxChars: 8 });
  ok(capped.length === 0 || capped[0].role === "user", "char cap never yields a leading model turn");
  const roomy = s.buildModelContext("A", { maxChars: 14 });
  eq(roomy.map((t) => `${t.role}:${t.text}`), ["user:问题二", "model:被打断的回答"]);
  const excluded = s.buildModelContext("A", { excludeIds: ctx[2].ids });
  eq(excluded.map((t) => t.role), ["user", "model"]);
});

test("S5 unseenForLive skips seen ids and reports considered ids", () => {
  const env = makeEnv();
  const s = env.store;
  const a = s.append("A", { role: "user", text: "暗号是蓝孔雀" });
  const b = s.append("A", { role: "model", text: "记住了" });
  const c = s.append("A", { role: "user", text: "第二问" });
  const first = s.unseenForLive("A", new Set());
  eq(first.turns, [
    { role: "user", text: "暗号是蓝孔雀" },
    { role: "model", text: "记住了" },
    { role: "user", text: "第二问" },
  ]);
  eq(first.ids, [a.id, b.id, c.id]);
  const second = s.unseenForLive("A", new Set([a.id, b.id]));
  eq(second.turns, [{ role: "user", text: "第二问" }]);
  eq(s.unseenForLive("A", new Set(first.ids)).turns, []);
});

test("S6 trims to 60 messages and 4 thumbnails; RAM photos capped", () => {
  const env = makeEnv();
  for (let i = 0; i < 70; i += 1) {
    const m = env.store.append("A", { role: i % 2 ? "model" : "user", text: `t${i}`, thumb: i % 2 ? "" : "data:t" });
    env.store.setPhoto(m.id, `photo${i}`);
  }
  const list = env.store.list("A");
  eq(list.length, 60);
  eq(list[0].text, "t10");
  eq(list.filter((m) => m.thumb).length, 4);
  eq(env.store.photoByMsgId.size, 6);
  ok(env.store.getPhoto(list[59].id) === "photo69", "latest photo kept");
});

test("S7 quota failure strips thumbs and retries; failPending settles in-flight messages", () => {
  const journal = { artworkChats: {} };
  let calls = 0;
  const store = new ConversationStore({
    getJournal: () => journal,
    persist: () => {
      calls += 1;
      return calls !== 2;
    },
  });
  store.append("A", { role: "user", text: "带图", thumb: "data:thumb" });
  store.append("A", { role: "model", status: "pending" });
  ok(calls >= 3, "second persist failed and was retried");
  ok(!journal.artworkChats.A[0].thumb, "thumb stripped after quota failure");
  const stream = store.append("A", { role: "model", text: "讲到一半", status: "streaming", source: "live" });
  store.failPending("已切换博物馆");
  eq(journal.artworkChats.A.map((m) => m.status), ["done", "error", "interrupted"]);
  eq(journal.artworkChats.A[1].error, "已切换博物馆");
  ok(stream.status === "interrupted", "streaming settled");
});

test("S8 journal swap (museum switch) is picked up through getJournal", () => {
  const env = makeEnv();
  env.store.append("A", { role: "user", text: "卢浮宫" });
  let resets = 0;
  env.store.addEventListener("change", (e) => {
    if (e.detail.kind === "reset") resets += 1;
  });
  env.journal = { artworkChats: { A: [{ role: "user", text: "奥赛", time: "09:00" }] } };
  env.store.notifyReset();
  eq(env.view(), ["user:done:奥赛"]);
  eq(resets, 1);
});

// ---------- LiveTurnTracker ----------
test("V1 normal voice turn", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("这幅画");
  t.onInputDelta("是谁画的");
  eq(env.view(), ["user:streaming:这幅画是谁画的"]);
  t.onModelAudio();
  t.onOutputDelta("这是");
  t.onOutputDelta("达芬奇");
  eq(env.view(), ["user:done:这幅画是谁画的", "model:streaming:这是达芬奇"]);
  t.onTurnComplete();
  eq(env.view(), ["user:done:这幅画是谁画的", "model:done:这是达芬奇"]);
  eq(env.done.map((d) => `${d.userText}=>${d.modelText}:${d.status}`), ["这幅画是谁画的=>这是达芬奇:done"]);
  ok(env.store.list("A").every((m) => m.source === "live" && t.seenIds.has(m.id)), "live source + seen");
});

test("V2 question transcript arrives after the answer started", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onModelAudio();
  t.onOutputDelta("这是");
  env.clock += 2500;
  t.onInputDelta("这幅画");
  env.clock += 400;
  t.onInputDelta("是谁画的");
  t.onOutputDelta("达芬奇");
  t.onTurnComplete();
  eq(env.view(), ["user:done:这幅画是谁画的", "model:done:这是达芬奇"]);
});

test("V2b question transcript arrives right after turnComplete", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onModelAudio();
  t.onOutputDelta("短回答");
  t.onTurnComplete();
  env.clock += 300;
  t.onInputDelta("迟到的问题");
  eq(env.view(), ["user:done:迟到的问题", "model:done:短回答"]);
  env.clock += 5000;
  t.onInputDelta("下一个问题");
  eq(env.view(), ["user:done:迟到的问题", "model:done:短回答", "user:streaming:下一个问题"]);
});

test("V3 transcript chunk trails in after turnComplete", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("问题");
  t.onModelAudio();
  t.onOutputDelta("回答一");
  t.onTurnComplete();
  env.clock += 200;
  t.onModelAudio();
  t.onOutputDelta("补充");
  eq(env.view(), ["user:done:问题", "model:done:回答一补充"]);
  env.clock += 4000;
  t.onOutputDelta("全新一句");
  eq(env.view(), ["user:done:问题", "model:done:回答一补充", "model:streaming:全新一句"]);
});

test("V4 barge-in keeps the interrupted reply and starts a new exchange", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("问题一");
  t.onModelAudio();
  t.onOutputDelta("这是一段很长的回答");
  env.clock += 4000;
  t.onInputDelta("等一下");
  t.onOutputDelta("（还在说）");
  eq(env.view(), ["user:done:问题一", "model:streaming:这是一段很长的回答（还在说）", "user:streaming:等一下"]);
  t.onInterrupted();
  t.onInputDelta("换个问题");
  t.onModelAudio();
  t.onOutputDelta("好的");
  t.onTurnComplete();
  eq(env.view(), [
    "user:done:问题一",
    "model:interrupted:这是一段很长的回答（还在说）",
    "user:done:等一下换个问题",
    "model:done:好的",
  ]);
  eq(env.done.map((d) => d.status), ["interrupted", "done"]);
});

test("V5 self-echo interruption never loses the reply", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("问题");
  t.onModelAudio();
  t.onOutputDelta("回答到一半");
  t.onInterrupted();
  eq(env.view(), ["user:done:问题", "model:interrupted:回答到一半"]);
  env.clock += 100;
  t.onOutputDelta("新的一句");
  eq(env.view(), ["user:done:问题", "model:interrupted:回答到一半", "model:streaming:新的一句"]);
});

test("V6 typed question in Live", () => {
  const env = makeEnv();
  const t = env.tracker;
  const u = t.noteUserTyped("暗号是什么", { hasImage: true, thumb: "data:t", photoBase64: "PHOTO" });
  eq([u.status, u.source, u.hasImage, env.store.getPhoto(u.id)], ["done", "live", true, "PHOTO"]);
  t.onModelAudio();
  t.onOutputDelta("暗号是蓝孔雀");
  t.onTurnComplete();
  eq(env.view(), ["user:done:暗号是什么", "model:done:暗号是蓝孔雀"]);
});

test("V7 typing while the model is speaking cuts it off; stale output joins the old reply", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("问题");
  t.onModelAudio();
  t.onOutputDelta("回答");
  env.playing = true;
  t.noteUserTyped("新问题");
  t.onOutputDelta("（旧回答尾巴）");
  t.onModelAudio();
  eq(env.view(), ["user:done:问题", "model:interrupted:回答（旧回答尾巴）", "user:done:新问题"]);
  t.onInterrupted();
  env.playing = false;
  t.onModelAudio();
  t.onOutputDelta("新回答");
  t.onTurnComplete();
  eq(env.view(), ["user:done:问题", "model:interrupted:回答（旧回答尾巴）", "user:done:新问题", "model:done:新回答"]);
});

test("V8 audio reply without any caption", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("问题");
  t.onModelAudio();
  t.onTurnComplete();
  eq(env.view(), ["user:done:问题", `model:done:${NO_CAPTION_TEXT}`]);
  ok(env.store.list("A")[1].noCaption === true, "flagged noCaption");
  eq(env.store.buildModelContext("A").map((x) => x.role), ["user"]);
  eq(env.done.length, 0);
});

test("V8b turnComplete with no output at all leaves no empty bubble", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("嗯");
  t.onTurnComplete();
  eq(env.view(), ["user:done:嗯"]);
  t.onOutputDelta("");
  t.onInputDelta("");
  eq(env.view(), ["user:done:嗯"]);
});

test("V9 leaving Live mid-reply keeps what was said", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("问题");
  t.onModelAudio();
  t.onOutputDelta("回答到");
  env.playing = true;
  const before = env.saves;
  t.finalizeAll();
  eq(env.view(), ["user:done:问题", "model:interrupted:回答到"]);
  ok(env.saves > before, "flushed");
  t.finalizeAll();
  eq(env.view(), ["user:done:问题", "model:interrupted:回答到"]);
});

test("V10 thinking mode: several replies in one exchange", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("问题");
  t.onModelAudio();
  t.onOutputDelta("让我想想");
  t.onTurnComplete({ thinking: true });
  env.clock += 300;
  t.onModelAudio();
  t.onOutputDelta("答案是X");
  t.onTurnComplete({ thinking: false });
  t.onIdle();
  eq(env.view(), ["user:done:问题", "model:done:让我想想", "model:done:答案是X"]);
  eq(env.done.map((d) => `${d.userText}=>${d.modelText}`), ["问题=>让我想想", "问题=>答案是X"]);
});

test("V11 a reply finishes in the chat where its exchange started", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("关于A的问题");
  t.onModelAudio();
  t.onOutputDelta("A的回答上半");
  env.chatKey = "B";
  t.onOutputDelta("下半");
  t.onTurnComplete();
  eq(env.view("A"), ["user:done:关于A的问题", "model:done:A的回答上半下半"]);
  eq(env.view("B"), []);
  t.onInputDelta("关于B的问题");
  eq(env.view("B"), ["user:streaming:关于B的问题"]);
  eq(env.done[0].ctx.chatKey, "A");
});

test("V12 two consecutive voice turns", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("第一问");
  t.onModelAudio();
  t.onOutputDelta("第一答");
  t.onTurnComplete();
  env.clock += 3000;
  t.onInputDelta("第二问");
  t.onModelAudio();
  t.onOutputDelta("第二答");
  t.onTurnComplete();
  eq(env.view(), ["user:done:第一问", "model:done:第一答", "user:done:第二问", "model:done:第二答"]);
});

test("V13 empty user transcript placeholder is removed", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta(" ");
  t.onModelAudio();
  t.onOutputDelta("我没听清");
  t.onTurnComplete();
  eq(env.view(), ["model:done:我没听清"]);
});

test("V7b typed over a reply whose turn then completes normally", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("问题");
  t.onModelAudio();
  t.onOutputDelta("回答");
  env.playing = true;
  t.noteUserTyped("新问题");
  t.onTurnComplete();
  env.playing = false;
  env.clock += 900;
  t.onModelAudio();
  t.onOutputDelta("新回答");
  t.onTurnComplete();
  eq(env.view(), ["user:done:问题", "model:interrupted:回答", "user:done:新问题", "model:done:新回答"]);
  eq(env.done.map((d) => `${d.userText}=>${d.modelText}`), ["问题=>回答", "新问题=>新回答"]);
});

test("V14 typed right after a finished reply: a trailing chunk still joins the old reply", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("问题");
  t.onModelAudio();
  t.onOutputDelta("回答");
  t.onTurnComplete();
  env.clock += 200;
  t.noteUserTyped("追问");
  env.clock += 100;
  t.onOutputDelta("。");
  eq(env.view(), ["user:done:问题", "model:done:回答。", "user:done:追问"]);
  env.clock += 1200;
  t.onModelAudio();
  t.onOutputDelta("追问的回答");
  t.onTurnComplete();
  eq(env.view(), ["user:done:问题", "model:done:回答。", "user:done:追问", "model:done:追问的回答"]);
});

test("V14b typed follow-up before late punctuation: new model audio opens new reply within grace window", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onInputDelta("问一");
  t.onModelAudio();
  t.onOutputDelta("答一");
  t.onTurnComplete();
  env.clock += 20;
  t.noteUserTyped("问二");
  env.clock += 130;
  t.onOutputDelta("。");
  env.clock += 220;
  t.onModelAudio();
  t.onOutputDelta("答二");
  t.onTurnComplete();
  eq(env.view(), ["user:done:问一", "model:done:答一。", "user:done:问二", "model:done:答二"]);
});

test("V15 late question transcript continues after the turn closed", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.onModelAudio();
  t.onOutputDelta("答");
  t.onTurnComplete();
  env.clock += 200;
  t.onInputDelta("迟到");
  env.clock += 300;
  t.onInputDelta("的问题");
  eq(env.view(), ["user:done:迟到的问题", "model:done:答"]);
});

test("V16 typed question with no reply yet survives a stray turnComplete", () => {
  const env = makeEnv();
  const t = env.tracker;
  t.noteUserTyped("打字问题");
  t.onTurnComplete();
  t.onModelAudio();
  t.onOutputDelta("回答");
  t.onTurnComplete();
  eq(env.view(), ["user:done:打字问题", "model:done:回答"]);
  eq(env.done.map((d) => d.userText), ["打字问题"]);
});

// ---------- EchoGate ----------
function tone(amplitude, n = 1600) {
  const a = new Int16Array(n);
  for (let i = 0; i < n; i += 1) a[i] = Math.round(Math.sin(i / 3) * amplitude * 32767);
  return a;
}

test("E1 passthrough when the model is silent", () => {
  const gate = new EchoGate({ now: () => 0 });
  const chunk = tone(0.2);
  const res = gate.process(chunk, false);
  ok(res.chunks.length === 1 && res.chunks[0] === chunk && !res.barge, "raw chunk forwarded");
});

test("E2 echo is muted, loud speech barges in with backlog", () => {
  let clock = 0;
  const gate = new EchoGate({ now: () => clock });
  const playRms = rmsInt16(tone(0.3));
  for (let i = 0; i < 30; i += 1) gate.notePlayback(i * 100, i * 100 + 100, playRms);
  const echo = tone(0.09);
  let leaked = 0;
  for (let i = 0; i < 20; i += 1) {
    clock = i * 100 + 50;
    const res = gate.process(echo, true);
    if (res.barge || rmsInt16(res.chunks[0]) > 0) leaked += 1;
  }
  eq(leaked, 0, "echo chunks leaked");
  ok(gate.echoGain > 0.25 && gate.echoGain < 0.45, `echoGain learned ${gate.echoGain}`);
  const loud = tone(0.6);
  clock = 2050;
  const first = gate.process(loud, true);
  ok(!first.barge && rmsInt16(first.chunks[0]) === 0, "first loud chunk still gated");
  clock = 2150;
  const second = gate.process(loud, true);
  ok(second.barge, "second loud chunk opens the gate");
  ok(second.chunks.length === 4 && second.chunks[3] === loud, "backlog (3) + current chunk flushed");
  clock = 2250;
  const third = gate.process(echo, true);
  ok(!third.barge && third.chunks[0] === echo, "gate stays open until playback stops");
  gate.process(echo, false);
  ok(!gate.bargeOpen, "gate re-arms when the model is silent");
  ok(gate.echoGain < 0.6, "learned echo level survives");
});

test("E3 earbuds: quiet mic during playback, normal speech barges in quickly", () => {
  let clock = 0;
  const gate = new EchoGate({ now: () => clock });
  const playRms = rmsInt16(tone(0.3));
  for (let i = 0; i < 40; i += 1) gate.notePlayback(i * 100, i * 100 + 100, playRms);
  const hush = tone(0.002);
  for (let i = 0; i < 15; i += 1) {
    clock = i * 100 + 50;
    ok(!gate.process(hush, true).barge, "silence never barges");
  }
  const speech = tone(0.12);
  clock = 1550;
  gate.process(speech, true);
  clock = 1650;
  ok(gate.process(speech, true).barge, "normal speech barges in after 2 chunks");
});

test("E4 flushPlayback drops future reference audio", () => {
  let clock = 0;
  const gate = new EchoGate({ now: () => clock });
  for (let i = 0; i < 20; i += 1) gate.notePlayback(i * 100, i * 100 + 100, 0.2);
  clock = 450;
  gate.flushPlayback();
  ok(gate.playLog.every((p) => p.t0 < 450 && p.t1 <= 450), "nothing scheduled after flush");
});

const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
const lines = [`LOGIC_TESTS: pass=${pass} fail=${fail}`];
for (const r of results) if (!r.ok) lines.push(`FAIL ${r.name} :: ${r.detail}`);
document.getElementById("out").textContent = lines.join("\n");
document.title = "done";
