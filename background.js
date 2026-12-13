const ORIGIN = "https://www.beeline-ai.com";
const API_TIMEOUT_MS = 30000;

let queue = [];
let currentIndex = 0;
let currentTabId = null;
let openerTabId = null;
let running = false;
let closingCurrentTab = false;

const learningOwners = new Map(); // tabKey -> { at, tabId, courseId, itemId }
const LEARNING_LEASE_MS = 90 * 1000;

function buildLearningUrl(course) {
  const classId = encodeURIComponent(course.classId || "");
  const courseId = encodeURIComponent(course.courseId || "");
  const resource = encodeURIComponent(course.courseResourceId || "");

  if (String(course.studyMode) === "1") {
    return `${ORIGIN}/student/#/shortCourse/learn?courseId=${courseId}&classId=${classId}&courseResourceId=${resource}`;
  }

  if (course.courseOrigin === "1" || course.courseOrigin === "2") {
    return `${ORIGIN}/student/#/IcourseInfo/${classId}/learn/${courseId}/zhijiao?moocCourseId=${encodeURIComponent(
      course.moocCourseId || ""
    )}&courseOrigin=${encodeURIComponent(course.courseOrigin)}`;
  }

  return `${ORIGIN}/student/#/courseInfo/learn/courseWare/${courseId}?classId=${classId}&courseResourceId=${resource}`;
}

function notifyOpener(message) {
  if (openerTabId == null) return;
  chrome.tabs
    .sendMessage(openerTabId, message)
    .catch(() => {});
}

function openNext() {
  if (!running) return;
  if (currentIndex >= queue.length) {
    running = false;
    currentTabId = null;
    notifyOpener({ type: "QUEUE_DONE" });
    return;
  }

  const course = queue[currentIndex];
  const url = `${buildLearningUrl(course)}&auto=1`;
  chrome.tabs.create({ url, active: true }, (tab) => {
    if (chrome.runtime.lastError || !tab || tab.id == null) {
      const reason =
        (chrome.runtime.lastError && chrome.runtime.lastError.message) ||
        "无法创建学习标签页";
      notifyOpener({
        type: "COURSE_PROGRESS",
        index: currentIndex,
        total: queue.length,
        courseId: course.courseId,
        courseName: course.courseName,
        status: "error",
        error: reason,
      });
      // 单个标签页创建失败不应卡住整条队列，跳过该课程继续
      advanceQueue();
      return;
    }
    currentTabId = tab.id;
    notifyOpener({
      type: "COURSE_STARTED",
      index: currentIndex,
      total: queue.length,
      courseId: course.courseId,
      courseName: course.courseName,
    });
  });
}

function advanceQueue() {
  currentIndex += 1;
  currentTabId = null;
  openNext();
}

function closeCurrentTab() {
  if (currentTabId == null) return;
  const tabId = currentTabId;
  closingCurrentTab = true;
  chrome.tabs.remove(tabId, () => {
    setTimeout(() => {
      closingCurrentTab = false;
    }, 500);
  });
}

function stopQueue(keepCurrentTab = false) {
  running = false;
  queue = [];
  currentIndex = 0;
  if (!keepCurrentTab) closeCurrentTab();
  currentTabId = null;
  notifyOpener({ type: "QUEUE_DONE" });
}

// 学习席位协调：只允许最近申请/续租的标签页播放，其余标签页收到 allowed=false
function claimLearningTab(message, sender) {
  const now = Date.now();
  const tabKey = String(message.tabKey || "");
  if (!tabKey) return { allowed: true };

  for (const [key, value] of learningOwners) {
    if (now - value.at > LEARNING_LEASE_MS) learningOwners.delete(key);
  }

  let owner = null;
  for (const [key, value] of learningOwners) {
    if (key !== tabKey) {
      owner = { tabKey: key, ...value };
      break;
    }
  }

  if (owner) {
    return {
      allowed: false,
      ownerTabKey: owner.tabKey,
      ownerCourseId: owner.courseId,
      ownerItemId: owner.itemId,
      ownerTabId: owner.tabId,
    };
  }

  learningOwners.set(tabKey, {
    at: now,
    tabId: sender && sender.tab ? sender.tab.id : null,
    courseId: message.courseId || "",
    itemId: message.itemId || "",
  });
  return { allowed: true, leaseMs: LEARNING_LEASE_MS };
}

