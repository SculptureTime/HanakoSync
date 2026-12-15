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
let recoveryBlocked = false;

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
  $('sync').disabled = busy || recoveryBlocked;
  $('push').disabled = busy || recoveryBlocked || !pulled || !loaded;
  $('reveal').disabled = busy || !$('restore').options.length;
  $('auto-restore').disabled = busy || recoveryBlocked || !$('envelope').value.trim();
  $('restore-backup').disabled = busy || !$('backup-list').options.length;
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

// 冲突与变更确认弹窗：支持逐项选择保留本地/采用云端/跳过；纯覆盖模式仅展示准确差异清单，避免选项与执行不一致
function askPlanConfirmation({title, subtitle, counts, items, acceptLabel = '确认执行', readOnlyChoices = false}) {
  return new Promise((resolve) => {
    const backdrop = $('plan-backdrop');
    const listEl = $('plan-list');
    const decisions = {};
    for (const item of items) {
      decisions[item.id] = item.defaultChoice || 'local';
    }

    $('plan-title').textContent = title;
    $('plan-subtitle').textContent = subtitle;
    $('kpi-add').textContent = String(counts?.added || 0);
    $('kpi-mod').textContent = String(counts?.modified || 0);
    $('kpi-del').textContent = String(counts?.deleted || 0);
    $('kpi-conf').textContent = String(counts?.conflicts || 0);
    $('plan-accept').textContent = acceptLabel;
    $('plan-all-local').hidden = readOnlyChoices;
    $('plan-all-remote').hidden = readOnlyChoices;

    function updateCounter() {
      if (readOnlyChoices) {
        $('plan-counter').textContent = '共 ' + items.length + ' 项变更将按所选覆盖模式执行';
        return;
      }
      let localCount = 0;
      let remoteCount = 0;
      let skipCount = 0;
      for (const val of Object.values(decisions)) {
        if (val === 'local') {
          localCount++;
        } else if (val === 'remote') {
          remoteCount++;
        } else {
          skipCount++;
        }
      }
      $('plan-counter').textContent = '当前选择：本地 ' + localCount + ' 项，云端 ' + remoteCount + ' 项，跳过 ' + skipCount + ' 项';
    }

    function renderList() {
      listEl.replaceChildren();
      if (items.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'note';
        empty.textContent = '未发现配置差异。';
        listEl.append(empty);
        updateCounter();
        return;
      }
      for (const item of items) {
        const card = document.createElement('div');
        card.className = 'plan-item';
        const head = document.createElement('div');
        head.className = 'plan-item-head';
        const titleSpan = document.createElement('span');
        titleSpan.textContent = item.title;
        const detailSpan = document.createElement('span');
        detailSpan.className = 'note';
        detailSpan.textContent = item.detail;
        head.append(titleSpan, detailSpan);

        const cols = document.createElement('div');
        cols.className = 'plan-item-cols';
        const colL = document.createElement('div');
        colL.textContent = '本地：' + item.localSummary;
        const colR = document.createElement('div');
        colR.textContent = '云端：' + item.remoteSummary;
        cols.append(colL, colR);

        card.append(head, cols);
        if (!readOnlyChoices) {
          const choices = document.createElement('div');
          choices.className = 'plan-choices';
          for (const [val, label] of [['local', '保留本地'], ['remote', '采用云端'], ['skip', '跳过']]) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = label;
            btn.dataset.active = decisions[item.id] === val ? 'true' : 'false';
            btn.onclick = () => {
              decisions[item.id] = val;
              renderList();
            };
            choices.append(btn);
          }
          card.append(choices);
        }
        listEl.append(card);
      }
      updateCounter();
    }

    function close(accepted) {
      backdrop.hidden = true;
      $('plan-all-local').onclick = null;
      $('plan-all-remote').onclick = null;
      $('plan-cancel').onclick = null;
      $('plan-accept').onclick = null;
      resolve(accepted ? {accepted: true, decisions} : {accepted: false, decisions: {}});
    }

    $('plan-all-local').onclick = () => {
      for (const item of items) {
        decisions[item.id] = 'local';
      }
      renderList();
    };
    $('plan-all-remote').onclick = () => {
      for (const item of items) {
        decisions[item.id] = 'remote';
      }
      renderList();
    };
    $('plan-cancel').onclick = () => close(false);
    $('plan-accept').onclick = () => close(true);

    renderList();
    backdrop.hidden = false;
  });
}

