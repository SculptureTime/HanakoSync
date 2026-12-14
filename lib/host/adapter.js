import {createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';
import {lstat,mkdir,readdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {dirname,join,resolve,sep} from 'node:path';
import {gunzipSync,gzipSync} from 'node:zlib';

export const SYNC_DOMAINS = ['providers', 'agents', 'roles', 'settings', 'skills', 'extensions', 'sessions'];
export const DEFAULT_SELECTED_DOMAINS = ['providers', 'agents', 'roles', 'settings', 'extensions'];
export const DOMAIN_STATUSES = ['complete', 'excluded', 'partial', 'failed', 'unsupported'];
export const TX_STATES = {
  PREPARED: 'PREPARED',
  LOCAL_APPLIED: 'LOCAL_APPLIED',
  REMOTE_COMMITTED: 'REMOTE_COMMITTED',
  VERIFIED: 'VERIFIED',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  ROLLED_BACK: 'ROLLED_BACK',
  RECOVERY_REQUIRED: 'RECOVERY_REQUIRED',
};

const BACKUP_AAD = Buffer.from('hanako-sync:restore-backup:v1');
const MAX_BACKUPS = 5;
const MODEL_SPEC_WHITELIST = new Set(['id', 'name', 'provider', 'api', 'baseUrl', 'contextWindow', 'maxTokens', 'reasoning', 'reasoningEffort', 'input', 'output', 'modalities', 'cost', 'compat', 'capabilities', 'tags', 'description', 'enabled', 'temperature', 'topP']);
const PROVIDER_EXTRA_WHITELIST = new Set(['name', 'displayName', 'enabled', 'region', 'apiVersion', 'timeoutMs', 'compat', 'defaultModel', 'modelsUrl']);
const SECRET_KEY_PATTERN = /(oauth|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|cookie|account[_-]?id|private[_-]?key|client[_-]?secret|secret|password|passwd|credential|authorization|bearer)/i;
const FORBIDDEN_FILE_PATTERNS = [/(^|\/)(auth|oauth|credentials?|secrets?|tokens?|session-token)\.(json|yaml|yml)$/i, /\.(key|pem|p12|pfx|crt|cer|sqlite|db|bin|exe|dll|so|dylib|zip|tar|gz|png|jpg|jpeg|webp|gif|mp4|mp3|wav|pdf)$/i, /(^|\/)connection\.(vault\.json|key)$/i, /(^|\/)sync-base\.(vault\.json|key)$/i, /(^|\/)sync-journal\.json$/i];

// 校验相对路径，防止路径穿越和非法字符
export function normalizeRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.length > 512 || /[\0\r\n]/.test(relPath)) {
    return null;
  }
  const unified = relPath.replaceAll('\\', '/').replace(/^\/+/, '');
  const parts = unified.split('/');
  if (!parts.length || parts.some((p) => !p || p === '.' || p === '..' || p.includes(':'))) {
    return null;
  }
  return parts.join('/');
}

export function isForbiddenFile(relPath) {
  return FORBIDDEN_FILE_PATTERNS.some((re) => re.test(relPath));
}

export function resolveInside(rootDir, relPath) {
  const safe = normalizeRelPath(relPath);
  if (!safe) {
    throw new Error('非法的相对路径：' + String(relPath));
  }
  const base = resolve(rootDir);
  const full = resolve(base, safe);
  if (full !== base && !full.startsWith(base + sep)) {
    throw new Error('路径越界：' + safe);
  }
  return {safe, full};
}

export async function pathExists(targetPath) {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function atomicWriteText(fullPath, content, {mode} = {}) {
  await mkdir(dirname(fullPath), {recursive: true});
  const tmp = fullPath + '.' + randomUUID() + '.tmp';
  try {
    const opts = mode !== undefined ? {encoding: 'utf8', flag: 'wx', mode} : {encoding: 'utf8', flag: 'wx'};
    await writeFile(tmp, content, opts);
    await rename(tmp, fullPath);
  } finally {
    await rm(tmp, {force: true}).catch(() => {});
  }
}

// 按白名单过滤模型参数对象，不携带任何凭据或非白名单字段
export function sanitizeModelSpec(model) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) {
    return null;
  }
  const id = typeof model.id === 'string' && model.id.trim() ? model.id.trim() : '';
  if (!id || id.length > 512) {
    return null;
  }
  const out = {id};
  for (const [k, v] of Object.entries(model)) {
    if (k === 'id' || v === undefined || !MODEL_SPEC_WHITELIST.has(k)) {
      continue;
    }
    out[k] = sanitizeSafeValue(v);
  }
  return out;
}

