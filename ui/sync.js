import {hana} from './assets/sdk.js';
import {createBridge} from './bridge.js';
import {createFeedback} from './feedback.js';

const bridge = createBridge(hana);
const $ = (id) => document.getElementById(id);
const feedback = createFeedback(document);

let remote = null;
let pulled = false;
let loaded = false;
let busy = false;
let timer;
let visibilityEpoch = 0;
let connectionEdited = false;
let unloading = false;

const toast = (m, t = 'info') => feedback.toast(m, t);

function maskPassword() {
  $('password').type = 'password';
  $('toggle-password').setAttribute('aria-pressed', 'false');
  $('toggle-password').setAttribute('aria-label', '显示同步密码');
  $('toggle-password').title = '显示同步密码';
  $('eye-slash').setAttribute('hidden', '');
}

function hide() {
  clearTimeout(timer);
  $('secret').textContent = '';
}

function updateButtons() {
  $('push').disabled = busy || !pulled || !loaded;
  $('reveal').disabled = busy || !$('restore').options.length;
  $('auto-restore').disabled = busy || !$('envelope').value.trim();
}

function invalidate() {
  remote = null;
  pulled = false;
  hide();
  updateButtons();
}

function clear() {
  visibilityEpoch++;
  invalidate();
  maskPassword();
  $('repo').value = '';
  $('token').value = '';
  $('password').value = '';
  $('envelope').value = '';
  $('restore').replaceChildren();
  $('diff').textContent = '';
  updateButtons();
}

for (const id of ['repo', 'token', 'password']) {
  $(id).addEventListener('input', () => {
    connectionEdited = true;
    invalidate();
  });
}

$('envelope').addEventListener('input', () => {
  hide();
  $('restore').replaceChildren();
  updateButtons();
});

function syncRestoreModeUi() {
  $('restore-priority-wrap').hidden = $('restore-mode').value !== 'merge';
}
$('restore-mode').addEventListener('change', syncRestoreModeUi);
syncRestoreModeUi();

async function req(path, b = {}) {
  await ready;
  await bootstrap;
  return bridge.invoke(path, b);
}

function inputs() {
  return {repo: $('repo').value.trim(), token: $('token').value, password: $('password').value};
}

function keys() {
  return [...$('providers').querySelectorAll('input:checked')].map((x) => x.value);
}

function selectedDomains() {
  return [...$('domains').querySelectorAll('input:checked')].map((x) => x.value);
}

function formatDomains(d) {
  if (!d) {
    return '';
  }
  return '数据域：供应商 ' + d.providers + ' · 模型 ' + d.models + ' · 助手 ' + d.agents + ' · 角色 ' + d.roles + ' · 设置 ' + d.settings + ' · Skills ' + d.skills + ' · 扩展 ' + d.extensions + ' · 聊天 ' + d.sessions;
}

function formatDomainDiff(dd) {
  if (!dd) {
    return '';
  }
  const labels = {agents: '助手', roles: '角色', settings: '全局设置', skills: 'Skills', extensions: '扩展', sessions: '聊天记录'};
  return Object.entries(labels).map(([k, label]) => {
    const x = dd[k];
    if (!x) {
      return '';
    }
    return label + '：本地 ' + x.localCount + ' / 远端 ' + x.remoteCount + '（仅本地 ' + x.localOnly + '，仅远端 ' + x.remoteOnly + '，差异 ' + x.changed + '）';
  }).filter(Boolean).join('\n');
}

function show(s, d = [], dd = null, extra = '') {
  hide();
  const lines = [
    '快照 v' + (s.version || 1) + '：' + s.createdAt,
    formatDomains(s.domains),
    ...s.providers.map((p) => p.id + ' · ' + p.models.length + ' 个模型（' + (p.paramCount || 0) + ' 项参数）· ' + (p.hasKey ? '有加密 Key' : '无 Key')),
  ];
  if (d.length > 0) {
    lines.push('', ...d.map((x) => x.id + '：' + x.state + '\n  本地 ' + x.localModels.join(', ') + '\n  远端 ' + x.remoteModels.join(', ')));
  }
  const ddText = formatDomainDiff(dd);
  if (ddText) {
    lines.push('', ddText);
  }
  if (extra) {
    lines.push('', extra);
  }
  $('diff').textContent = lines.filter((x) => x !== undefined).join('\n');
  $('restore').replaceChildren(...s.providers.filter((p) => p.hasKey).map((p) => new Option(p.id, p.id)));
  updateButtons();
}