async function refreshBackupsList() {
  const r = await req('backups.list');
  $('backup-list').replaceChildren(...(r.backups || []).map((b) => new Option(b.createdAt + ' · ' + b.reason + '（' + b.fileCount + ' 文件）', b.id)));
  updateButtons();
}

const operationLabels = {
  list: '正在刷新本地数据（会话仅统计）', sync: '正在处理双向同步', pull: '正在拉取并比较',
  push: '正在处理上传', export: '正在生成加密备份', inspect: '正在检查密文',
  'auto-restore': '正在处理恢复', diagnostics: '正在运行自检',
  'probe-runtime': '正在运行脚本探测', 'probe-resources': '正在验证 ResourceIO',
};
function bind(id, f) {
  $(id).onclick = async () => {
    if (busy) {
      return;
    }
    busy = true;
    const button = $(id);
    const originalLabel = button.textContent;
    const started = Date.now();
    const label = operationLabels[id] || '正在处理：' + originalLabel;
    $('operation-text').textContent = label;
    $('operation-elapsed').textContent = '0 秒';
    $('operation-progress').hidden = false;
    if (id === 'list') {
      button.textContent = '正在读取…';
      $('refresh-state').textContent = '正在加载，请勿重复点击';
    }
    const clock = setInterval(() => {
      $('operation-elapsed').textContent = Math.floor((Date.now() - started) / 1000) + ' 秒';
    }, 1000);
    let succeeded = false;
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
        succeeded = true;
      }
    } catch (e) {
      toast(e.message || '操作失败', 'danger');
    } finally {
      clearInterval(clock);
      $('operation-progress').hidden = true;
      if (id === 'list') {
        button.textContent = originalLabel;
        $('refresh-state').textContent = succeeded ? '已刷新 · ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒' : '刷新失败，原数据保留';
      }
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
  const domains = selectedDomains();
  if (domains.length === 0) {
    throw Error('请至少勾选一个同步数据域');
  }
  const selected = new Set(keys());
  const r = await req('list', {domains});
  const host = r.host || {};
  const layers = host.layers || {};
  const sdkText = host.sdkSyncAvailable ? 'SDK 可用' : 'SDK 不可用';
  const resText = layers.resourceIo?.available ? 'ResourceIO 可用' : 'ResourceIO 不可用';
  const rtText = host.runtimeAvailable
    ? '受管脚本可用'
    : ('受管脚本：' + (layers.runtime?.state || '未就绪'));
  const fsText = layers.nodeFs?.hostHomeWritable
    ? 'Node FS 可读写'
    : (layers.nodeFs?.kind === 'access_denied' ? 'Node FS 沙箱隔离（正常）' : 'Node FS 不可用');
  const ps = r.snapshot.providerStats;
  const statsLine = ps
    ? '\n供应商/模型统计：已配置供应商 ' + ps.configuredProviders + '（已启用 ' + ps.enabledProviders + ' / 当前可用 ' + ps.availableProviders + '） · 已配置模型 ' + ps.configuredModels + '（当前可用 ' + ps.availableModels + '） · SDK 独有模型 ' + (ps.sdkOnlyModels ?? 0) + '（仅展示统计，不写回） · 来源 ' + ps.sourceMode
    : '';
  const agentStatsLine = r.snapshot.agentStats ? '\n助手目录候选 ' + r.snapshot.agentStats.directoryCandidates + ' · 已确认同步 ' + r.snapshot.agentStats.selected + ' · 未确认排除 ' + r.snapshot.agentStats.unconfirmed : '';
  const homeLine = '\n真实数据目录：' + (r.snapshot.dataHome?.path || host.hostHome || '未定位') + '（' + (r.snapshot.dataHome?.source || host.source || 'unknown') + '）';
  const sessionStats = r.snapshot.sessionStats;
  const sessionLine = sessionStats?.listOnly ? '\n聊天记录：' + (sessionStats.listStatus === 'complete' ? sessionStats.count + ' 个会话（仅列表统计，同步时读取正文）' : '列表读取未完整（' + sessionStats.listStatus + '），当前 ' + sessionStats.count + ' 个') : '';
  const domainStatusLine = r.snapshot.domainStatus
    ? '\n采集完整度：' + Object.entries(r.snapshot.domainStatus).map(([k, v]) => k + '=' + (k === 'sessions' && sessionStats?.listOnly && sessionStats.listStatus === 'complete' ? '列表已读取' : v)).join(' · ')
    : '';
  const capSummary = host.domainCapabilities
    ? '\n分域能力与生效：' + Object.entries(host.domainCapabilities).map(([k, v]) => k + '(' + (v.read ? '读' : '-') + '/' + (v.write ? '写' : '仅备份') + ':' + (v.effectMode || '-') + ')').join(' · ')
    : '';
  $('local-summary').textContent = formatDomains(r.snapshot.domains)
    + statsLine + agentStatsLine + homeLine
    + '\n运行通道：' + sdkText + ' · ' + resText + ' · ' + rtText + ' · ' + fsText
    + sessionLine + domainStatusLine + capSummary;
  $('providers').replaceChildren(...r.snapshot.providers.map((p) => {
    const l = document.createElement('label');
    const i = document.createElement('input');
    const isOAuth = p.isOAuth === true || /oauth|codex/i.test(p.id);
    i.type = 'checkbox';
    i.value = p.id;
    i.disabled = isOAuth;
    i.checked = !isOAuth && selected.has(p.id);
    l.append(i, document.createTextNode(' ' + p.id + '（' + p.models.length + ' 个模型 / ' + (p.paramCount || 0) + ' 项参数' + (isOAuth ? ' · OAuth 自动跳过 Key' : '') + '）'));
    return l;
  }));
  loaded = true;
  toast('已读取本地数据与宿主兼容性信息', 'success');
});