// 按白名单过滤供应商非凭据扩展字段
export function sanitizeProviderExtra(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return out;
  }
  for (const [k, v] of Object.entries(raw)) {
    if (!PROVIDER_EXTRA_WHITELIST.has(k) || v === undefined) {
      continue;
    }
    out[k] = sanitizeSafeValue(v);
  }
  return out;
}

// 递归剥离敏感键，禁止 OAuth/Token/Cookie/密钥进入快照
export function sanitizeSafeValue(value, {keepApiKey = false} = {}) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSafeValue(item, {keepApiKey}));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(k)) {
      continue;
    }
    if (!keepApiKey && /^api[_-]?key$/i.test(k)) {
      continue;
    }
    out[k] = sanitizeSafeValue(v, {keepApiKey});
  }
  return out;
}

// 简易安全 YAML 键值校验与脱敏（拒绝无法解析的畸形 YAML，防止原始敏感内容直出）
export function parseAndSanitizeSimpleYaml(text) {
  if (typeof text !== 'string') {
    return null;
  }
  const lines = text.split(/\r?\n/);
  const kept = [];
  let validLines = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      kept.push(line);
      continue;
    }
    if (/^-\s+/.test(trimmed)) {
      if (SECRET_KEY_PATTERN.test(trimmed)) {
        continue;
      }
      kept.push(line);
      validLines++;
      continue;
    }
    const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) {
      return null;
    }
    const key = kv[1];
    if (SECRET_KEY_PATTERN.test(key) || /^api[_-]?key$/i.test(key)) {
      continue;
    }
    kept.push(line);
    validLines++;
  }
  if (lines.some((l) => l.trim() && !l.trim().startsWith('#')) && validLines === 0) {
    return null;
  }
  return kept.join('\n');
}

