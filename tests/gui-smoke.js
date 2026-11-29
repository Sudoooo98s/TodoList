const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const electronBin = require('electron');

const projectRoot = path.join(__dirname, '..');
let electronStderr = '';

function ymd(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function addDays(dateStr, days) {
  const [year, month, day] = dateStr.split('-').map(Number);
  return ymd(new Date(year, month - 1, day + days));
}

async function getFreePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class CdpConnection {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !this.pending.has(message.id)) return;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    };
    socket.onerror = () => {
      const error = new Error('DevTools WebSocket connection failed');
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    };
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await once(socket, 'open');
    return new CdpConnection(socket);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const message = { id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify(message));
    });
  }

  close() {
    this.socket.close();
  }
}

async function getDebugTarget(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!response.ok) throw new Error(`DevTools HTTP ${response.status}`);
  const targets = await response.json();
  const target = targets.find((item) => item.type === 'page' && item.url.endsWith('/src/index.html'));
  if (!target) throw new Error('Main window debug target not found');
  return target;
}

async function waitForDebugTarget(app, port, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    if (app.exitCode !== null) throw new Error(`Electron exited early with code ${app.exitCode}`);
    try {
      return await getDebugTarget(port);
    } catch (error) {
      lastError = error;
      await delay(250);
    }
  }
  throw lastError || new Error('DevTools target timeout');
}

async function evaluate(connection, expression) {
  const result = await connection.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || 'Runtime.evaluate failed');
  }
  return result.result.value;
}

async function waitForPageExpression(connection, expression, timeout = 10000) {
  const deadline = Date.now() + timeout;
  let lastValue = null;
  while (Date.now() < deadline) {
    lastValue = await evaluate(connection, expression);
    if (lastValue === true) return;
    await delay(100);
  }
  throw new Error(`Page condition timeout: ${expression}; last value: ${JSON.stringify(lastValue)}`);
}