bind('export', async () => {
  if (!loaded) {
    throw Error('请先刷新本地数据');
  }
  const domains = selectedDomains();
  if (domains.length === 0) {
    throw Error('请至少勾选一个同步数据域');
  }
  const epoch = visibilityEpoch;
  const r = await req('export', {password: inputs().password, includeKeys: keys(), domains});
  if (epoch !== visibilityEpoch) {
    return;
  }
  $('envelope').value = r.envelope;
  show(r.snapshot);
  toast('加密快照已生成，可以复制密文保存', 'success');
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
  if (domains.length === 0) {
    throw Error('请至少勾选一个恢复数据域');
  }
  const mode = $('restore-mode').value;
  const mergePriority = $('restore-priority').value;
  const preview = await req('restore.preview', {
    envelope,
    password: inputs().password,
    repo: inputs().repo,
    domains,
    includeKeys: true,
    mode,
    mergePriority,
  });
  if (!preview.hostCompatible && mode !== 'local') {
    throw Error(preview.hostReason || '当前宿主版本不支持自动写回，请使用下方手动查看兜底');
  }
  let modeLabel = '1. 以云端为准（覆盖本地）';
  if (mode === 'local') {
    modeLabel = '2. 以本地为准（不修改宿主）';
  } else if (mode === 'merge') {
    modeLabel = '3. 合并云端与本地（' + (mergePriority === 'manual' ? '手动确认' : mergePriority === 'local' ? '以本地为主' : '以云端为主') + '）';
  }
  const choice = await askPlanConfirmation({
    title: '恢复变更确认',
    subtitle: '恢复方式：' + modeLabel + '；确认后将创建加密回滚备份并执行事务恢复。',
    counts: preview.counts,
    items: preview.items,
    acceptLabel: '确认恢复',
    readOnlyChoices: Boolean(preview.readOnlyChoices),
  });
  if (!choice.accepted) {
    toast('已取消恢复');
    return;
  }
  const r = await req('restore.commit', {planId: preview.planId, decisions: choice.decisions});
  const rep = r.report;
  const lines = ['恢复方式：' + modeLabel];
  if (r.mode === 'local') {
    lines.push('已保留本地数据，未对宿主目录执行写回。');
  } else if (rep.noChanges) {
    lines.push('本地与合并结果完全一致，未执行文件写入。');
  } else {
    lines.push('写入 ' + rep.filesWritten.length + ' 个文件，删除 ' + (rep.filesDeleted?.length || 0) + ' 个文件');
    if (rep.backupId) {
      lines.push('已生成加密回滚备份：' + rep.backupId);
    }
    if (rep.restartRecommended) {
      lines.push('提示：已更新模型或全局设置，建议重启宿主使配置生效。');
    }
  }
  show(r.snapshot, [], null, lines.join('\n'));
  await refreshBackupsList().catch(() => {});
  toast(r.mode === 'local' ? '已按「以本地为准」保留本地数据' : rep.noChanges ? '无差异，无需写入宿主' : '恢复完成' + (rep.restartRecommended ? '，建议重启宿主' : ''), 'success');
});