// 加密恢复前备份存储（AES-256-GCM + gzip，最多保留最近 5 份，不落盘明文凭据）
export function createEncryptedBackupStore(dataDir) {
  function paths() {
    if (typeof dataDir !== 'string' || !dataDir) {
      return null;
    }
    const dir = join(dataDir, 'restore-backups');
    return {dir, key: join(dir, 'backup.key')};
  }

  async function keyFor(keyPath, create) {
    let key;
    try {
      key = await readFile(keyPath);
    } catch (e) {
      if (e.code !== 'ENOENT' || !create) {
        throw e;
      }
      key = randomBytes(32);
      try {
        await writeFile(keyPath, key, {flag: 'wx', mode: 0o600});
      } catch (err) {
        key.fill(0);
        if (err.code !== 'EEXIST') {
          throw err;
        }
        key = await readFile(keyPath);
      }
    }
    if (key.length !== 32) {
      key.fill(0);
      throw new Error('Invalid backup key');
    }
    return key;
  }

  async function sealBackup(payload, key) {
    const compressed = gzipSync(Buffer.from(JSON.stringify(payload)));
    try {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(BACKUP_AAD);
      const data = Buffer.concat([cipher.update(compressed), cipher.final()]);
      return JSON.stringify({
        version: 1,
        encoding: 'gzip',
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64'),
      });
    } finally {
      compressed.fill(0);
    }
  }

  async function openBackup(raw, key) {
    const env = JSON.parse(raw);
    if (env.version !== 1) {
      throw new Error('不支持的备份版本');
    }
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
    decipher.setAAD(BACKUP_AAD);
    decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
    const dec = Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]);
    const plain = env.encoding === 'gzip' ? gunzipSync(dec) : dec;
    try {
      return JSON.parse(plain.toString('utf8'));
    } finally {
      dec.fill(0);
      if (plain !== dec) {
        plain.fill(0);
      }
    }
  }

  return {
    async create({hostHome, reason = 'restore', files}) {
      const p = paths();
      if (!p) {
        return null;
      }
      await mkdir(p.dir, {recursive: true});
      const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 6);
      const key = await keyFor(p.key, true);
      try {
        const meta = {id, createdAt: new Date().toISOString(), hostHome, reason, fileCount: Object.keys(files).length, filePaths: Object.keys(files).sort()};
        const sealed = await sealBackup({meta, files}, key);
        await atomicWriteText(join(p.dir, id + '.enc.json'), sealed, {mode: 0o600});
        await atomicWriteText(join(p.dir, id + '.meta.json'), JSON.stringify(meta, null, 2), {mode: 0o600});
        await this.prune();
        return meta;
      } finally {
        key.fill(0);
      }
    },
    async list() {
      const p = paths();
      if (!p || !(await pathExists(p.dir))) {
        return [];
      }
      const names = (await readdir(p.dir)).filter((n) => n.endsWith('.meta.json')).sort().reverse();
      const items = [];
      for (const name of names) {
        try {
          items.push(JSON.parse(await readFile(join(p.dir, name), 'utf8')));
        } catch {
          // 跳过损坏的元数据
        }
      }
      return items;
    },
    async load(id) {
      const p = paths();
      if (!p || !/^[A-Za-z0-9_-]{8,80}$/.test(id)) {
        throw new Error('无效的备份 ID');
      }
      const key = await keyFor(p.key, false);
      try {
        const raw = await readFile(join(p.dir, id + '.enc.json'), 'utf8');
        return await openBackup(raw, key);
      } finally {
        key.fill(0);
      }
    },
    async prune() {
      const p = paths();
      if (!p || !(await pathExists(p.dir))) {
        return;
      }
      const metas = (await readdir(p.dir)).filter((n) => n.endsWith('.meta.json')).sort();
      while (metas.length > MAX_BACKUPS) {
        const oldest = metas.shift();
        const baseId = oldest.replace(/\.meta\.json$/, '');
        await rm(join(p.dir, baseId + '.meta.json'), {force: true}).catch(() => {});
        await rm(join(p.dir, baseId + '.enc.json'), {force: true}).catch(() => {});
      }
    },
  };
}

// 脱敏事务日志存储（不记录任何明文凭据，支持崩溃/中断后识别未完成事务）
export function createSyncJournal(dataDir) {
  function journalPath() {
    if (typeof dataDir !== 'string' || !dataDir) {
      return null;
    }
    return join(dataDir, 'sync-journal.json');
  }

  return {
    async read() {
      const jp = journalPath();
      if (!jp || !(await pathExists(jp))) {
        return null;
      }
      try {
        return JSON.parse(await readFile(jp, 'utf8'));
      } catch {
        return null;
      }
    },
    async write(entry) {
      const jp = journalPath();
      if (!jp) {
        return entry;
      }
      const sanitized = {
        txId: entry.txId,
        type: entry.type,
        state: entry.state,
        startedAt: entry.startedAt,
        updatedAt: new Date().toISOString(),
        backupId: entry.backupId || null,
        hostHome: entry.hostHome || null,
        repo: entry.repo || null,
        expectedSha: entry.expectedSha ?? null,
        remoteSha: entry.remoteSha ?? null,
        modifiedFiles: Array.isArray(entry.modifiedFiles) ? entry.modifiedFiles : [],
        createdFiles: Array.isArray(entry.createdFiles) ? entry.createdFiles : [],
        deletedFiles: Array.isArray(entry.deletedFiles) ? entry.deletedFiles : [],
        error: typeof entry.error === 'string' ? entry.error.slice(0, 300) : null,
      };
      await atomicWriteText(jp, JSON.stringify(sanitized, null, 2), {mode: 0o600});
      return sanitized;
    },
    async checkRecovery() {
      const current = await this.read();
      if (!current) {
        return {needsRecovery: false, journal: null};
      }
      const terminal = new Set([TX_STATES.COMPLETED, TX_STATES.ROLLED_BACK, TX_STATES.FAILED]);
      if (!terminal.has(current.state)) {
        const flagged = await this.write({...current, state: TX_STATES.RECOVERY_REQUIRED, error: current.error || '检测到上次未完成的同步或恢复事务'});
        return {needsRecovery: true, journal: flagged};
      }
      return {needsRecovery: current.state === TX_STATES.RECOVERY_REQUIRED, journal: current};
    },
    async clear() {
      const jp = journalPath();
      if (!jp) {
        return;
      }
      await rm(jp, {force: true}).catch(() => {});
    },
  };
}