function bind(id, f) {
  $(id).onclick = async () => {
    if (busy) {
      return;
    }
    busy = true;
    const fields = [...document.querySelectorAll('input,textarea,select,main button')].filter((x) => x.id !== 'hide');
    const old = fields.map((x) => x.disabled);
    fields.forEach((x) => {
      x.disabled = true;
    });
    $(id).setAttribute('aria-busy', 'true');
    try {
      await bootstrap;
      if (!unloading) {
        await f();
      }
    } catch (e) {
      toast(e.message || '操作失败', 'danger');
    } finally {
      fields.forEach((x, i) => {
        x.disabled = old[i];
      });
      busy = false;
      $(id).removeAttribute('aria-busy');
      updateButtons();
    }
  };
}

bind('list', async () => {
  const selected = new Set(keys());
  const r = await req('list', {domains: selectedDomains()});
  $('local-summary').textContent = formatDomains(r.snapshot.domains) + (r.host?.hostHome ? '\n宿主目录：' + r.host.hostHome + (r.host.exists ? '（可用）' : '（未检测到）') : '');
  $('providers').replaceChildren(...r.snapshot.providers.map((p) => {
    const l = document.createElement('label');
    const i = document.createElement('input');
    i.type = 'checkbox';
    i.value = p.id;
    i.checked = selected.has(p.id);
    l.append(i, document.createTextNode(' ' + p.id + '（' + p.models.length + ' 个模型 / ' + (p.paramCount || 0) + ' 项参数）'));
    return l;
  }));
  loaded = true;
  toast('已读取本地模型与全量数据域', 'success');
});

bind('export', async () => {
  if (!loaded) {
    throw Error('请先刷新本地数据');
  }
  const epoch = visibilityEpoch;
  const r = await req('export', {password: inputs().password, includeKeys: keys(), domains: selectedDomains()});
  if (epoch !== visibilityEpoch) {
    return;
  }
  $('envelope').value = r.envelope;
  show(r.snapshot);
  toast('全量加密快照已生成，可以复制密文保存', 'success');
});

bind('inspect', async () => {
  const epoch = visibilityEpoch;
  const r = await req('inspect', {envelope: $('envelope').value, password: inputs().password, domains: selectedDomains()});
  if (epoch !== visibilityEpoch) {
    return;
  }
  show(r.snapshot, r.diff, r.domainDiff);
  toast('密文验证成功', 'success');
});

bind('auto-restore', async () => {
  const envelope = $('envelope').value.trim();
  if (!envelope) {
    throw Error('请先拉取快照或粘贴加密密文');
  }
  const domains = selectedDomains();
  const mode = $('restore-mode').value;
  const mergePriority = $('restore-priority').value;
  let modeLabel = '1. 以云端为准（用云端快照覆盖本地）';
  if (mode === 'local') {
    modeLabel = '2. 以本地为准（保留本地数据，不覆盖宿主）';
  } else if (mode === 'merge') {
    modeLabel = '3. 合并云端与本地（' + (mergePriority === 'local' ? '以本地为主' : '以云端为主') + '）';
  }
  const approved = await feedback.ask({
    title: '执行恢复到宿主',
    message: '恢复方式：' + modeLabel + '\n数据域：' + domains.join(', ') + (mode === 'local' ? '\n\n不会修改本地宿主文件。确认继续？' : '\n写入前会在扩展数据目录自动留存回滚备份。确认继续？'),
    acceptLabel: '确认恢复',
  });
  if (!approved) {
    toast('已取消恢复');
    return;
  }
  const r = await req('restore', {
    envelope,
    password: inputs().password,
    repo: inputs().repo,
    domains,
    includeKeys: true,
    mode,
    mergePriority,
    confirm: true,
  });
  const rep = r.report;
  const lines = ['恢复方式：' + modeLabel];
  if (r.mode === 'local') {
    lines.push('已保留本地数据，未对宿主目录执行写回。');
  } else {
    lines.push('写入 ' + rep.filesWritten.length + ' 个文件（供应商 ' + rep.applied.providers + ' / 模型 ' + rep.applied.models + ' / 助手 ' + rep.applied.agents + ' / 角色 ' + rep.applied.roles + ' / 设置 ' + rep.applied.settings + ' / Skills ' + rep.applied.skills + ' / 扩展 ' + rep.applied.extensions + ' / 聊天 ' + rep.applied.sessions + '）');
    if (r.merge?.conflicts?.length > 0) {
      lines.push('冲突明细（' + r.merge.conflicts.length + ' 项）：\n' + r.merge.conflicts.slice(0, 20).map((c) => '  ' + c.path + ' -> 采用 ' + c.resolution).join('\n'));
    }
    if (rep.backupDir) {
      lines.push('回滚备份：' + rep.backupDir);
    }
    if (rep.restartRecommended) {
      lines.push('提示：已更新模型或全局设置，建议重启宿主使配置完全生效。');
    }
  }
  show(r.snapshot, [], null, lines.join('\n'));
  toast(r.mode === 'local' ? '已按「以本地为准」保留本地数据' : '恢复完成' + (rep.restartRecommended ? '，建议重启宿主' : ''), 'success');
});