bind('sync', async () => {
  const domains = selectedDomains();
  if (domains.length === 0) {
    throw Error('请至少勾选一个同步数据域');
  }
  const strategy = $('strategy').value;
  const epoch = visibilityEpoch;
  toast('正在拉取并生成双向同步预览…');
  const preview = await req('sync.preview', {...inputs(), includeKeys: keys(), domains, strategy, restoreKeys: true});
  if (epoch !== visibilityEpoch) {
    return;
  }
  if (preview.localWriteNeeded && !preview.hostCompatible) {
    throw Error(preview.hostReason || '当前宿主不兼容自动写回');
  }
  const choice = await askPlanConfirmation({
    title: '同步冲突确认',
    subtitle: '发现 ' + preview.items.length + ' 项差异（其中冲突 ' + preview.counts.conflicts + ' 项）。确认后才执行写回与上传。',
    counts: preview.counts,
    items: preview.items,
    acceptLabel: '确认执行同步',
  });
  if (!choice.accepted) {
    toast('已取消同步，未修改任何数据');
    return;
  }
  toast('正在执行事务写回与远端同步…');
  const r = await req('sync.commit', {planId: preview.planId, decisions: choice.decisions});
  if (epoch !== visibilityEpoch) {
    return;
  }
  remote = r.sha;
  pulled = true;
  if (r.envelope) {
    $('envelope').value = r.envelope;
  }
  const notes = [
    '双向同步完成（策略：' + r.merge.strategy + '，冲突：' + r.merge.conflicts.length + '）',
    '写回本地：' + (r.merge.localWriteNeeded ? '已写入 ' + (r.restoreReport?.filesWritten?.length || 0) + ' 个文件' : '本地已是最新'),
    '更新远端：' + (r.merge.remoteWriteNeeded ? '已上传并校验新快照' : '远端已是最新'),
  ];
  show(r.snapshot, r.diff || [], r.domainDiff, notes.join('\n'));
  await refreshBackupsList().catch(() => {});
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
  toast(r.exists ? '已拉取，可点击「预览并恢复到宿主」或「自动双向同步」' : '仓库无快照，可以首次上传或双向同步', 'success');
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
  const domains = selectedDomains();
  if (domains.length === 0) {
    throw Error('请至少勾选一个同步数据域');
  }
  const expectedSha = remote;
  toast('正在生成强制上传差异预览…');
  const preview = await req('push.preview', {...inputs(), expectedSha, includeKeys: keys(), domains});
  const blockedNote = preview.blockedDomains?.length > 0
    ? '（已阻止 ' + preview.blockedDomains.map((b) => b.domain).join(', ') + ' 覆盖）'
    : '';
  const choice = await askPlanConfirmation({
    title: remote === null ? '首次上传加密快照确认' : '强制覆盖上传差异确认',
    subtitle: '仅已勾选且完整读取的数据域（' + preview.appliedDomains.join(', ') + '）会覆盖远端，未勾选域保留远端原样' + blockedNote,
    counts: preview.counts,
    items: preview.items,
    acceptLabel: '确认上传',
    readOnlyChoices: true,
  });
  if (!choice.accepted) {
    toast('已取消上传');
    return;
  }
  invalidate();
  toast('正在上传加密快照…');
  await req('push.commit', {planId: preview.planId});
  toast('上传成功，请重新拉取确认', 'success');
});