// 事务式批量写入宿主文件：执行前加密备份，任一步骤失败自动回滚所有已写/已删文件
export async function executeTransactionalWrite({
  hostHome,
  dataDir,
  operations,
  reason = 'restore',
  txId = randomUUID(),
  writeHook = null,
}) {
  const backupStore = createEncryptedBackupStore(dataDir);
  const journal = createSyncJournal(dataDir);
  const preState = {};
  const createdFiles = [];
  const modifiedFiles = [];
  const deletedFiles = [];

  for (const op of operations) {
    const {safe, full} = resolveInside(hostHome, op.relPath);
    if (isForbiddenFile(safe)) {
      throw new Error('拒绝写入受保护文件：' + safe);
    }
    if (await pathExists(full)) {
      const info = await lstat(full);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error('目标路径不是常规文件：' + safe);
      }
      preState[safe] = await readFile(full, 'utf8');
    } else {
      preState[safe] = null;
    }
  }

  const backupFiles = {};
  for (const [rel, val] of Object.entries(preState)) {
    if (val !== null) {
      backupFiles[rel] = val;
    }
  }
  const backupMeta = await backupStore.create({hostHome, reason, files: backupFiles});

  const tx = {
    txId,
    type: reason,
    state: TX_STATES.PREPARED,
    startedAt: new Date().toISOString(),
    backupId: backupMeta?.id || null,
    hostHome,
    modifiedFiles: [],
    createdFiles: [],
    deletedFiles: [],
    error: null,
  };
  await journal.write(tx);

  try {
    for (const op of operations) {
      const {safe, full} = resolveInside(hostHome, op.relPath);
      if (typeof writeHook === 'function') {
        await writeHook(op, safe);
      }
      if (op.action === 'delete') {
        if (await pathExists(full)) {
          await rm(full, {force: true});
          deletedFiles.push(safe);
        }
      } else {
        const existed = preState[safe] !== null;
        await atomicWriteText(full, op.content);
        if (existed) {
          modifiedFiles.push(safe);
        } else {
          createdFiles.push(safe);
        }
      }
      tx.modifiedFiles = [...modifiedFiles];
      tx.createdFiles = [...createdFiles];
      tx.deletedFiles = [...deletedFiles];
      await journal.write(tx);
    }

    // 验证所有写入结果存在且 JSON 文件格式有效
    for (const op of operations) {
      const {safe, full} = resolveInside(hostHome, op.relPath);
      if (op.action === 'delete') {
        if (await pathExists(full)) {
          throw new Error('删除验证失败：' + safe);
        }
      } else {
        const readBack = await readFile(full, 'utf8');
        if (readBack !== op.content) {
          throw new Error('写入一致性验证失败：' + safe);
        }
        if (safe.endsWith('.json')) {
          JSON.parse(readBack);
        }
      }
    }

    tx.state = TX_STATES.LOCAL_APPLIED;
    await journal.write(tx);
    return {txId, backupId: backupMeta?.id || null, modifiedFiles, createdFiles, deletedFiles};
  } catch (err) {
    // 任意步骤失败，自动回滚全部已变更文件
    for (const safe of [...createdFiles].reverse()) {
      const {full} = resolveInside(hostHome, safe);
      await rm(full, {force: true}).catch(() => {});
    }
    for (const safe of [...modifiedFiles, ...deletedFiles].reverse()) {
      const orig = preState[safe];
      if (typeof orig === 'string') {
        const {full} = resolveInside(hostHome, safe);
        await atomicWriteText(full, orig).catch(() => {});
      }
    }
    tx.state = TX_STATES.ROLLED_BACK;
    tx.error = err?.message || '事务写入失败并已回滚';
    await journal.write(tx);
    const wrapped = new Error('恢复过程失败，已自动回滚全部变更：' + (err?.message || '未知错误'));
    wrapped.rolledBack = true;
    wrapped.backupId = backupMeta?.id || null;
    throw wrapped;
  }
}