function releaseLearningTab(message) {
  const tabKey = String(message.tabKey || "");
  if (tabKey) learningOwners.delete(tabKey);
}

async function handleApiFetch(request) {
  if (!request || typeof request.url !== "string") {
    return { ok: false, status: 0, error: "无效的接口请求" };
  }

  let target;
  try {
    target = new URL(request.url);
  } catch {
    return { ok: false, status: 0, error: "无效的接口地址" };
  }
  if (target.protocol !== "https:" || target.origin !== ORIGIN || target.username || target.password) {
    return { ok: false, status: 0, error: "仅允许本站 HTTPS 请求" };
  }

  const options = {
    redirect: "error",
    method: request.method || "GET",
    headers: request.headers || {},
  };
  if (request.body !== undefined) {
    options.body = request.body;
  }

  // 缺少超时会让内容脚本永久等待，一旦请求挂起整门课程都会卡住
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  options.signal = controller.signal;

  try {
    const res = await fetch(target.href, options);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {
      data = null;
    }
    return {
      ok: res.ok,
      status: res.status,
      data,
    };
  } catch (error) {
    const aborted = error && error.name === "AbortError";
    return {
      ok: false,
      status: 0,
      error: aborted
        ? `接口请求超时（${API_TIMEOUT_MS / 1000} 秒）`
        : "接口请求失败",
    };
  } finally {
    clearTimeout(timer);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  if (message.type === "API_FETCH") {
    handleApiFetch(message.request).then(sendResponse);
    return true;
  }

  if (message.type === "START_COURSE_QUEUE") {
    if (running) return false;
    queue = Array.isArray(message.courses) ? message.courses.slice() : [];
    currentIndex = 0;
    openerTabId = sender.tab ? sender.tab.id : null;
    running = queue.length > 0;
    if (running) openNext();
    sendResponse({ ok: running });
    return false;
  }

  if (message.type === "CLAIM_LEARNING_TAB") {
    sendResponse(claimLearningTab(message, sender));
    return false;
  }

  if (message.type === "RELEASE_LEARNING_TAB") {
    releaseLearningTab(message);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "STOP_QUEUE") {
    stopQueue(false);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "STOP_QUEUE_KEEP_TAB") {
    stopQueue(true);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "COURSE_DONE" || message.type === "COURSE_ERROR") {
    if (!running) return false;
    // 只接受队列当前标签页的上报，避免其他标签页（例如手动打开的学习页）误推进队列
    const senderTabId = sender.tab && sender.tab.id;
    if (currentTabId != null && senderTabId != null && senderTabId !== currentTabId) {
      return false;
    }
    const course = queue[currentIndex] || {};
    notifyOpener({
      type: "COURSE_PROGRESS",
      index: currentIndex,
      total: queue.length,
      courseId: course.courseId,
      courseName: course.courseName,
      status: message.status || "done",
      error: message.error || "",
    });
    closeCurrentTab();
    advanceQueue();
    return false;
  }

  if (message.type === "OPEN_SINGLE_COURSE") {
    if (!message.course) {
      sendResponse({ ok: false, error: "缺少课程信息" });
      return false;
    }
    const url = `${buildLearningUrl(message.course)}&auto=1`;
    chrome.tabs.create({ url, active: true }, (tab) => {
      if (chrome.runtime.lastError || !tab) {
        sendResponse({
          ok: false,
          error:
            (chrome.runtime.lastError && chrome.runtime.lastError.message) ||
            "无法打开课程",
        });
        return;
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  // 标签页关闭时释放它持有的学习席位，避免席位被永久占用
  for (const [key, value] of learningOwners) {
    if (value.tabId === tabId) learningOwners.delete(key);
  }
  if (!running || closingCurrentTab) return;
  if (tabId === currentTabId) {
    advanceQueue();
  }
});