bind('refresh-backups', async () => {
  await refreshBackupsList();
  toast('已刷新历史加密备份列表', 'success');
});

bind('restore-backup', async () => {
  const backupId = $('backup-list').value;
  if (!backupId) {
    throw Error('请先选择历史备份版本');
  }
  const approved = await feedback.ask({
    title: '恢复到历史备份',
    message: '确认将宿主配置回滚到加密备份版本 ' + backupId + '？回滚前仍会自动保存当前状态。',
    acceptLabel: '确认回滚',
  });
  if (!approved) {
    toast('已取消回滚');
    return;
  }
  const r = await req('backups.restore', {backupId, confirm: true});
  await refreshBackupsList().catch(() => {});
  toast('已回滚 ' + r.result.filesRestored.length + ' 个文件，建议重启宿主', 'success');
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
  const d = r.diagnostics;
  const rtState = d.runtime?.state || 'unknown';
  const summaryLines = [
    '受管脚本运行时：' + rtState + '（' + (d.runtime?.reason || '未知') + '）',
    '宿主数据目录：' + (d.host?.hostHome || '未知'),
    '数据域恢复方式：供应商/模型 RESTART_REQUIRED · 助手 RESTART_REQUIRED · 全局设置 OFFLINE_REQUIRED · Skills LIVE · 扩展/角色/聊天 UNSUPPORTED',
    '',
    JSON.stringify(d, null, 2),
  ];
  $('diagnostic-result').textContent = summaryLines.join('\n');
  const failed = Object.values(d.checks).some((x) => !x.ok);
  toast(failed ? '自检完成：部分宿主接口失败，请查看具体检查项' : '自检完成：未读取凭据、未联网', failed ? 'danger' : 'success');
});

bind('probe-runtime', async () => {
  const probeDir = $('probe-dir').value.trim() || null;
  const r = await req('runtime.probe', {probeDir});
  $('diagnostic-result').textContent = JSON.stringify(r.probe, null, 2);
  toast(r.probe?.ok ? '受管脚本探测通过（' + r.probe.passed + '/' + r.probe.total + '，数据目录：' + (r.probe.dataHome?.path || '未知') + '）' : '受管脚本探测未完全通过，请查看详情', r.probe?.ok ? 'success' : 'danger');
});

bind('probe-resources', async () => {
  const testDir = $('probe-dir').value.trim();
  const r = await req('probe.resources', {testDir});
  $('diagnostic-result').textContent = JSON.stringify(r.probe, null, 2);
  const ok = Boolean(r.probe.resourcesAvailable && r.probe.dataDirProbe?.ok);
  toast(ok ? 'ResourceIO 模拟文件验证通过（不代表真实配置可写）' : 'ResourceIO 验证未完全通过，请查看详情', ok ? 'success' : 'danger');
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
      try {
        const vr = await bridge.invoke('sync.verifyRestart', {repo: r.connection.repo});
        if (vr.pending && !vr.verified && !unloading) {
          toast(vr.message || '上次写入的配置尚未在宿主生效，建议重启宿主', 'info');
        }
      } catch {
        // 忽略启动期重启验证异常
      }
    }
  } catch (e) {
    if (!unloading) {
      toast(e.message || '读取已保存连接失败', 'danger');
    }
  }
  try {
    const j = await bridge.invoke('journal.status');
    if (j.needsRecovery && !unloading) {
      recoveryBlocked = true;
      updateButtons();
      toast('检测到上次未完成的同步/恢复事务，已暂停修改操作；请在「历史加密备份」中检查或回滚', 'danger');
    }
  } catch {
    // 忽略自检异常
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