async function run() {
  assert.equal(fs.existsSync(electronBin), true, 'Electron binary is not installed');
  const port = await getFreePort();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dailylist-gui-'));
  const env = {
    ...process.env,
    HOME: home,
    DAILYLIST_INSTANCE_NAME: `dailylist-gui-smoke-${Date.now()}`,
  };
  if (process.platform === 'win32') {
    env.APPDATA = home;
    env.LOCALAPPDATA = path.join(home, 'Local');
  }
  const app = spawn(electronBin, [projectRoot, `--remote-debugging-port=${port}`], {
    cwd: projectRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  app.stderr.on('data', (chunk) => {
    electronStderr += chunk.toString();
  });

  const createdTaskIds = [];
  let connection;
  try {
    const target = await waitForDebugTarget(app, port);
    connection = await CdpConnection.connect(target.webSocketDebuggerUrl);
    await waitForPageExpression(
      connection,
      'document.readyState === "complete" && !!window.api && !!document.getElementById("taskList")'
    );

    const today = ymd(new Date());
    const tomorrow = addDays(today, 1);
    const yesterday = addDays(today, -1);
    const added = await evaluate(
      connection,
      `window.api.addTask(${JSON.stringify({
        title: 'GUI 自验证任务',
        note: '冒烟测试',
        date: today,
        priority: 'high',
        category: '工作',
      })})`
    );
    assert.equal(added.ok, true, JSON.stringify(added));
    createdTaskIds.push(added.task.id);

    await waitForPageExpression(
      connection,
      '[...document.querySelectorAll("#taskList .task-title")].some((el) => el.textContent.trim() === "GUI 自验证任务")'
    );
    const selectedBeforeKeyboard = await evaluate(
      connection,
      `(() => {
        const item = [...document.querySelectorAll("#taskList li.task")]
          .find((element) => element.dataset.id === ${JSON.stringify(added.task.id)});
        return [...document.querySelectorAll("#taskList li.task")].length;
      })()`
    );
    assert.equal(selectedBeforeKeyboard, 1);
    assert.equal(
      await evaluate(connection, 'document.getElementById("todaySummaryText").textContent'),
      '今日完成 0/1 · 0% · 待处理 高1 中0 低0'
    );
    assert.equal(await evaluate(connection, 'document.getElementById("todayProgressBar").style.width'), '0%');

    await evaluate(
      connection,
      `(() => {
        const item = [...document.querySelectorAll("#taskList li.task")]
          .find((el) => el.dataset.id === ${JSON.stringify(added.task.id)});
        item.querySelector('button[data-act="duplicate"]').click();
        return true;
      })()`
    );
    await waitForPageExpression(
      connection,
      `window.api.getData().then((data) => data.tasks.filter((task) => task.title === ${JSON.stringify('GUI 自验证任务')}).length === 2)`
    );
    await waitForPageExpression(
      connection,
      'document.getElementById("todaySummaryText").textContent === "今日完成 0/2 · 0% · 待处理 高2 中0 低0"'
    );
    const dataAfterDuplicate = await evaluate(connection, 'window.api.getData()');
    const duplicatedTask = dataAfterDuplicate.tasks.find(
      (task) => task.title === 'GUI 自验证任务' && task.id !== added.task.id
    );
    assert.ok(duplicatedTask, 'Duplicated task was not created');
    assert.equal(duplicatedTask.date, today);
    assert.equal(duplicatedTask.priority, 'high');
    assert.equal(duplicatedTask.category, '工作');
    assert.equal(duplicatedTask.note, '冒烟测试');
    const deletedDuplicate = await evaluate(
      connection,
      `window.api.deleteTask(${JSON.stringify(duplicatedTask.id)})`
    );
    assert.equal(deletedDuplicate.ok, true, JSON.stringify(deletedDuplicate));
    const removedDuplicate = await evaluate(
      connection,
      `window.api.deleteDeletedTasks([${JSON.stringify(duplicatedTask.id)}])`
    );
    assert.equal(removedDuplicate.ok, true, JSON.stringify(removedDuplicate));
    await waitForPageExpression(
      connection,
      `window.api.getData().then((data) => data.tasks.filter((task) => task.title === ${JSON.stringify('GUI 自验证任务')}).length === 1)`
    );

    const overdueTask = await evaluate(
      connection,
      `window.api.addTask(${JSON.stringify({
        title: 'GUI 逾期自验证',
        date: yesterday,
        priority: 'medium',
      })})`
    );
    assert.equal(overdueTask.ok, true, JSON.stringify(overdueTask));
    createdTaskIds.push(overdueTask.task.id);

    await waitForPageExpression(
      connection,
      '[...document.querySelectorAll("#overdueList .task-title")].some((el) => el.textContent.trim() === "GUI 逾期自验证")'
    );
    assert.equal(
      await evaluate(connection, '!document.getElementById("overdueSection").classList.contains("hidden")'),
      true
    );
    await evaluate(connection, 'document.getElementById("overdueToToday").click()');
    await waitForPageExpression(
      connection,
      `window.api.getData().then((data) => data.tasks.find((task) => task.id === ${JSON.stringify(overdueTask.task.id)})?.date === ${JSON.stringify(today)})`
    );
    await waitForPageExpression(
      connection,
      '[...document.querySelectorAll("#taskList .task-title")].some((el) => el.textContent.trim() === "GUI 逾期自验证")'
    );

    const unscheduledTask = await evaluate(
      connection,
      `window.api.addTask(${JSON.stringify({
        title: 'GUI 收件箱自验证',
        date: null,
        time: '10:00',
        remindLead: 10,
        repeat: 'daily',
        labels: ['GUI标签', 'GUI标签'],
      })})`
    );
    assert.equal(unscheduledTask.ok, true, JSON.stringify(unscheduledTask));
    assert.equal(unscheduledTask.task.date, null);
    assert.equal(unscheduledTask.task.time, null);
    assert.deepEqual(unscheduledTask.task.labels, ['GUI标签']);
    createdTaskIds.push(unscheduledTask.task.id);

    await evaluate(connection, 'document.getElementById("filterUnscheduled").click()');
    await waitForPageExpression(
      connection,
      '[...document.querySelectorAll("#inboxList .task-title")].some((el) => el.textContent.trim() === "GUI 收件箱自验证")'
    );
    assert.equal(await evaluate(connection, 'document.getElementById("viewTitle").textContent.includes("月历")'), true);

    await evaluate(
      connection,
      `(() => {
        const dataTransfer = new DataTransfer();
        const source = [...document.querySelectorAll("#inboxList li.task")]
          .find((el) => el.textContent.includes("GUI 收件箱自验证"));
        const target = document.querySelector(${JSON.stringify(`[data-date="${tomorrow}"]`)});
        source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
        target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }));
        target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
        source.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true }));
        return true;
      })()`
    );

    await waitForPageExpression(
      connection,
      `window.api.getData().then((data) => data.tasks.find((task) => task.id === ${JSON.stringify(unscheduledTask.task.id)})?.date === ${JSON.stringify(tomorrow)})`
    );

    await evaluate(connection, 'document.getElementById("dayViewBtn").click()');
    await evaluate(connection, 'document.querySelector(".label-filter").click()');
    assert.equal(await evaluate(connection, 'document.getElementById("viewTitle").textContent'), '标签：GUI标签');
    assert.equal(
      await evaluate(
        connection,
        '[...document.querySelectorAll("#taskList .task-title")].some((el) => el.textContent.trim() === "GUI 收件箱自验证")'
      ),
      true
    );
    await evaluate(connection, 'document.getElementById("dayViewBtn").click()');

    await evaluate(connection, 'document.getElementById("monthViewBtn").click()');
    await waitForPageExpression(
      connection,
      '[...document.querySelectorAll("#calendarGrid .cal-task")].some((el) => el.textContent.trim().includes("GUI 自验证任务"))'
    );
    assert.equal(await evaluate(connection, 'document.getElementById("viewTitle").textContent.includes("月历")'), true);

    await evaluate(
      connection,
      `(() => {
        const dataTransfer = new DataTransfer();
        const source = [...document.querySelectorAll("#calendarGrid .cal-task")]
          .find((el) => el.textContent.trim().includes("GUI 自验证任务"));
        const target = document.querySelector(${JSON.stringify(`[data-date="${tomorrow}"]`)});
        source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
        target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }));
        target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
        source.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true }));
        return true;
      })()`
    );

    await waitForPageExpression(
      connection,
      `window.api.getData().then((data) => data.tasks.find((task) => task.id === ${JSON.stringify(added.task.id)})?.date === ${JSON.stringify(tomorrow)})`
    );

    await evaluate(
      connection,
      `(() => {
        const item = [...document.querySelectorAll("#calendarGrid .cal-task")]
          .find((el) => el.textContent.trim().includes("GUI 自验证任务"));
        item.click();
        return true;
      })()`
    );
    await waitForPageExpression(
      connection,
      '[...document.querySelectorAll("#taskList .task-title")].some((el) => el.textContent.trim() === "GUI 自验证任务")'
    );

    await evaluate(
      connection,
      `(() => {
        const input = document.getElementById("searchInput");
        input.value = "GUI 自验证任务";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return input.value;
      })()`
    );
    const searchResults = await evaluate(
      connection,
      '[...document.querySelectorAll("#taskList .task-title")].map((el) => el.textContent.trim())'
    );
    assert.equal(searchResults.includes('GUI 自验证任务'), true);
    assert.equal(await evaluate(connection, 'document.getElementById("searchStatus").textContent'), '找到 1 项');

    await connection.send('Page.bringToFront');
    await evaluate(connection, 'document.getElementById("searchInput").focus()');
    await waitForPageExpression(
      connection,
      'document.activeElement === document.getElementById("searchInput") && getComputedStyle(document.activeElement).outlineStyle === "solid"'
    );

    await evaluate(connection, 'document.getElementById("prevDay").click()');
    assert.equal(await evaluate(connection, 'document.getElementById("searchInput").value'), '');
    assert.equal(
      await evaluate(
        connection,
        '[...document.querySelectorAll("#taskList .task-title")].some((el) => el.textContent.trim() === "GUI 自验证任务")'
      ),
      false
    );

    await evaluate(connection, `window.api.focusTask(${JSON.stringify(added.task.id)}); true`);
    await waitForPageExpression(
      connection,
      '[...document.querySelectorAll("#taskList li.task")].some((el) => el.dataset.id === ' +
        JSON.stringify(added.task.id) + ' && el.classList.contains("task-highlight"))'
    );
    assert.equal(await evaluate(connection, 'document.getElementById("searchInput").value'), '');

    await evaluate(connection, 'document.getElementById("btnSettings").click()');
    assert.equal(
      await evaluate(connection, '!document.getElementById("settingsModal").classList.contains("hidden")'),
      true
    );
    await evaluate(connection, 'document.getElementById("closeSettings").click()');

    await evaluate(connection, 'document.getElementById("filterToday").click()');
    const firstBatchTask = await evaluate(
      connection,
      `window.api.addTask(${JSON.stringify({ title: 'GUI 批量一', date: today, priority: 'low' })})`
    );
    const secondBatchTask = await evaluate(
      connection,
      `window.api.addTask(${JSON.stringify({ title: 'GUI 批量二', date: today, priority: 'low' })})`
    );
    assert.equal(firstBatchTask.ok, true, JSON.stringify(firstBatchTask));
    assert.equal(secondBatchTask.ok, true, JSON.stringify(secondBatchTask));
    createdTaskIds.push(firstBatchTask.task.id, secondBatchTask.task.id);
    await waitForPageExpression(
      connection,
      `[...document.querySelectorAll("#taskList li.task")].filter((item) => ["${firstBatchTask.task.id}", "${secondBatchTask.task.id}"].includes(item.dataset.id)).length === 2`
    );

    await evaluate(connection, 'document.getElementById("batchToggle").click()');
    await waitForPageExpression(
      connection,
      '!document.getElementById("batchBar").classList.contains("hidden") && document.getElementById("batchCount").textContent === "已选 0 件"'
    );
    for (const taskId of [firstBatchTask.task.id, secondBatchTask.task.id]) {
      await evaluate(
        connection,
        `document.querySelector(${JSON.stringify(`#taskList li.task[data-id="${taskId}"] .batch-select`)}).click()`
      );
    }
    await waitForPageExpression(
      connection,
      'document.getElementById("batchCount").textContent === "已选 2 件"'
    );
    await evaluate(connection, 'document.getElementById("batchSetDone").click()');
    await waitForPageExpression(
      connection,
      `window.api.getData().then((data) => ["${firstBatchTask.task.id}", "${secondBatchTask.task.id}"].every((id) => data.tasks.find((task) => task.id === id)?.done === true))`
    );

    await evaluate(connection, 'document.getElementById("doneToggle").click()');
    await waitForPageExpression(
      connection,
      '[...document.querySelectorAll("#doneList li.task")].length >= 2'
    );
    for (const taskId of [firstBatchTask.task.id, secondBatchTask.task.id]) {
      await evaluate(
        connection,
        `document.querySelector(${JSON.stringify(`#doneList li.task[data-id="${taskId}"] .batch-select`)}).click()`
      );
    }
    await waitForPageExpression(
      connection,
      'document.getElementById("batchCount").textContent === "已选 2 件"'
    );
    await evaluate(connection, 'document.getElementById("batchSetUndone").click()');
    await waitForPageExpression(
      connection,
      `window.api.getData().then((data) => ["${firstBatchTask.task.id}", "${secondBatchTask.task.id}"].every((id) => data.tasks.find((task) => task.id === id)?.done === false))`
    );

    for (const taskId of [firstBatchTask.task.id, secondBatchTask.task.id]) {
      await evaluate(
        connection,
        `document.querySelector(${JSON.stringify(`#taskList li.task[data-id="${taskId}"] .batch-select`)}).click()`
      );
    }
    await evaluate(connection, 'window.confirm = () => true; true');
    await evaluate(connection, 'document.getElementById("batchDelete").click()');
    await waitForPageExpression(
      connection,
      `window.api.getData().then((data) => data.tasks.some((task) => ["${firstBatchTask.task.id}", "${secondBatchTask.task.id}"].includes(task.id)) === false)`
    );
    await evaluate(connection, 'document.getElementById("filterTrash").click()');
    await waitForPageExpression(
      connection,
      '[...document.querySelectorAll("#taskList li.task")].length === 2 && document.getElementById("viewTitle").textContent === "回收站"'
    );
    for (const taskId of [firstBatchTask.task.id, secondBatchTask.task.id]) {
      await evaluate(
        connection,
        `document.querySelector(${JSON.stringify(`#taskList li.task[data-id="${taskId}"] button[data-act="restore-trash"]`)}).click()`
      );
    }
    await waitForPageExpression(
      connection,
      `window.api.getData().then((data) => ["${firstBatchTask.task.id}", "${secondBatchTask.task.id}"].every((id) => data.tasks.some((task) => task.id === id)))`
    );
    await evaluate(connection, 'document.getElementById("filterToday").click()');

    const invalidReminderUpdate = await evaluate(
      connection,
      `window.api.updateTask(${JSON.stringify(added.task.id)}, { remindLead: "invalid" })`
    );
    assert.equal(invalidReminderUpdate.ok, true);
    assert.equal(invalidReminderUpdate.task.remindLead, null);

    await evaluate(connection, `window.api.deleteTask(${JSON.stringify(added.task.id)})`);
    const restored = await evaluate(
      connection,
      `window.api.restoreDeletedTasks([${JSON.stringify(added.task.id)}])`
    );
    assert.equal(restored.ok, true, JSON.stringify(restored));

    const repeatTask = await evaluate(
      connection,
      `window.api.addTask(${JSON.stringify({
        title: 'GUI 重复自验证',
        date: today,
        time: '23:59',
        remindLead: 5,
        repeat: 'daily',
        category: '工作',
      })})`
    );
    assert.equal(repeatTask.ok, true, JSON.stringify(repeatTask));
    createdTaskIds.push(repeatTask.task.id);

    const toggled = await evaluate(
      connection,
      `window.api.toggleTask(${JSON.stringify(repeatTask.task.id)})`
    );
    assert.equal(toggled.ok, true);

    const archivedHistoryTaskId = `gui-history-${Date.now()}`;
    const archivedHistoryTask = await evaluate(
      connection,
      `window.api.restoreTask(${JSON.stringify({
        id: archivedHistoryTaskId,
        title: 'AAA GUI 历史归档',
        date: today,
        done: true,
        doneAt: Date.now() - 86400000,
      })})`
    );
    assert.equal(archivedHistoryTask.ok, true, JSON.stringify(archivedHistoryTask));
    createdTaskIds.push(archivedHistoryTaskId);

    await evaluate(connection, 'document.getElementById("filterArchive").click()');
    await waitForPageExpression(
      connection,
      '[...document.querySelectorAll("#taskList li.task")].length === 2 && ' +
      '[...document.querySelectorAll("#taskList li.task")].some((item) => item.dataset.id === ' +
        JSON.stringify(repeatTask.task.id) + ' && item.classList.contains("done-item"))'
    );
    assert.equal(await evaluate(connection, 'document.getElementById("viewTitle").textContent'), '已完成归档');
    assert.equal((await evaluate(connection, 'document.getElementById("heroSub").textContent')).includes('已归档 2 件'), true);
    assert.equal(
      await evaluate(
        connection,
        `[...document.querySelectorAll("#taskList li.task")].map((item) => item.dataset.id).join(",") === ` +
        `${JSON.stringify(`${repeatTask.task.id},${archivedHistoryTaskId}`)}`
      ),
      true
    );

    const data = await evaluate(connection, 'window.api.getData()');
    const nextRepeatTask = data.tasks.find(
      (task) =>
        task.title === 'GUI 重复自验证' &&
        task.date === tomorrow &&
        task.time === '23:59' &&
        task.category === '工作' &&
        !task.done
    );
    assert.ok(nextRepeatTask, 'Next daily task was not generated with matching time and category');
    createdTaskIds.push(nextRepeatTask.id);

    for (const taskId of createdTaskIds) {
      const deleted = await evaluate(connection, `window.api.deleteTask(${JSON.stringify(taskId)})`);
      assert.equal(deleted.ok, true);
    }
    const finalData = await evaluate(connection, 'window.api.getData()');
    assert.equal(
      finalData.tasks.some((task) => task.title.startsWith('GUI ')),
      false
    );
    const emptiedTrash = await evaluate(connection, 'window.api.emptyTrash()');
    assert.equal(emptiedTrash.ok, true, JSON.stringify(emptiedTrash));
    assert.equal(
      (await evaluate(connection, 'window.api.getData().then((data) => data.deletedTasks.length)')),
      0
    );
  } finally {
    if (connection) connection.close();
    if (app.exitCode === null) {
      app.kill('SIGTERM');
      await Promise.race([once(app, 'exit'), delay(3000)]);
      if (app.exitCode === null) app.kill('SIGKILL');
    }
    fs.rmSync(home, { recursive: true, force: true });

    if (electronStderr.trim()) {
      console.error(`Electron stderr:\n${electronStderr.trim()}`);
    }
  }
  console.log('GUI smoke test passed');
}

run().catch((error) => {
  const details = [
    error?.stack || String(error),
    electronStderr.trim() && `Electron stderr:\n${electronStderr.slice(-4000).trim()}`,
  ].filter(Boolean).join('\n');
  console.error(`::error::${details.replace(/\r?\n/g, '%0A')}`);
  console.error(details);
  process.exitCode = 1;
});