bind('sync', async () => {
  const domains = selectedDomains();
  const strategy = $('strategy').value;
  const approved = await feedback.ask({
    title: '执行自动双向同步',
    message: '将拉取远端快照并与本地执行三方双向合并（策略：' + strategy + '），自动写回本地变更并上传合并结果。\n写入本地前会自动创建回滚备份。确认继续？',
    acceptLabel: '确认双向同步',
  });
  if (!approved) {
    toast('已取消双向同步');
    return;
  }
  const epoch = visibilityEpoch;
  toast('正在执行自动双向合并同步…');
  const r = await req('sync', {...inputs(), includeKeys: keys(), domains, strategy, restoreKeys: true});
  if (epoch !== visibilityEpoch) {
    return;
  }
  remote = r.sha;
  pulled = true;
  if (r.envelope) {
    $('envelope').value = r.envelope;
  }
  const notes = [
    '双向合并完成（策略：' + r.merge.strategy + '，冲突：' + r.merge.conflicts.length + '）',
    '写回本地：' + (r.merge.localWriteNeeded ? '已写入 ' + (r.restoreReport?.filesWritten?.length || 0) + ' 个文件' : '本地已是最新'),
    '更新远端：' + (r.merge.remoteWriteNeeded ? '已上传新快照' : '远端已是最新'),
  ];
  if (r.merge.conflicts.length > 0) {
    notes.push('冲突明细：\n' + r.merge.conflicts.slice(0, 20).map((c) => '  ' + c.path + ' -> 采用 ' + c.resolution).join('\n'));
  }
  show(r.snapshot, r.diff || [], r.domainDiff, notes.join('\n'));
  toast('双向同步完成' + (r.restoreReport?.restartRecommended ? '（建议重启宿主）' : ''), 'success');
  try {
    await req('connection.save',inputs());
  } catch (e) {
    toast('同步成功，但连接保存失败：' + e.message, 'danger');
  }
});

bind('pull', async () => {
  invalidate();
  const epoch = visibilityEpoch;
  const r = await req('pull', {...inputs(), domains: selectedDomains()});
  if (epoch !== visibilityEpoch) {
    return;
  }
  remote = r.sha;
  pulled = true;
  if (r.exists) {
    $('envelope').value = r.envelope;
    show(r.snapshot, r.diff, r.domainDiff);
  }
  toast(r.exists ? '已拉取，可点击「自动恢复到宿主」或「自动双向同步」' : '仓库无快照，可以首次上传或双向同步', 'success');
  try {
    await req('connection.save',inputs());
  } catch (e) {
    toast('拉取成功，但连接保存失败：' + e.message, 'danger');
  }
});

