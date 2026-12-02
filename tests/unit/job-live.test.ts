/**
 * job-live.test.ts — 求职采集实时画面与进度队列
 * ============================================================
 * 守真实事故：job_collect 采 3-5 分钟全程黑盒（画面只有一条「运行中」转圈），
 * 用户以为卡死；进度事件必须按 threadId 入队、SSE 层排空，截图必须在无页面/
 * 导航中时回退上一帧而不是抛错穿透到 HTTP 层。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  absorbJobFrame, beginJobLive, clearJobProgress, drainJobProgress, endJobLive, getJobLiveScreenshot,
  getJobLiveState, resetJobLiveForTest, setJobLiveThread, updateJobLive,
} from "../../src/server/job-live.js";

test("live 生命周期：begin → update → end，view 状态逐步可见", () => {
  resetJobLiveForTest();
  assert.equal(getJobLiveState(), null, "未开始时 view 必须为空（前端据此收起面板）");

  beginJobLive("collecting", "预检", "登录预检中");
  assert.equal(getJobLiveState()?.phase, "collecting");
  assert.equal(getJobLiveState()?.collected, 0);

  updateJobLive({ platform: "BOSS直聘", collected: 12, message: "正在采集" });
  const view = getJobLiveState();
  assert.equal(view?.platform, "BOSS直聘");
  assert.equal(view?.collected, 12);

  endJobLive("采集完成：共 23 条");
  assert.equal(getJobLiveState(), null, "end 后 view 必须清空");
});

test("进度队列按 threadId 隔离；线程清空后不再发布；end 收尾事件不丢", () => {
  resetJobLiveForTest();

  beginJobLive("login", "BOSS直聘", "等待扫码登录");

  assert.equal(drainJobProgress("thread-A").length, 0, "未绑定线程时不发布");

  setJobLiveThread("thread-A");
  updateJobLive({ message: "等待扫码/登录中" });
  const events = drainJobProgress("thread-A");
  assert.equal(events.length, 1);
  assert.equal(events[0].phase, "login");
  assert.match(events[0].message, /等待扫码/);

  // 排空后再 drain 必须为空（幂等消费），且不影响其它线程
  assert.equal(drainJobProgress("thread-A").length, 0);
  setJobLiveThread("thread-B");
  updateJobLive({ message: "x" });
  assert.equal(drainJobProgress("thread-A").length, 0, "切换线程后 A 不再收到事件");
  assert.equal(drainJobProgress("thread-B").length, 1);

  setJobLiveThread("thread-B");
  endJobLive("登录流程结束");
  const last = drainJobProgress("thread-B");
  assert.equal(last.length, 1, "endJobLive 在线程挂着时发布收尾事件");
  assert.equal(last[0].phase, "done");

  // 线程已清空：再 update 不发布（采集异常后工具 finally 清线程的兜底）
  setJobLiveThread(null);
  updateJobLive({ message: "孤儿事件" });
  assert.equal(drainJobProgress("thread-B").length, 0);

  clearJobProgress("thread-B");
});

test("帧去重：内容相同 frameId 不动（前端不换 src 不闪），变化才递增并缓存", () => {
  resetJobLiveForTest();
  const frameA = Buffer.from("jpeg-frame-A");
  const frameB = Buffer.from("jpeg-frame-B");
  // 显式推进时钟，避开 800ms 最小帧间隔节流。
  let now = 10_000;
  const at = () => (now += 1_000);

  assert.equal(getJobLiveScreenshot(), null, "无任何帧时返回 null（端点回 404）");

  assert.equal(absorbJobFrame(frameA, at()), 1, "首帧必须立刻可见，不受节流影响");
  assert.equal(absorbJobFrame(frameA, at()), 1, "同内容重复吸收不得推进帧号 —— 否则画面每秒重载闪烁");
  assert.equal(absorbJobFrame(frameB, at()), 2);
  assert.equal(absorbJobFrame(frameA, at()), 3, "内容回退到旧画面也是一次真实变化");
  assert.ok(getJobLiveScreenshot()?.equals(frameA), "截图端点服务的是最新缓存帧");
});

test("动画页节流：帧内容每轮都变时 frameId 至少间隔 800ms 才推进，最新字节仍可取到", () => {
  resetJobLiveForTest();
  // 智联登录页实测：背景动画 / 二维码刷新会让逐像素哈希每轮不同，不节流就是
  // 每个 500ms–1.2s 轮询都换一整张图 —— 用户看到的「一直在抽动」。
  let now = 50_000;
  const frame = (i: number) => Buffer.from(`anim-frame-${i}`);

  assert.equal(absorbJobFrame(frame(0), now), 1, "首帧立刻推进");
  assert.equal(absorbJobFrame(frame(1), now + 200), 1, "200ms 内变化被节流：frameId 不动，前端不换图");
  assert.equal(absorbJobFrame(frame(2), now + 500), 1, "仍在节流窗口内");
  assert.ok(getJobLiveScreenshot()?.equals(frame(2)), "节流期间 /screenshot 仍返回最新字节，不是旧帧");
  assert.equal(absorbJobFrame(frame(3), now + 900), 2, "超过 800ms 后下一次变化推进帧号");
  assert.equal(absorbJobFrame(frame(3), now + 1_000), 2, "同内容不重复推进");
  // 变化后又回到上一帧已推进过的内容：哈希等于 lastFrameHash，不推进（瞬态被吞掉是可接受的）。
  assert.equal(absorbJobFrame(frame(2), now + 5_000), 3, "与已推进的 frame(3) 不同即算真实变化");
});

test("内嵌画面只在无头模式出现：有头本地窗口不截图、不弹内嵌面板", async () => {
  // 真实反馈：本地打开外部 Chrome 登录时，内嵌画面仍每 1.2s 截图轮询，可见窗口
  // 反复内缩-恢复；桌面端本就有可见窗口，不该再嵌一份、更不该对它截图。
  resetJobLiveForTest();
  beginJobLive("login", "智联招聘", "等待扫码/登录中");
  const live = getJobLiveState();
  assert.equal(typeof live?.embedded, "boolean", "view 必须声明本轮是否需要内嵌画面");
  endJobLive("测试结束");

  const [jobLive, jobBrowser, jobStatus] = await Promise.all([
    readFile(new URL("../../src/server/job-live.ts", import.meta.url), "utf8"),
    readFile(new URL("../../src/server/job-browser.ts", import.meta.url), "utf8"),
    readFile(new URL("../../src/server/job.ts", import.meta.url), "utf8"),
  ]);
  assert.match(jobLive, /embedded: JOB_EMBEDDED_VIEW/, "内嵌开关必须与无头/容器判定同源");
  assert.match(jobLive, /if \(live\.embedded\) await captureFrame\(\)/, "有头模式不得做截图轮询");
  assert.match(jobLive, /!live \|\| !live\.embedded \|\| !livePage/, "截图入口自身也要兜底");
  assert.match(jobBrowser, /viewport: headless \? JOB_BROWSER_VIEWPORT : null/, "有头窗口必须用原生尺寸，不能套模拟视口");
  assert.match(jobStatus, /embeddedView: JOB_EMBEDDED_VIEW/, "状态接口要暴露内嵌画面开关");
});

test("采集启动链路的超时与进度契约（防挂死/防空白画面）", async () => {
  // 真实事故：容器内 Chrome 冷启动卡住 → launchPersistentContext 无 timeout 无限等，
  // 预检进不去、画面一帧没有、job_collect 永不返回，最后反代断成 network error。
  const jobBrowser = await readFile(new URL("../../src/server/job-browser.ts", import.meta.url), "utf8");
  assert.match(jobBrowser, /BROWSER_LAUNCH_TIMEOUT_MS = 45_000/);
  assert.match(jobBrowser, /timeout: BROWSER_LAUNCH_TIMEOUT_MS/, "launchPersistentContext 必须带启动超时");
  assert.match(jobBrowser, /登录预检：检查 \$\{JOB_PLATFORM_LABELS\[platform\]\}/, "预检必须逐平台推进状态文字");
  assert.match(jobBrowser, /beginJobLive\("collecting", "预检", "启动采集浏览器中"\)/, "初始文案要说明是在启动浏览器");
  const job = await readFile(new URL("../../src/server/job.ts", import.meta.url), "utf8");
  assert.match(job, /JOB_BROWSER_START_TIMEOUT/);
  assert.match(job, /采集浏览器启动超时（45 秒内没起来）/, "启动超时要翻译成可行动的中文说明");
});
