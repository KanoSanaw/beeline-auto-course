(() => {
  "use strict";

  if (window.__beelineAutoCourseLoaded) return;
  window.__beelineAutoCourseLoaded = true;

  const LEARNING = "/api/learning-service";
  const AUTH = "/api/xinwei-auth";
  const RESUME_KEY = "beelineAutoResumeState";
  const REFRESH_AT_KEY = "beelineAutoLastRefreshAt";
  const STALL_MS = 45000;
  const BUFFER_STALL_MS = 120000;
  const STARTUP_STALL_MS = 90000;
  const COMPLETION_WAIT_MS = 60000;
  const REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
  const RESUME_GUARD_SECONDS = 5;
  const STALE_ELEMENT_HITS = 10;
  const REPORT_RETRY_MS = 5000;
  const REPORT_MAX_ATTEMPTS = 6;
  const RESUME_GUARD_MIN_RATIO = 0.25;
  const RESUME_GUARD_MIN_CURRENT = 3;
  const RESUME_GUARD_RATIO = 0.6;
  const RESUME_GUARD_WINDOW_MS = 120000;
  const RESUME_GUARD_CONFIRMATIONS = 2;
  const POSITION_LOG_THRESHOLD = 2;
  const PAUSE_BEFORE_END_SECONDS = 2;
  const END_PAUSE_HOLD_MS = 8000;
  const KEEP_VIDEO_AUDIBLE = true;
  const PROGRESS_SAMPLE_MS = 30000;
  const ALIVE_LOG_MS = 60000;

  const state = {
    running: false,
    user: null,
    courses: [],
    documentStaySeconds: Number(localStorage.getItem("beelineAutoDocStay") || 5),
    currentCourse: null,
    currentLeafId: null,
    refreshTimer: null,
    messageMonitor: null,
    lastPlatformError: "",
    pendingRestartCourse: null,
    tabKey: null,
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function saveResumeState(course, leafId, autoNotify) {
    try {
      localStorage.setItem(
        RESUME_KEY,
        JSON.stringify({
          courseId: course.courseId,
          classId: course.classId,
          leafId,
          autoNotify: !!autoNotify,
          ts: Date.now(),
        })
      );
    } catch (_) {}
  }

  function loadResumeState() {
    try {
      const raw = localStorage.getItem(RESUME_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || Date.now() - Number(data.ts || 0) > 30 * 60 * 1000) {
        localStorage.removeItem(RESUME_KEY);
        return null;
      }
      return data;
    } catch (_) {
      return null;
    }
  }

  function clearResumeState() {
    try {
      localStorage.removeItem(RESUME_KEY);
    } catch (_) {}
  }

  function log(message, type = "info") {
    const panel = ensurePanel();
    const list = panel.shadow.querySelector(".log-list");
    const item = document.createElement("div");
    item.className = `log-item log-${type}`;
    const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    item.textContent = `[${time}] ${message}`;
    list.prepend(item);
    while (list.children.length > 200) list.lastChild.remove();
  }

  function setStatus(text) {
    const panel = ensurePanel();
    panel.shadow.querySelector(".status").textContent = text;
  }

  function setRunning(running) {
    state.running = running;
    const panel = ensurePanel();
    const startAll = panel.shadow.querySelector(".js-start-all");
    const stop = panel.shadow.querySelector(".js-stop");
    const current = panel.shadow.querySelector(".js-start-current");
    startAll.disabled = running;
    stop.disabled = !running;
    if (current) current.disabled = running;
  }

  async function apiFetch(url, options = {}) {
    const absoluteUrl = new URL(url, window.location.origin).href;
    const token =
      localStorage.getItem("loginToken") ||
      localStorage.getItem("Authorization") ||
      "";
    const headers = {
      Accept: "application/json",
      "Accept-Language": "zh-CN",
      ...(options.headers || {}),
    };
    if (token) headers.Authorization = token;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const response = await sendApiRequest({
      url: absoluteUrl,
      method: options.method || "GET",
      headers,
      body: options.body !== undefined ? options.body : undefined,
    });

    const parsed = response && response.data ? response.data : null;
    if (!response || !response.ok) {
      const status = response ? response.status : 0;
      const error = new Error(`接口请求失败（HTTP ${status}）`);
      error.status = status;
      throw error;
    }

    if (parsed && typeof parsed === "object") {
      if (
        Object.prototype.hasOwnProperty.call(parsed, "code") &&
        ![0, 200].includes(parsed.code)
      ) {
        const error = new Error("学习服务接口错误");
        error.code = parsed.code;
        throw error;
      }
      if (
        Object.prototype.hasOwnProperty.call(parsed, "returnCode") &&
        parsed.returnCode !== "S0000"
      ) {
        const error = new Error("教学服务接口错误");
        error.code = parsed.returnCode;
        throw error;
      }
    }

    return parsed;
  }

  function sendApiRequest(request) {
    return new Promise((resolve, reject) => {
      try {
        if (!chrome.runtime || !chrome.runtime.sendMessage) {
          reject(new Error("扩展后台不可用"));
          return;
        }
        chrome.runtime.sendMessage(
          { type: "API_FETCH", request },
          (response) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
              return;
            }
            if (!response) {
              reject(new Error("接口代理无响应"));
              return;
            }
            if (!response.ok && response.error) {
              const error = new Error(response.error);
              error.status = response.status;
              reject(error);
              return;
            }
            resolve(response);
          }
        );
      } catch (error) {
        reject(error);
      }
    });
  }

  function postJson(url, data = {}, options = {}) {
    return apiFetch(url, {
      method: "POST",
      body: JSON.stringify(data),
      ...options,
    });
  }

  function getJson(url, options = {}) {
    return apiFetch(url, { method: "GET", ...options });
  }

  async function getUserInfo() {
    if (state.user) return state.user;
    const profile = await getJson(`${AUTH}/user/profile`);
    state.user = profile && profile.data ? profile.data : null;
    if (!state.user) throw new Error("无法获取用户信息，请先登录课程平台。");
    return state.user;
  }

  async function fetchCoursePage(pageNo, pageSize) {
    const user = await getUserInfo();
    const body = {
      courseName: "",
      pageNo,
      pageSize,
      teachMode: ["3"],
      tenantId: String(user.tenantId || ""),
      userAccount: user.username || "",
      courseType: "",
      semesterId: "",
      courseStatus: "",
    };
    const response = await postJson(
      `${LEARNING}/student/course/queryLearnCoursePage`,
      body
    );
    return response && response.data
      ? response.data
      : { records: [], total: 0, pages: 1 };
  }

  async function loadAllCourses() {
    const pageSize = 50;
    const first = await fetchCoursePage(1, pageSize);
    const records = Array.isArray(first.records) ? first.records.slice() : [];
    const total = Number(first.total || records.length);
    const pages = Math.max(1, Math.ceil(total / pageSize));

    for (let page = 2; page <= pages; page += 1) {
      const next = await fetchCoursePage(page, pageSize);
      if (next.records && next.records.length) records.push(...next.records);
      else break;
      await sleep(200);
    }
    state.courses = records;
    return records;
  }

  function getLeafItems(nodes) {
    const result = [];
    const seen = new Set();
    const walk = (list) => {
      if (!Array.isArray(list)) return;
      for (const node of list) {
        if (!node) continue;
        if (Array.isArray(node.children) && node.children.length > 0) {
          walk(node.children);
          continue;
        }
        if (!node.id || seen.has(node.id)) continue;
        seen.add(node.id);
        result.push(node);
      }
    };
    walk(nodes);
    return result;
  }

  function isCompleteStatus(status) {
    return String(status) === "2" || Number(status) === 2;
  }

  function isVideoLeaf(leaf) {
    return String(leaf.textType) === "0";
  }

  function isIcourseUrl() {
    return window.location.hash.includes("/IcourseInfo/");
  }

  function parseCurrentCourse() {
    try {
      const hash = window.location.hash || "";
      if (!hash.startsWith("#/")) return null;
      const url = new URL(hash.slice(1), window.location.origin);
      const parts = url.pathname.split("/").filter(Boolean);

      const classIdQuery = url.searchParams.get("classId");
      const courseResourceId = url.searchParams.get("courseResourceId");

      if (parts.includes("IcourseInfo")) {
        const layoutIndex = parts.findIndex((part) => part === "IcourseInfo");
        const learnIndex = parts.indexOf("learn");
        return {
          courseId:
            (learnIndex >= 0 && parts[learnIndex + 1]) ||
            url.searchParams.get("courseId"),
          classId:
            (layoutIndex >= 0 && parts[layoutIndex + 1]) || classIdQuery,
          courseResourceId,
          studyMode: 0,
          versions: "v2",
          isIcourse: true,
          courseName: "当前职教课程",
        };
      }

      const courseWareIndex = parts.indexOf("courseWare");
      if (courseWareIndex >= 0 && parts.length > courseWareIndex + 1) {
        const courseType = parts[0] || "courseInfo";
        const itemKind = parts[courseWareIndex + 2];
        const itemId = parts[courseWareIndex + 3];
        return {
          courseId: parts[courseWareIndex + 1],
          classId: classIdQuery,
          courseResourceId,
          studyMode: courseType === "shortCourse" ? 1 : 0,
          versions: "v2",
          courseType,
          itemKind,
          itemId,
          courseName: "当前课程",
        };
      }

      if (parts.includes("shortCourse") && parts.includes("learn")) {
        return {
          courseId: url.searchParams.get("courseId"),
          classId: classIdQuery,
          courseResourceId,
          studyMode: 1,
          versions: "v2",
          courseType: "shortCourse",
          courseName: "当前短课时课程",
        };
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  async function getClassInfo(teachingClassId) {
    const response = await postJson(
      `${LEARNING}/admin/studentLearning/getExamineData`,
      { teachingClassId }
    );
    return response && response.data ? response.data : null;
  }

  async function getChapterTree(course, teachingClassId) {
    const primary =
      String(course.studyMode) === "1"
        ? `${LEARNING}/admin/studentLearning/v1/pc/getShortStudyChapterData`
        : `${LEARNING}/admin/studentLearning/getChapterData`;
    const fallback =
      String(course.studyMode) === "1"
        ? `${LEARNING}/admin/studentLearning/getChapterData`
        : `${LEARNING}/admin/studentLearning/v1/pc/getShortStudyChapterData`;

    const attempts = [primary, fallback];
    let lastShape = "";
    for (let i = 0; i < attempts.length; i += 1) {
      const url = attempts[i];
      const shortName = url.split("/").slice(-1)[0];
      try {
        const response = await postJson(url, { teachingClassId });
        const data = response && response.data ? response.data : null;
        const leaves = getLeafItems(data);
        if (leaves.length) {
          if (i > 0) {
            log(`主章节接口无数据，已改用备用接口 ${shortName}。`, "warn");
          }
          return { tree: data, leaves, endpoint: shortName };
        }
        lastShape = "未找到可处理的章节";
        log(`章节接口 ${shortName} 未解析出章节：${lastShape}`, "warn");
      } catch (error) {
        lastShape = `接口 ${shortName} 调用失败：${error.message}`;
        log(lastShape, "warn");
      }
    }
    return { tree: null, leaves: [], endpoint: null, shape: lastShape };
  }

  async function getSingleChapter(course, itemId) {
    const url =
      String(course.studyMode) === "1"
        ? `${LEARNING}/admin/studentLearning/v1/pc/getShortStudySingleChapterData/${encodeURIComponent(itemId)}`
        : `${LEARNING}/admin/studentLearning/getSingleChapterData/${encodeURIComponent(itemId)}`;
    const response = await postJson(url, {});
    return response && response.data ? response.data : null;
  }

  function buildLearningUrl(course) {
    const origin = window.location.origin;
    const classId = encodeURIComponent(course.classId || "");
    const courseId = encodeURIComponent(course.courseId || "");
    const resource = encodeURIComponent(course.courseResourceId || "");

    if (String(course.studyMode) === "1") {
      return `${origin}/student/#/shortCourse/learn?courseId=${courseId}&classId=${classId}&courseResourceId=${resource}`;
    }
    if (course.courseOrigin === "1" || course.courseOrigin === "2") {
      return `${origin}/student/#/IcourseInfo/${classId}/learn/${courseId}/zhijiao?moocCourseId=${encodeURIComponent(
        course.moocCourseId || ""
      )}&courseOrigin=${encodeURIComponent(course.courseOrigin)}`;
    }
    return `${origin}/student/#/courseInfo/learn/courseWare/${courseId}?classId=${classId}&courseResourceId=${resource}`;
  }

  async function navigateToLeaf(course, leaf) {
    if (isIcourseUrl()) {
      for (let i = 0; i < 30; i += 1) {
        if (!state.running) return;
        const activeId = getActiveSidebarLeafId();
        if (activeId && activeId === leaf.id) return;
        clickSidebarLeaf(leaf.id);
        await sleep(400);
      }
      return;
    }

    const current = parseCurrentCourse();
    if (current && current.itemId === leaf.id) return;

    const courseType = current && current.courseType
      ? current.courseType
      : String(course.studyMode) === "1"
        ? "shortCourse"
        : "courseInfo";
    const kind = isVideoLeaf(leaf) ? "video" : "doc";
    const params = new URLSearchParams({
      classId: course.classId || "",
      courseResourceId: course.courseResourceId || "",
    });
    const path = `${courseType}/learn/courseWare/${course.courseId}/${kind}/${leaf.id}`;
    window.location.hash = `#/${path}?${params.toString()}`;
  }

  function getActiveSidebarLeafId() {
    const active =
      document.querySelector(".el-menu-item.is-active .lecture-content") ||
      document.querySelector(".el-menu-item.is-active");
    return active ? active.id || active.getAttribute("data-index") : null;
  }

  function clickSidebarLeaf(itemId) {
    if (!itemId) return false;
    const inner = document.getElementById(itemId);
    if (inner) {
      const menuItem = inner.closest("li");
      if (menuItem) {
        menuItem.click();
        return true;
      }
    }
    const byId = document.querySelector(`li[id="${itemId}"]`);
    if (byId) {
      byId.click();
      return true;
    }
    return false;
  }

  function waitForVideoElement(timeoutMs = 40000) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const video = getActiveVideoElement();
        if (video) {
          clearInterval(timer);
          resolve(video);
          return;
        }
        if (Date.now() - started > timeoutMs) {
          clearInterval(timer);
          reject(new Error("等待视频播放器超时"));
        }
      }, 500);
    });
  }

  function isUsableVideoElement(video) {
    if (!video || !video.isConnected) return false;
    const style = window.getComputedStyle(video);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = video.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    return Number.isFinite(Number(video.duration)) && Number(video.duration) > 0;
  }

  function pickBestVideoElement() {
    const candidates = Array.from(document.querySelectorAll("video")).filter(
      isUsableVideoElement
    );
    if (!candidates.length) return null;

    const playing = candidates.find(
      (video) =>
        !video.paused &&
        !video.ended &&
        Number(video.readyState) >= 2 &&
        Number(video.duration) > 0
    );
    if (playing) return playing;

    const unfinished = candidates.filter((video) => !isVideoFinished(video));
    const pool = unfinished.length ? unfinished : candidates;
    return pool.sort((a, b) => Number(b.duration) - Number(a.duration))[0];
  }

  function getActiveVideoElement() {
    return pickBestVideoElement();
  }

  async function getPlayableVideoElement(timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const element = pickBestVideoElement();
      if (element) return element;
      await sleep(250);
    }
    return null;
  }

  function isVideoFinished(video) {
    if (!video) return true;
    if (video.ended) return true;
    const duration = Number(video.duration);
    if (!Number.isFinite(duration) || duration <= 0) return false;
    const current = Number(video.currentTime);
    if (!Number.isFinite(current)) return false;
    return duration - current <= 0.5;
  }

  function resumeGuardSeconds(duration) {
    const dynamic = Number.isFinite(duration) && duration > 0 ? duration * 0.02 : 0;
    return Math.max(1, Math.min(RESUME_GUARD_SECONDS, dynamic));
  }

  function isNearVideoEnd(video, toleranceSeconds) {
    if (!video) return true;
    if (video.ended) return true;
    const duration = Number(video.duration);
    if (!Number.isFinite(duration) || duration <= 0) return false;
    const current = Number(video.currentTime);
    if (!Number.isFinite(current)) return false;
    const tolerance =
      toleranceSeconds === undefined ? resumeGuardSeconds(duration) : toleranceSeconds;
    return current > 0 && duration - current <= tolerance;
  }

  function muteAndPlay(video) {
    try {
      if (!video || !video.isConnected) return;
      if (isNearVideoEnd(video)) return;
      if (!KEEP_VIDEO_AUDIBLE) {
        video.muted = true;
        video.volume = 0;
      } else if (video.muted) {
        video.muted = false;
      }
      video.playbackRate = 1;
      if (video.paused) {
        const playButton = document.querySelector(".vjs-big-play-button");
        if (playButton) {
          try {
            playButton.click();
          } catch (_) {}
        }
      }
      const result = video.play();
      if (result && typeof result.catch === "function") {
        result.catch(() => {});
      }
    } catch (_) {}
  }

  function findNextChapterButton() {
    const direct = document.querySelector(
      ".watch-next-chapter .button-box .right, .watch-next-chapter .button-box > div:last-child"
    );
    if (direct) return direct;

    const nodes = document.querySelectorAll("button, div, span");
    for (const node of nodes) {
      if (node.childElementCount > 0) continue;
      const text = (node.textContent || "").replace(/\s+/g, "");
      if (
        text === "观看下一章节" ||
        text === "观看下一节" ||
        text === "下一章节" ||
        /^Watchnext(chapter)?$/i.test(text)
      ) {
        return node.closest("button") || node.closest(".right") || node;
      }
    }
    return null;
  }

  function waitForNextChapterButton(timeoutMs = 5000) {
    return new Promise((resolve) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const button = findNextChapterButton();
        if (button) {
          clearInterval(timer);
          resolve(button);
          return;
        }
        if (timeoutMs > 0 && Date.now() - started > timeoutMs) {
          clearInterval(timer);
          resolve(null);
        }
      }, 500);
    });
  }

  function waitForVideoOrNextButton(video) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer) clearInterval(timer);
        video.removeEventListener("ended", onEnded);
        video.removeEventListener("error", onError);
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const onEnded = () => finish({ reason: "ended", button: null });
      const onError = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("视频播放出错"));
      };
      const isNearEnd = () => {
        if (video.ended) return true;
        const duration = Number(video.duration);
        const current = Number(video.currentTime);
        if (!Number.isFinite(duration) || duration <= 0) return false;
        return current > 1 && current >= duration - 2;
      };

      if (video.ended) {
        finish({ reason: "ended", button: null });
        return;
      }

      video.addEventListener("ended", onEnded, { once: true });
      video.addEventListener("error", onError, { once: true });
      timer = setInterval(() => {
        const button = findNextChapterButton();
        if (button && isNearEnd()) finish({ reason: "next", button });
      }, 500);
    });
  }

  async function confirmCompletion(course, leaf, timeoutMs = COMPLETION_WAIT_MS) {
    const deadline = Date.now() + timeoutMs;
    let attempts = 0;
    let lastError = null;

    while (state.running && Date.now() < deadline) {
      attempts += 1;
      try {
        const detail = await getSingleChapter(course, leaf.id);
        if (
          detail &&
          detail.learnProcessInfo &&
          String(detail.learnProcessInfo.completeStatus) === "1"
        ) {
          return { completed: true, attempts, error: null };
        }
        lastError = null;
      } catch (error) {
        lastError = error;
        if (attempts >= REPORT_MAX_ATTEMPTS) break;
        await sleep(REPORT_RETRY_MS);
      }
    }

    return { completed: false, attempts, error: lastError };
  }

  function isCurrentLeafActive(leaf) {
    const current = parseCurrentCourse();
    if (current && current.itemId) return current.itemId === leaf.id;
    if (isIcourseUrl()) return getActiveSidebarLeafId() === leaf.id;
    return true;
  }

  async function playVideoOnce(video, course, leaf) {
    muteAndPlay(video);
    log(`开始播放：${leaf.title || leaf.id}`, "info");

    const platformBaselineRatio = readPlatformWatchedRatio();

    let lastTime = Number(video.currentTime) || 0;
    let lastProgressAt = Date.now();
    let playbackStarted = false;
    let startupAt = Date.now();
    let waitingSince = 0;
    let stallTriggered = false;
    let lastWaitingLogAt = 0;
    let lastObservedTime = Number(video.currentTime) || 0;
    let previousObservedTime = lastObservedTime;
    let guardViolations = 0;
    let playbackStartedAt = Date.now();
    let endPaused = false;
    let endPausedAt = 0;
    let endResumed = false;
    let nextLeaseRenewAt = 0;
    const LEASE_RENEW_INTERVAL_MS = 30000;
    let nextSampleAt = Date.now() + PROGRESS_SAMPLE_MS;
    let sampleBaseTime = Date.now();
    let sampleBasePosition = Number(video.currentTime) || 0;
    let nextAliveAt = Date.now() + ALIVE_LOG_MS;
    let aliveTicks = 0;

    const sampleProgress = (element) => {
      const now = Date.now();
      const position = Number(element.currentTime) || 0;
      const elapsed = (now - sampleBaseTime) / 1000;
      const advanced = position - sampleBasePosition;
      const ratio = elapsed > 0 ? advanced / elapsed : 0;
      const platformPercent = readPlatformWatchedRatio();
      const line =
        `进度采样：位置 ${position.toFixed(1)}s（+${advanced.toFixed(1)}s / 实际 ${elapsed.toFixed(
          0
        )}s，速率 ${ratio.toFixed(2)}x）` +
        `，网页显示已观看 ${platformPercent === null ? "?" : Math.round(platformPercent * 100)}%` +
        `，静音=${element.muted} 音量=${Number(element.volume).toFixed(2)}`;
      log(line, ratio > 1.5 || ratio < 0.2 ? "warn" : "info");
      sampleBaseTime = now;
      sampleBasePosition = position;
    };
    let resolveStall;
    const stallPromise = new Promise((resolve) => {
      resolveStall = resolve;
    });

    const watchdog = setInterval(() => {
      if (!state.running) {
        if (!stallTriggered) {
          stallTriggered = true;
          resolveStall({ reason: "stopped", button: null });
        }
        return;
      }
      if (!video.isConnected) {
        if (!stallTriggered) {
          stallTriggered = true;
          resolveStall({ reason: "element-replaced", button: null });
        }
        return;
      }
      if (!video.ended && video.paused) {
        muteAndPlay(video);
      }

      const nowTick = Date.now();
      if (nowTick >= nextLeaseRenewAt) {
        nextLeaseRenewAt = nowTick + LEASE_RENEW_INTERVAL_MS;
        renewLearningLease();
      }

      if (nowTick >= nextSampleAt) {
        nextSampleAt = nowTick + PROGRESS_SAMPLE_MS;
        sampleProgress(video);
      }

      aliveTicks += 1;
      if (nowTick >= nextAliveAt) {
        const seconds = Math.round(ALIVE_LOG_MS / 1000);
        const expected = seconds;
        const note = aliveTicks < expected * 0.8 ? "（低于预期，定时器可能被节流）" : "";
        log(
          `运行心跳：近 ${seconds} 秒内 watchdog 触发 ${aliveTicks} 次${note}；页面可见性=${
            document.visibilityState
          }`,
          aliveTicks < expected * 0.8 ? "warn" : "info"
        );
        aliveTicks = 0;
        nextAliveAt = nowTick + ALIVE_LOG_MS;
      }

      const duration = Number(video.duration);
      const position = Number(video.currentTime);
      const remaining = duration - position;
      if (
        PAUSE_BEFORE_END_SECONDS > 0 &&
        !endPaused &&
        !video.ended &&
        !video.paused &&
        Number.isFinite(duration) &&
        duration > 0 &&
        Number.isFinite(position) &&
        remaining <= PAUSE_BEFORE_END_SECONDS
      ) {
        endPaused = true;
        endPausedAt = Date.now();
        try {
          video.pause();
        } catch (_) {}
        const played = duration > 0 ? (position / duration) * 100 : 0;
        log(
          `已播放到 ${played.toFixed(1)}%，在距结尾 ${remaining.toFixed(
            1
          )} 秒处主动暂停，避免上报"位置等于总长"触发平台校验。`,
          "info"
        );
      }

      if (
        endPaused &&
        !endResumed &&
        !video.ended &&
        END_PAUSE_HOLD_MS > 0 &&
        Date.now() - endPausedAt >= END_PAUSE_HOLD_MS
      ) {
        endResumed = true;
        log("结尾暂停保持结束，恢复播放以正常结束本节。", "info");
        try {
          if (!KEEP_VIDEO_AUDIBLE) {
            video.muted = true;
            video.volume = 0;
          } else if (video.muted) {
            video.muted = false;
          }
          const result = video.play();
          if (result && typeof result.catch === "function") {
            result.catch(() => {
              log("恢复播放被浏览器拦截，本节可能无法结束。", "warn");
            });
          }
        } catch (error) {
          log(`恢复播放失败：${error.message}`, "warn");
        }
      }

      const current = Number(video.currentTime) || 0;
      if (!video.paused && !video.ended && current > lastTime + 0.2) {
        lastTime = current;
        lastProgressAt = Date.now();
        playbackStarted = true;
        waitingSince = 0;
        return;
      }

      const now = Date.now();
      const stalledFor = now - lastProgressAt;
      const threshold =
        waitingSince > 0 && playbackStarted ? BUFFER_STALL_MS : STALL_MS;

      if (
        state.running &&
        !video.ended &&
        !stallTriggered &&
        ((playbackStarted && stalledFor > threshold) ||
          (!playbackStarted && now - startupAt > STARTUP_STALL_MS))
      ) {
        stallTriggered = true;
        resolveStall({
          reason: playbackStarted ? "stall" : "startup-stall",
          button: null,
        });
      }
    }, 1000);

    let staleGuardHits = 0;
    const tryResume = () => {
      if (!state.running || video.ended || isNearVideoEnd(video)) return;
      if (getActiveVideoElement() !== video) {
        staleGuardHits += 1;
        if (staleGuardHits <= STALE_ELEMENT_HITS) return;
        staleGuardHits = 0;
      }
      muteAndPlay(video);
    };
    const onWaiting = () => {
      if (!state.running) return;
      waitingSince = Date.now();
      const now = Date.now();
      if (now - lastWaitingLogAt > 30000) {
        lastWaitingLogAt = now;
        log("视频缓冲中，等待网络恢复...", "warn");
      }
    };
    const onPlaying = () => {
      if (!state.running) return;
      staleGuardHits = 0;
      waitingSince = 0;
      lastProgressAt = Date.now();
      setStatus(`正在播放：${leaf.title || leaf.id}`);
    };
    const onPause = () => {
      if (!state.running || video.ended) return;
      lastProgressAt = Date.now();
      waitingSince = 0;
      tryResume();
    };
    const onPositionJump = (eventName) => {
      if (!state.running) return;
      const now = Number(video.currentTime) || 0;
      const from = previousObservedTime;
      const jump = now - from;
      if (Math.abs(jump) <= POSITION_LOG_THRESHOLD) {
        previousObservedTime = now;
        lastObservedTime = now;
        return;
      }
      previousObservedTime = now;
      lastObservedTime = now;
      log(
        `播放位置${jump < 0 ? "回退" : "跳变"}：${from.toFixed(1)}s → ${now.toFixed(
          1
        )}s（${eventName}）`,
        jump < 0 ? "warn" : "info"
      );
    };
    const onTimeUpdate = () => {
      if (!state.running) return;
      const now = Number(video.currentTime) || 0;
      if (Math.abs(now - previousObservedTime) > POSITION_LOG_THRESHOLD) {
        onPositionJump("timeupdate");
      } else {
        previousObservedTime = now;
        lastObservedTime = now;
      }
      if (Date.now() - playbackStartedAt < RESUME_GUARD_WINDOW_MS) {
        const mismatch = checkResumePositionGuard(video, platformBaselineRatio);
        if (mismatch) {
          guardViolations += 1;
          if (guardViolations >= RESUME_GUARD_CONFIRMATIONS) stopForResumeMismatch(mismatch);
        } else {
          guardViolations = 0;
        }
      }
    };
    const onSeeking = () => onPositionJump("seeking");
    const onSeeked = () => onPositionJump("seeked");
    const onRateChange = () => {
      if (!state.running) return;
      log(`播放速度变为 ${video.playbackRate}x（平台或用户修改）`, "info");
    };
    const onResetLike = (eventName) => {
      if (!state.running) return;
      lastObservedTime = Number(video.currentTime) || 0;
      previousObservedTime = lastObservedTime;
      log(
        `播放器事件 ${eventName}：current=${lastObservedTime.toFixed(1)}s duration=${
          Number.isFinite(Number(video.duration)) ? Number(video.duration).toFixed(1) : "?"
        }s`,
        "info"
      );
    };
    const onEmptied = () => onResetLike("emptied");
    const onLoadStart = () => onResetLike("loadstart");
    const onDurationChange = () => onResetLike("durationchange");
    video.addEventListener("pause", onPause);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("ratechange", onRateChange);
    video.addEventListener("emptied", onEmptied);
    video.addEventListener("loadstart", onLoadStart);
    video.addEventListener("durationchange", onDurationChange);
    document.addEventListener("visibilitychange", tryResume);

    let outcome = null;
    try {
      outcome = await Promise.race([
        waitForVideoOrNextButton(video),
        stallPromise,
      ]);
      if (outcome && outcome.button) {
        log("检测到「观看下一章节」按钮。", "info");
      }
    } finally {
      clearInterval(watchdog);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("seeking", onSeeking);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("ratechange", onRateChange);
      video.removeEventListener("emptied", onEmptied);
      video.removeEventListener("loadstart", onLoadStart);
      video.removeEventListener("durationchange", onDurationChange);
      document.removeEventListener("visibilitychange", tryResume);
    }

    if (outcome && outcome.reason === "element-replaced") {
      log("播放器元素已被替换，改为重新定位当前视频。", "warn");
      return { completed: false, elementReplaced: true };
    }
    if (outcome && outcome.reason === "stall") {
      log(
        `视频长时间没有播放进度（当前 ${getVideoDiagnostics()}），已停止在本节，未刷新页面。`,
        "error"
      );
      return { completed: false, incomplete: true };
    }
    if (outcome && outcome.reason === "startup-stall") {
      log("视频始终无法起播，准备刷新页面后重试本节。", "warn");
      return { completed: false, stalled: true };
    }
    if (outcome && outcome.reason === "stopped") {
      return { completed: false, stopped: true };
    }

    if (!isCurrentLeafActive(leaf)) {
      log("检测到视频已切换到其他章节，忽略本次结束事件。", "warn");
      return { completed: false, stale: true };
    }

    log(
      `播放结束：${leaf.title || leaf.id}，正在确认完成状态...`,
      "info"
    );
    const report = await confirmCompletion(course, leaf, COMPLETION_WAIT_MS);
    if (!report.completed && report.error) {
      log(
        `完成状态确认期间接口连续失败（已尝试 ${report.attempts} 次）：${report.error.message}`,
        "warn"
      );
    }
    return { completed: report.completed, stalled: false };
  }

  async function handleVideoLeaf(course, leaf) {
    if (!state.running) return { completed: false, stopped: true };

    await navigateToLeaf(course, leaf);
    state.currentLeafId = leaf.id;
    await sleep(1500);

    const video = await waitForVideoElement();
    let element = video;
    let result = await playVideoOnce(element, course, leaf);

    if (result && result.elementReplaced) {
      for (let i = 0; i < 3; i += 1) {
        if (!state.running) break;
        await sleep(1500);
        const again = await getPlayableVideoElement(12000);
        if (!again) break;
        element = again;
        result = await playVideoOnce(element, course, leaf);
        if (!result || !result.elementReplaced) break;
      }
      if (result && result.elementReplaced) {
        log(
          `播放器元素反复被替换，跳过本节以免整门课程中断：${leaf.title || leaf.id}`,
          "warn"
        );
        return { completed: false, stopped: true };
      }
    }

    if (result && result.stalled) {
      return { completed: false, stalled: true };
    }
    if (result && (result.stopped || !state.running)) {
      return { completed: false, stopped: true };
    }
    if (result && result.stale) {
      return { completed: false, stopped: true };
    }

    if (result && result.completed) {
      const nextButton =
        findNextChapterButton() || (await waitForNextChapterButton(4000));
      if (nextButton && isCurrentLeafActive(leaf)) {
        log("点击「观看下一章节」。", "info");
        nextButton.click();
      }
      log(`已完成：${leaf.title || leaf.id}`, "success");
      releaseLearningTab();
      return { completed: true };
    }

    log(
      `视频已播放结束，但平台未返回完成状态：${leaf.title || leaf.id}。为避免"播放位置不合法"，本次不会重播或跳转。`,
      "error"
    );
    return { completed: false, incomplete: true };
  }

  async function handleDocumentLeaf(course, leaf) {
    const seconds = Math.max(1, Number(state.documentStaySeconds) || 5);
    log(`文档停留 ${seconds} 秒：${leaf.title || leaf.id}`, "info");
    await sleep(seconds * 1000);
    log(`文档停留结束：${leaf.title || leaf.id}`, "success");
    return { completed: true };
  }

  async function handleLeaf(course, leaf) {
    if (isVideoLeaf(leaf)) {
      return handleVideoLeaf(course, leaf);
    }
    return handleDocumentLeaf(course, leaf);
  }

  async function findFirstIncompleteIndex(course, leaves) {
    for (let i = 0; i < leaves.length; i += 1) {
      const leaf = leaves[i];
      if (isCompleteStatus(leaf.status)) {
        leaf.status = 2;
        continue;
      }
      try {
        const detail = await getSingleChapter(course, leaf.id);
        if (
          detail &&
          detail.learnProcessInfo &&
          String(detail.learnProcessInfo.completeStatus) === "1"
        ) {
          leaf.status = 2;
          log(`检查已完成：${leaf.title || leaf.id}`, "skip");
          continue;
        }
      } catch (error) {
        log(
          `检查完成状态失败，按未完成处理：${leaf.title || leaf.id}（${error.message}）`,
          "warn"
        );
      }
      return i;
    }
    return leaves.length;
  }

  function sendRuntimeMessage(message) {
    try {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage(message, () => {});
      }
    } catch (_) {}
  }

  function refreshKey(course) {
    return `${REFRESH_AT_KEY}:${course.classId || course.courseId || "unknown"}`;
  }

  function canRefreshNow(course) {
    const last = Number(localStorage.getItem(refreshKey(course)) || 0);
    return Date.now() - last > REFRESH_COOLDOWN_MS;
  }

  function refreshAndResume(course, leafId, autoNotify, reason) {
    if (!canRefreshNow(course)) {
      log("短时间内已经刷新过一次，本次不再重复刷新，已停止自动化。", "warn");
      setStatus("检测到异常，但刷新过于频繁，已停止。");
      state.running = false;
      setRunning(false);
      return false;
    }
    saveResumeState(course, leafId, autoNotify);
    localStorage.setItem(refreshKey(course), String(Date.now()));
    setStatus("播放异常，页面即将刷新...");
    log(`${reason}，3 秒后刷新页面并继续本节。`, "warn");
    if (state.refreshTimer) clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = null;
      if (!state.running) {
        log("已停止，取消本次页面刷新。", "info");
        return;
      }
      try {
        window.location.reload();
      } catch (error) {
        log(`刷新页面失败，请手动刷新：${error.message}`, "error");
      }
    }, 3000);
    return true;
  }

  function getVideoDiagnostics() {
    const video = getActiveVideoElement();
    if (!video) return "未找到视频元素";
    const duration = Number(video.duration);
    const current = Number(video.currentTime);
    return [
      `current=${Number.isFinite(current) ? current.toFixed(1) : "?"}`,
      `duration=${Number.isFinite(duration) ? duration.toFixed(1) : "?"}`,
      `readyState=${video.readyState}`,
      `paused=${video.paused}`,
      `ended=${video.ended}`,
      `networkState=${video.networkState}`,
    ].join(" ");
  }

  function readPlatformWatchedRatio() {
    let best = -1;
    const nodes = document.querySelectorAll("p, span, div");
    for (const node of nodes) {
      if (node.childElementCount > 0) continue;
      const text = (node.textContent || "").replace(/\s+/g, "");
      const match = text.match(/已观看(\d+(?:\.\d+)?)%/);
      if (match) {
        const value = Number(match[1]);
        if (Number.isFinite(value) && value > best) best = value;
      }
    }
    return best >= 0 ? best / 100 : null;
  }

  function checkResumePositionGuard(video, baselineRatio) {
    if (baselineRatio === null || baselineRatio < RESUME_GUARD_MIN_RATIO) return null;

    const duration = Number(video.duration);
    const current = Number(video.currentTime);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    if (!Number.isFinite(current) || current >= RESUME_GUARD_MIN_CURRENT) return null;

    const expected = baselineRatio * duration;
    if (current >= RESUME_GUARD_RATIO * expected) return null;

    return {
      current: current.toFixed(1),
      expected: expected.toFixed(0),
      duration: duration.toFixed(0),
      percent: Math.round(baselineRatio * 100),
    };
  }

  function stopForResumeMismatch(info) {
    const message =
      `检测到播放器从开头重新开始（current=${info.current}s），` +
      `但平台已记录约 ${info.percent}% 进度（约 ${info.expected}s / 共 ${info.duration}s）。` +
      `继续播放会上报回退的播放位置并触发"播放位置不合法"，已立即停止。`;
    log(message, "error");
    state.lastPlatformError = message;
    setStatus("播放位置可能回退，已停止以避免平台报错。");
    stopPlatformMessageMonitor();
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
    state.running = false;
    setRunning(false);
  }

  function startPlatformMessageMonitor() {
    if (state.messageMonitor) return;
    state.messageMonitor = setInterval(() => {
      const nodes = document.querySelectorAll(
        ".el-message, .el-notification, .el-message-box, .vjs-error-display"
      );
      for (const node of nodes) {
        const text = (node.textContent || "").replace(/\s+/g, "");
        if (
          !text ||
          !/播放位置不合法|学习状态异常|请刷新网页重试/.test(text)
        ) {
          continue;
        }
        if (text === state.lastPlatformError) continue;
        state.lastPlatformError = text;
        log("平台提示学习状态异常。", "error");
        setStatus("平台提示学习状态异常，已停止自动化。");
        state.running = false;
        if (state.refreshTimer) {
          clearTimeout(state.refreshTimer);
          state.refreshTimer = null;
        }
        setRunning(false);
        break;
      }
    }, 2000);
  }

  function stopPlatformMessageMonitor() {
    if (state.messageMonitor) {
      clearInterval(state.messageMonitor);
      state.messageMonitor = null;
    }
  }

  async function startCurrentCourse({ autoNotify = false, resumeLeafId = null } = {}) {
    if (state.running) return;
    const course = parseCurrentCourse();
    if (!course || !course.classId || !course.courseId) {
      log("当前页面不是受支持的学习页，或缺少课程/班级 ID。", "error");
      setStatus("无法开始当前课程。");
      return;
    }

    const resumeState = loadResumeState();
    const sameCourse =
      resumeState &&
      resumeState.courseId === course.courseId &&
      resumeState.classId === course.classId;
    if (resumeState && !sameCourse) clearResumeState();
    const resumeFrom = resumeLeafId || (sameCourse ? resumeState.leafId : null);

    state.currentCourse = course;
    setRunning(true);
    startPlatformMessageMonitor();
    setStatus(`正在学习：${course.courseName || course.courseId}`);
    log("开始当前课程。", "info");
    if (resumeFrom) {
      log(
        `检测到上次未完成任务记录，本次仍会从最早的未完成章节开始。`,
        "info"
      );
    }

    try {
      let classInfo = null;
      try {
        classInfo = await getClassInfo(course.classId);
      } catch (error) {
        log(`班级信息获取失败，继续执行：${error.message}`, "warn");
      }
      const treeResult = await getChapterTree(course, course.classId);
      const leaves = treeResult.leaves;
      if (!leaves.length) {
        log(
          `课程没有可处理的章节（班级信息：${classInfo ? "已获取" : "为空"}；${
            treeResult.shape || "接口未返回可解析的章节"
          }）。`,
          "warn"
        );
        setStatus("该课程没有可处理的章节，详见运行日志。");
        if (autoNotify) {
          sendRuntimeMessage({
            type: "COURSE_DONE",
            course,
            status: "empty",
          });
        }
        return;
      }
      if (treeResult.endpoint) {
        log(`章节树来源接口：${treeResult.endpoint}，共 ${leaves.length} 个章节。`, "info");
      }

      log("正在逐节检查完成状态...", "info");
      const startIndex = await findFirstIncompleteIndex(course, leaves);
      if (startIndex >= leaves.length) {
        clearResumeState();
        log("所有章节均已完成。", "success");
        setStatus("所有章节均已完成。");
        if (autoNotify) {
          sendRuntimeMessage({ type: "COURSE_DONE", course, status: "done" });
        }
        return;
      }

      log(
        `共 ${leaves.length} 个章节，最早的未完成章节是第 ${startIndex + 1} 个：${
          leaves[startIndex].title || leaves[startIndex].id
        }`,
        "info"
      );

      for (let i = startIndex; i < leaves.length; i += 1) {
        if (!state.running) break;
        const leaf = leaves[i];
        if (isCompleteStatus(leaf.status)) {
          log(`已跳过：${leaf.title || leaf.id}`, "skip");
          continue;
        }

        try {
          const detail = await getSingleChapter(course, leaf.id);
          if (
            detail &&
            detail.learnProcessInfo &&
            String(detail.learnProcessInfo.completeStatus) === "1"
          ) {
            log(`已完成：${leaf.title || leaf.id}`, "skip");
            continue;
          }
        } catch (_) {}

        if (!state.running) break;
        saveResumeState(course, leaf.id, autoNotify);

        state.currentLeafId = leaf.id;
        const claim = await claimLearningTab(course);
        if (!claim || claim.allowed === false) {
          stopForConcurrentLearning(claim || {});
          return;
        }

        let result;
        try {
          result = await handleLeaf(course, leaf);
        } catch (error) {
          log(`${leaf.title || leaf.id} 处理失败：${error.message}`, "error");
          result = { completed: false };
        }

        if (result && result.stopped) break;

        if (!result || !result.completed) {
          if (result && result.stalled) {
            if (!refreshAndResume(course, leaf.id, autoNotify, "视频播放卡顿")) {
              return;
            }
          } else {
            log(
              `本节未确认完成，已停止并停留在本节，不会跳到下一节：${leaf.title || leaf.id}`,
              "error"
            );
            setStatus("本节未完成，已停止在当前节。");
            state.running = false;
            setRunning(false);
          }
          return;
        }
      }

      clearResumeState();
      setStatus("当前课程处理完成。");
      log("当前课程处理完成。", "success");
      if (autoNotify) {
        sendRuntimeMessage({
          type: "COURSE_DONE",
          course,
          status: "done",
        });
      }
    } catch (error) {
      setStatus("当前课程处理失败。");
      log(`当前课程处理失败：${error.message}`, "error");
      if (autoNotify) {
        sendRuntimeMessage({
          type: "COURSE_ERROR",
          course,
          error: error.message,
        });
      }
    } finally {
      stopPlatformMessageMonitor();
      setRunning(false);
      const pending = state.pendingRestartCourse;
      state.pendingRestartCourse = null;
      if (pending) {
        log("正在新课程上重新开始自动刷课...", "info");
        setTimeout(() => {
          startCurrentCourse({ autoNotify: false }).catch((error) => {
            log(`新课程启动失败：${error.message}`, "error");
          });
        }, 1200);
      }
    }
  }

  function isCourseResearchPage() {
    return window.location.pathname === "/myBank/courseResearch";
  }

  function renderCourseList(courses) {
    const panel = ensurePanel();
    const list = panel.shadow.querySelector(".course-list");
    list.textContent = "";

    if (!courses.length) {
      const empty = document.createElement("div");
      empty.className = "course-empty";
      empty.textContent = "暂无课程";
      list.appendChild(empty);
      return;
    }

    courses.forEach((course) => {
      const row = document.createElement("div");
      row.className = "course-row";

      const info = document.createElement("div");
      info.className = "course-info";
      const name = document.createElement("div");
      name.className = "course-name";
      name.textContent = course.courseName || course.courseId || "未命名课程";
      const progress = document.createElement("div");
      progress.className = "course-progress";
      progress.textContent = `${course.completeExamineNum || 0}/${course.examineNum || 0}`;
      info.append(name, progress);

      const button = document.createElement("button");
      button.className = "course-action";
      button.textContent = "打开学习";
      button.addEventListener("click", () => {
        log(`正在打开：${course.courseName || course.courseId}`, "info");
        sendRuntimeMessage({ type: "OPEN_SINGLE_COURSE", course });
      });

      row.append(info, button);
      list.appendChild(row);
    });
  }

  async function startAllCourses() {
    if (state.running) return;
    setRunning(true);
    setStatus("正在加载课程列表...");

    try {
      const courses = await loadAllCourses();
      renderCourseList(courses);
      const eligible = courses.filter(
        (course) => course.classId && course.courseId && course.versions === "v2"
      );
      if (!eligible.length) {
        log("没有可自动学习的 v2 课程。", "warn");
        setStatus("没有可处理的课程。");
        setRunning(false);
        return;
      }

      log(`开始自动学习，共 ${eligible.length} 门课程。`, "info");
      setStatus(`正在学习 1/${eligible.length}...`);
      sendRuntimeMessage({ type: "START_COURSE_QUEUE", courses: eligible });
    } catch (error) {
      log(`加载课程失败：${error.message}`, "error");
      setStatus("加载课程失败。");
      setRunning(false);
    }
  }

  function stopAutomation() {
    state.running = false;
    stopPlatformMessageMonitor();
    releaseLearningTab();
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
    setStatus("正在停止...");
    log("已请求停止。", "info");
    sendRuntimeMessage({ type: "STOP_QUEUE_KEEP_TAB" });
    setRunning(false);
  }

  function claimLearningTab(course, options = {}) {
    const silent = !!options.silent;
    let tabKey = "unknown";
    try {
      tabKey = sessionStorage.getItem("beelineAutoTabKey") || "";
      if (!tabKey) {
        tabKey = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        sessionStorage.setItem("beelineAutoTabKey", tabKey);
      }
    } catch (_) {}
    state.tabKey = tabKey;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const timer = setTimeout(() => {
        if (!silent) {
          log("并发学习检查超时（后台可能已休眠），按允许处理。", "warn");
        }
        finish({ allowed: true });
      }, 4000);

      try {
        if (!chrome.runtime || !chrome.runtime.sendMessage) {
          clearTimeout(timer);
          if (!silent) log("扩展后台不可用，已跳过并发学习检查。", "warn");
          finish({ allowed: true });
          return;
        }
        chrome.runtime.sendMessage(
          {
            type: "CLAIM_LEARNING_TAB",
            tabKey,
            courseId: (course && course.courseId) || "",
            itemId: state.currentLeafId || "",
          },
          (response) => {
            clearTimeout(timer);
            if (chrome.runtime.lastError || !response) {
              if (!silent) {
                log("并发学习检查无响应（可能后台刚重启），按允许处理。", "warn");
              }
              finish({ allowed: true });
              return;
            }
            finish(response);
          }
        );
      } catch (_) {
        clearTimeout(timer);
        finish({ allowed: true });
      }
    });
  }

  function releaseLearningTab() {
    if (!state.tabKey) return;
    try {
      if (chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage(
          { type: "RELEASE_LEARNING_TAB", tabKey: state.tabKey },
          () => {}
        );
      }
    } catch (_) {}
  }

  async function renewLearningLease() {
    if (!state.running || !state.currentCourse) return;
    const claim = await claimLearningTab(state.currentCourse, { silent: true });
    if (!claim || claim.allowed === false) {
      stopForConcurrentLearning(claim || {});
    }
  }

  function stopForConcurrentLearning(info) {
    const message =
      `检测到另一个标签页正在学习（标签 ${info.ownerTabKey}），` +
      `平台规定同一账号同时只能在线学习一门课程，继续播放会被服务端判定学习状态异常。` +
      `本页已停止播放并让出学习席位。`;
    log(message, "error");
    state.lastPlatformError = message;
    setStatus("另一个标签正在学习，本页已暂停。");
    stopPlatformMessageMonitor();
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
    state.running = false;
    setRunning(false);
    try {
      const video = getActiveVideoElement();
      if (video && !video.paused) video.pause();
    } catch (_) {}
  }


  function setupRuntimeListener() {
    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.onMessage) {
      return;
    }
    chrome.runtime.onMessage.addListener((message) => {
      if (!message || typeof message !== "object") return;
      if (message.type === "COURSE_STARTED") {
        setStatus(
          `正在学习 ${message.index + 1}/${message.total}：${message.courseName || ""}`
        );
        log(
          `开始课程 ${message.index + 1}/${message.total}：${message.courseName || message.courseId}`,
          "info"
        );
      } else if (message.type === "COURSE_PROGRESS") {
        setStatus(
          `课程 ${message.index + 1}/${message.total}：${message.courseName || ""}`
        );
        log(`课程处理完成：${message.courseName || message.courseId}`, "success");
      } else if (message.type === "QUEUE_DONE") {
        if (!state.running) return;
        setStatus("全部课程处理完成。");
        log("全部课程处理完成。", "success");
        setRunning(false);
      }
    });
  }

  function setupCourseSwitchGuard() {
    window.addEventListener("hashchange", () => {
      if (!state.running || !state.currentCourse) return;
      const current = parseCurrentCourse();
      if (!current || !current.courseId) return;
      const changedCourse =
        current.courseId !== state.currentCourse.courseId ||
        current.classId !== state.currentCourse.classId;
      if (!changedCourse) return;

      const previousCourse = state.currentCourse;
      clearResumeState();
      state.pendingRestartCourse = current;
      state.running = false;
      releaseLearningTab();
      log(
        `检测到切换课程：${previousCourse.courseId} → ${current.courseId}，正在切换到新课程继续。`,
        "warn"
      );
      setStatus(`已切换到新课程，正在重新开始：${current.courseName || current.courseId}`);
    });
  }

  function ensurePanel() {
    let host = document.getElementById("beeline-auto-course-host");
    if (host && host.shadow) return host;

    host = document.createElement("div");
    host.id = "beeline-auto-course-host";
    host.style.cssText =
      "position:fixed;right:18px;bottom:18px;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Microsoft YaHei',sans-serif;";
    document.documentElement.appendChild(host);

    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .panel {
          width: 350px;
          max-height: 660px;
          display: flex;
          flex-direction: column;
          background: #ffffff;
          color: #1f2329;
          border: 1px solid #d7dbe0;
          border-radius: 14px;
          box-shadow: 0 14px 38px rgba(0,0,0,.18);
          overflow: hidden;
          font-size: 13px;
          line-height: 1.5;
        }
        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 10px 12px;
          background: #0b5fff;
          color: #fff;
          cursor: pointer;
          user-select: none;
        }
        .title { font-weight: 700; font-size: 14px; }
        .collapse { font-size: 18px; line-height: 1; opacity: .9; }
        .body {
          display: flex;
          flex-direction: column;
          gap: 8px;
          padding: 10px 12px;
          overflow: hidden;
        }
        .status { min-height: 18px; color: #57606a; }
        .actions { display: flex; flex-wrap: wrap; gap: 7px; }
        button {
          border: 1px solid #d0d7de;
          background: #f6f8fa;
          color: #24292f;
          border-radius: 8px;
          padding: 7px 10px;
          cursor: pointer;
          font-size: 13px;
        }
        button:hover:not(:disabled) { background: #eef2f6; }
        button.primary { background: #0b5fff; border-color: #0b5fff; color: #fff; }
        button.danger { background: #fff; border-color: #e5484d; color: #e5484d; }
        button:disabled { opacity: .5; cursor: not-allowed; }
        .option {
          display: flex;
          align-items: center;
          gap: 8px;
          color: #57606a;
          font-size: 12px;
          user-select: none;
        }
        .option input {
          width: 60px;
          padding: 4px 6px;
          border: 1px solid #d0d7de;
          border-radius: 6px;
        }
        .section-title { font-weight: 700; color: #1f2329; margin-top: 2px; }
        .course-list {
          max-height: 220px;
          overflow-y: auto;
          border: 1px solid #e6e8eb;
          border-radius: 8px;
          display: flex;
          flex-direction: column;
        }
        .course-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 7px 8px;
          border-bottom: 1px solid #eef0f2;
        }
        .course-row:last-child { border-bottom: none; }
        .course-info { min-width: 0; }
        .course-name {
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          max-width: 210px;
        }
        .course-progress { color: #8b949e; font-size: 11px; }
        .course-action { padding: 5px 8px; font-size: 12px; flex-shrink: 0; }
        .course-empty {
          padding: 16px;
          text-align: center;
          color: #8b949e;
        }
        .log-list {
          max-height: 170px;
          overflow-y: auto;
          display: flex;
          flex-direction: column;
          gap: 4px;
          background: #fafbfc;
          border: 1px solid #e6e8eb;
          border-radius: 8px;
          padding: 6px;
        }
        .log-item {
          font-size: 11px;
          color: #57606a;
          word-break: break-all;
        }
        .log-success { color: #1a7f37; }
        .log-warn { color: #9a6700; }
        .log-error { color: #d1242f; }
        .log-skip { color: #8b949e; }
      </style>
      <div class="panel">
        <div class="header">
          <span class="title">Beeline 刷课助手</span>
          <span class="collapse">–</span>
        </div>
        <div class="body">
          <div class="status">空闲</div>
          <div class="actions">
            <button class="primary js-start-all">开始全部刷课</button>
            <button class="primary js-start-current" style="display:none">刷当前课程</button>
            <button class="danger js-stop">停止</button>
          </div>
          <label class="option">
            <span>文档停留秒数</span>
            <input type="number" min="1" max="600" class="js-doc-stay" />
          </label>
          <div class="section-title">课程列表</div>
          <div class="course-list"></div>
          <div class="section-title">运行日志</div>
          <div class="log-list"></div>
        </div>
      </div>
    `;

    host.shadow = shadow;
    const body = shadow.querySelector(".body");
    const collapse = shadow.querySelector(".collapse");
    collapse.addEventListener("click", (event) => {
      event.stopPropagation();
      const hidden = body.style.display === "none";
      body.style.display = hidden ? "flex" : "none";
      collapse.textContent = hidden ? "–" : "+";
    });
    shadow.querySelector(".header").addEventListener("click", (event) => {
      if (event.target !== collapse) collapse.click();
    });

    shadow.querySelector(".js-start-all").addEventListener("click", startAllCourses);
    shadow.querySelector(".js-start-current").addEventListener("click", () => {
      startCurrentCourse({ autoNotify: false });
    });
    shadow.querySelector(".js-stop").addEventListener("click", stopAutomation);

    const docInput = shadow.querySelector(".js-doc-stay");
    docInput.value = state.documentStaySeconds;
    docInput.addEventListener("change", () => {
      const value = Math.max(1, Number(docInput.value) || 5);
      state.documentStaySeconds = value;
      localStorage.setItem("beelineAutoDocStay", String(value));
    });

    if (isCourseResearchPage()) {
      shadow.querySelector(".js-start-current").style.display = "none";
    } else {
      shadow.querySelector(".js-start-all").style.display = "none";
      shadow.querySelector(".js-start-current").style.display = "";
    }

    return host;
  }

  async function init() {
    ensurePanel();
    setupRuntimeListener();

    if (isCourseResearchPage()) {
      log("检测到课程研究页。点击「开始全部刷课」后会自动逐门打开课程。", "info");
      try {
        setStatus("正在加载课程列表...");
        const courses = await loadAllCourses();
        renderCourseList(courses);
        setStatus(`已加载 ${courses.length} 门课程。`);
      } catch (error) {
        setStatus("加载课程失败。");
        log(`加载课程失败：${error.message}`, "error");
      }
      return;
    }

    setupCourseSwitchGuard();
    log("检测到学生端页面。可点击「刷当前课程」，或等待自动开始。", "info");
    let auto = null;
    try {
      auto = new URL(
        window.location.hash.slice(1),
        window.location.origin
      ).searchParams.get("auto");
    } catch (_) {
      auto = null;
    }

    const currentCourse = parseCurrentCourse();
    const resumeState = loadResumeState();
    const shouldResume =
      resumeState &&
      currentCourse &&
      resumeState.courseId === currentCourse.courseId &&
      resumeState.classId === currentCourse.classId;

    if (auto === "1" || shouldResume) {
      setTimeout(() => {
        startCurrentCourse({
          autoNotify: auto === "1" || (resumeState && resumeState.autoNotify),
          resumeLeafId: shouldResume ? resumeState.leafId : null,
        });
      }, 1800);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