bind('push', async () => {
  if (!loaded) {
    throw Error('先刷新本地数据');
  }
  if (!pulled) {
    throw Error('请先拉取并比较');
  }
  const approved = await feedback.ask({
    title: remote === null ? '首次上传加密快照' : '强制覆盖远端加密快照',
    message: remote === null
      ? '将当前全量数据域和选中的 API Key 加密后上传到指定私有仓库。'
      : '确认用当前本地数据直接替换远端快照？（如需保留双端变更，建议使用「自动双向同步」）',
    acceptLabel: '确认上传',
  });
  if (!approved) {
    toast('已取消上传');
    return;
  }
  const expectedSha = remote;
  const payload = {...inputs(), expectedSha, includeKeys: keys(), domains: selectedDomains()};
  invalidate();
  toast('正在上传加密快照…');
  await req('push', payload);
  toast('上传成功，请重新拉取确认', 'success');
});

bind('reveal', async () => {
  hide();
  const epoch = visibilityEpoch;
  const approved = await feedback.ask({
    title: '显示所选 API Key',
    message: '只在当前页面显示此供应商的凭据，30 秒后自动隐藏。请勿截图或分享明文。',
    acceptLabel: '确认显示',
  });
  if (!approved) {
    toast('已取消显示');
    return;
  }
  if (epoch !== visibilityEpoch || document.hidden) {
    return;
  }
  const r = await req('reveal', {envelope: $('envelope').value, password: inputs().password, id: $('restore').value, confirm: true});
  if (epoch !== visibilityEpoch || document.hidden) {
    return;
  }
  $('secret').textContent = 'Base URL: ' + r.credential.baseUrl + '\nAPI: ' + r.credential.api + '\nKey: ' + r.credential.apiKey;
  timer = setTimeout(hide, 30000);
  toast('已显示凭据，30 秒后自动隐藏', 'success');
});

$('hide').onclick = () => {
  visibilityEpoch++;
  feedback.cancelConfirmation();
  hide();
};

bind('save-connection', async () => {
  await req('connection.save', inputs());
  toast('连接信息已加密保存', 'success');
});

bind('clear', async () => {
  if (!(await feedback.ask({
    title: '清除已保存连接',
    message: '删除本机保存的仓库、Token、同步密码和本地合并基准，并清空当前页面中的敏感信息。不会删除 GitHub 上的快照。',
    acceptLabel: '确认清除',
  }))) {
    return;
  }
  await req('connection.clear');
  connectionEdited = true;
  clear();
  toast('已清除本机连接信息', 'success');
});

$('toggle-password').onclick = () => {
  if (busy) {
    return;
  }
  const shown = $('password').type === 'password';
  if (!shown) {
    maskPassword();
    return;
  }
  $('password').type = 'text';
  $('toggle-password').setAttribute('aria-pressed', 'true');
  $('toggle-password').setAttribute('aria-label', '隐藏同步密码');
  $('toggle-password').title = '隐藏同步密码';
  $('eye-slash').removeAttribute('hidden');
};

window.addEventListener('pagehide', () => {
  unloading = true;
  feedback.clear();
  clear();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    visibilityEpoch++;
    feedback.cancelConfirmation();
    hide();
    maskPassword();
  }
});

bind('diagnostics', async () => {
  const r = await req('diagnostics');
  $('diagnostic-result').textContent = JSON.stringify(r.diagnostics, null, 2);
  const failed = Object.values(r.diagnostics.checks).some((x) => !x.ok);
  toast(failed ? '自检完成：部分宿主接口失败，请查看具体检查项' : '自检完成：未读取凭据、未联网', failed ? 'danger' : 'success');
});

const ready = Promise.resolve().then(() => hana.ready());
const bootstrap = ready.then(async () => {
  const h = await bridge.health();
  if (unloading) {
    return;
  }
  toast('宿主已连接 · ' + h.version, 'success');
  try {
    const r = await bridge.invoke('connection.load');
    if (r.connection && !connectionEdited && !unloading) {
      for (const id of ['repo', 'token', 'password']) {
        $(id).value = r.connection[id];
      }
      maskPassword();
    }
  } catch (e) {
    if (!unloading) {
      toast(e.message || '读取已保存连接失败', 'danger');
    }
  }
}).catch(() => {
  if (!unloading) {
    toast('宿主路由连接失败，请检查扩展是否启用', 'danger');
  }
});

try {
  const theme = () => {
    const t = hana.theme.getSnapshot();
    document.documentElement.style.colorScheme = t?.appearance === 'dark' ? 'dark' : 'light';
  };
  theme();
  hana.theme.subscribe(theme);
} catch {
  // 宿主未提供主题 API 时忽略
}

updateButtons();
