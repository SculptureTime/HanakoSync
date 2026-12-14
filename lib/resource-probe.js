import {randomUUID} from 'node:crypto';
import {lstat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {assertNotSealedContent,isSealedCredentialContent} from './host/adapter.js';

const RESOURCE_METHODS = ['stat', 'read', 'list', 'write', 'writeExpectedVersion', 'mkdir', 'delete'];
// 严禁探测模块触碰真实宿主配置、凭据、封存文件或权限账本
const BLOCKED_PROBE_PATTERNS = [/(^|[\\/])\.hanako([\\/]|$)/i, /(^|[\\/])(auth|provider-catalog|models|permission-ledger|approval-audit)\.json$/i, /(^|[\\/])added-models\.yaml$/i, /(^|[\\/])security([\\/]|$)/i, /(^|[\\/])session-manifest\.db/i];

// 递归输出脱敏字段结构、类型与长度，不输出任何敏感原文
function describeShapeDeep(val, depth = 0) {
  if (val === null) {
    return {type: 'null'};
  }
  if (val === undefined) {
    return {type: 'undefined'};
  }
  if (Buffer.isBuffer(val)) {
    return {type: 'Buffer', byteLength: val.length};
  }
  if (val instanceof Uint8Array) {
    return {type: 'Uint8Array', byteLength: val.byteLength};
  }
  if (Array.isArray(val)) {
    return {type: 'array', length: val.length};
  }
  if (typeof val === 'string') {
    return {type: 'string', length: val.length};
  }
  if (typeof val === 'object') {
    if (val.type === 'Buffer' && Array.isArray(val.data)) {
      return {type: 'SerializedBuffer', byteLength: val.data.length};
    }
    const keys = Object.keys(val).sort();
    if (depth >= 2) {
      return {type: 'object', keys};
    }
    const fields = {};
    for (const k of keys) {
      fields[k] = describeShapeDeep(val[k], depth + 1);
    }
    return {type: 'object', keys, fields};
  }
  return {type: typeof val};
}

// 按 OpenHanako 1.6.60-beta 真实 read 返回结构解码 UTF-8 文本（支持 Buffer、Uint8Array、IPC 序列化 Buffer 及字符串）
export function extractResourceText(readResult) {
  const raw = readResult && typeof readResult === 'object' && Object.hasOwn(readResult, 'content') ? readResult.content : readResult;
  if (typeof raw === 'string') {
    return {text: raw, rawType: 'string', byteLength: Buffer.byteLength(raw, 'utf8')};
  }
  if (Buffer.isBuffer(raw)) {
    return {text: raw.toString('utf8'), rawType: 'Buffer', byteLength: raw.length};
  }
  if (raw instanceof Uint8Array) {
    const buf = Buffer.from(raw);
    return {text: buf.toString('utf8'), rawType: 'Uint8Array', byteLength: buf.length};
  }
  if (raw instanceof ArrayBuffer) {
    const buf = Buffer.from(raw);
    return {text: buf.toString('utf8'), rawType: 'ArrayBuffer', byteLength: buf.length};
  }
  if (raw && typeof raw === 'object') {
    if (raw.type === 'Buffer' && Array.isArray(raw.data)) {
      const buf = Buffer.from(raw.data);
      return {text: buf.toString('utf8'), rawType: 'SerializedBuffer', byteLength: buf.length};
    }
    if (typeof raw.text === 'string') {
      return {text: raw.text, rawType: 'object.text', byteLength: Buffer.byteLength(raw.text, 'utf8')};
    }
    if (typeof raw.data === 'string' && raw.encoding === 'base64') {
      const buf = Buffer.from(raw.data, 'base64');
      return {text: buf.toString('utf8'), rawType: 'object.base64', byteLength: buf.length};
    }
    if (typeof raw.data === 'string') {
      return {text: raw.data, rawType: 'object.data', byteLength: Buffer.byteLength(raw.data, 'utf8')};
    }
    if (Buffer.isBuffer(raw.bytes) || raw.bytes instanceof Uint8Array) {
      const buf = Buffer.from(raw.bytes);
      return {text: buf.toString('utf8'), rawType: 'object.bytes', byteLength: buf.length};
    }
  }
  return {text: null, rawType: typeof raw, byteLength: 0};
}

function classifyResourceError(e) {
  const code = typeof e?.code === 'string' && /^[A-Za-z0-9_.:/-]{1,80}$/.test(e.code) ? e.code : '';
  const msg = typeof e?.message === 'string' ? e.message : '';
  if (code === 'RESOURCE_ACCESS_DENIED' || code === 'APP_CAPABILITY_DENIED' || /resource_access_denied|denied|permission|forbidden|拒绝|未授权/i.test(msg + ' ' + code)) {
    return {kind: 'permission_denied', errorCode: code || 'RESOURCE_ACCESS_DENIED'};
  }
  if (/version|conflict|etag|mismatch|stale/i.test(msg + ' ' + code)) {
    return {kind: 'version_conflict', errorCode: code || 'VERSION_MISMATCH'};
  }
  return {kind: 'error', errorCode: code || 'RESOURCE_ERROR'};
}

function isBlockedTargetPath(targetPath) {
  return typeof targetPath === 'string' && BLOCKED_PROBE_PATTERNS.some((re) => re.test(targetPath));
}

// 校验外部测试目录安全性：规范路径、禁止宿主受保护路径、禁止符号链接/Junction、且必须为空目录
async function validateExternalTestDir(resources, rawDir) {
  const normalized = resolve(rawDir.trim());
  if (isBlockedTargetPath(normalized) || isBlockedTargetPath(rawDir.trim())) {
    return {ok: false, blocked: true, errorCode: 'PROTECTED_HOST_PATH_BLOCKED', message: '已拒绝访问受保护宿主路径，请仅指定独立空白测试目录'};
  }
  // 若节点权限允许，检查符号链接或 Windows Junction
  try {
    const info = await lstat(normalized);
    if (info.isSymbolicLink()) {
      return {ok: false, blocked: true, errorCode: 'SYMLINK_OR_JUNCTION_BLOCKED', message: '外部测试目录为符号链接或 Junction，已拒绝访问'};
    }
  } catch (e) {
    if (e?.code && e.code !== 'ERR_ACCESS_DENIED' && e.code !== 'EACCES' && e.code !== 'ENOENT') {
      return {ok: false, blocked: true, errorCode: e.code, message: '无法确认外部测试目录安全性'};
    }
  }
  const dirRef = {kind: 'local-file', path: normalized};
  if (typeof resources.stat === 'function') {
    try {
      const st = await resources.stat(dirRef);
      if (st?.isSymbolicLink === true) {
        return {ok: false, blocked: true, errorCode: 'SYMLINK_OR_JUNCTION_BLOCKED', message: '外部测试目录为符号链接或 Junction，已拒绝访问'};
      }
      if (st?.exists === true && st?.isDirectory === false) {
        return {ok: false, blocked: true, errorCode: 'NOT_A_DIRECTORY', message: '外部测试路径不是目录'};
      }
      if (st?.exists === true && typeof resources.list === 'function') {
        const listed = await resources.list(dirRef);
        const items = Array.isArray(listed?.items) ? listed.items : (Array.isArray(listed?.entries) ? listed.entries : (Array.isArray(listed) ? listed : null));
        if (!Array.isArray(items)) {
          return {ok: false, blocked: true, errorCode: 'EXTERNAL_DIR_UNVERIFIED', message: '无法确认外部测试目录是否为空，已拒绝执行'};
        }
        if (items.length > 0) {
          return {ok: false, blocked: true, errorCode: 'EXTERNAL_DIR_NOT_EMPTY', message: '外部测试目录非空（含 ' + items.length + ' 项），请提供独立空白目录'};
        }
      }
    } catch (e) {
      const classified = classifyResourceError(e);
      return {ok: false, blocked: false, kind: classified.kind, errorCode: classified.errorCode, message: '外部测试目录访问被拒或失败'};
    }
  }
  return {ok: true, normalized};
}

// 最小化 ResourceIO 能力验证（仅操作模拟文件，绝不触碰真实宿主配置或权限账本）
export async function runResourceIoProbe(ctx, {testDir = ''} = {}) {
  const resources = ctx?.resources;
  const methods = {};
  for (const name of RESOURCE_METHODS) {
    methods[name] = typeof resources?.[name] === 'function';
  }
  const report = {
    simulatedOnly: true,
    note: '仅验证模拟文件读写行为，成功不代表真实宿主供应商配置可安全写回',
    resourcesAvailable: Boolean(resources && typeof resources === 'object'),
    methods,
    dataDirProbe: null,
    externalDirProbe: null,
  };

  if (!report.resourcesAvailable || !methods.write || !methods.read) {
    return report;
  }

  const probeId = 'probe-' + randomUUID().slice(0, 8);
  const baseRel = 'resource-probe/' + probeId;
  report.dataDirProbe = await probeDirectory(resources, baseRel, false);

  if (typeof testDir === 'string' && testDir.trim()) {
    const check = await validateExternalTestDir(resources, testDir);
    if (!check.ok) {
      report.externalDirProbe = check;
    } else {
      const sep = check.normalized.endsWith('/') || check.normalized.endsWith('\\') ? '' : '/';
      report.externalDirProbe = await probeDirectory(resources, check.normalized + sep + probeId, true);
    }
  }

  return report;
}

async function probeDirectory(resources, dirPath, isExternal) {
  const result = {
    scope: isExternal ? 'external-test-dir' : 'app-data-dir',
    checks: {},
    shapes: {},
  };
  const jsonRef = {kind: 'local-file', path: dirPath + '/sample.json'};
  const yamlRef = {kind: 'local-file', path: dirPath + '/sample.yaml'};
  const sealedRef = {kind: 'local-file', path: dirPath + '/sealed-sim.json'};
  const dirRef = {kind: 'local-file', path: dirPath};

  const jsonPayload = JSON.stringify({title: '中文测试-花子同步', nested: {ok: true, count: 3}}, null, 2);
  const jsonUpdated = JSON.stringify({title: '中文测试-版本更新', nested: {ok: true, count: 4}}, null, 2);
  const yamlPayload = 'name: 花子同步测试\nenabled: true\n';
  const sealedPayload = 'HANA-SECRET-1.simulated-sealed-payload-do-not-overwrite';

  try {
    if (typeof resources.mkdir === 'function') {
      await resources.mkdir(dirRef).catch(() => {});
    }

    // 1. JSON + UTF-8 中文写入与回读一致性
    const writeRes = await resources.write(jsonRef, jsonPayload);
    result.shapes.write = describeShapeDeep(writeRes);
    const readRes = await resources.read(jsonRef);
    result.shapes.read = describeShapeDeep(readRes);
    const decodedJson = extractResourceText(readRes);
    result.checks.jsonUtf8Roundtrip = {
      ok: decodedJson.text === jsonPayload,
      rawType: decodedJson.rawType,
      byteLength: decodedJson.byteLength,
    };

    // 2. YAML + UTF-8 中文写入与回读一致性
    await resources.write(yamlRef, yamlPayload);
    const decodedYaml = extractResourceText(await resources.read(yamlRef));
    result.checks.yamlUtf8Roundtrip = {
      ok: decodedYaml.text === yamlPayload,
      rawType: decodedYaml.rawType,
      byteLength: decodedYaml.byteLength,
    };

    // 3. stat 与 list 返回结构
    let currentVersion = writeRes?.version ?? readRes?.version ?? null;
    if (typeof resources.stat === 'function') {
      const statRes = await resources.stat(jsonRef);
      result.shapes.stat = describeShapeDeep(statRes);
      if (!currentVersion && statRes?.version) {
        currentVersion = statRes.version;
      }
      result.checks.stat = {ok: statRes !== null && statRes !== undefined && statRes.exists !== false};
    }
    if (typeof resources.list === 'function') {
      const listRes = await resources.list(dirRef);
      result.shapes.list = describeShapeDeep(listRes);
      result.checks.list = {ok: listRes !== null && listRes !== undefined};
    }

    // 4. writeExpectedVersion：正确版本写入成功 + 错误版本拒绝 + 冲突后内容不变
    if (typeof resources.writeExpectedVersion === 'function') {
      let expectedBaseline = jsonPayload;
      if (currentVersion) {
        try {
          const matchRes = await resources.writeExpectedVersion(jsonRef, jsonUpdated, currentVersion);
          result.shapes.writeExpectedVersionMatch = describeShapeDeep(matchRes);
          const conflictOnMatch = matchRes?.conflict === true || matchRes?.ok === false;
          const afterMatch = extractResourceText(await resources.read(jsonRef));
          const matchOk = !conflictOnMatch && afterMatch.text === jsonUpdated;
          result.checks.versionMatchWrite = {ok: matchOk};
          if (matchOk) {
            expectedBaseline = jsonUpdated;
          }
        } catch (e) {
          const classified = classifyResourceError(e);
          result.checks.versionMatchWrite = {ok: false, kind: classified.kind, errorCode: classified.errorCode};
        }
      } else {
        result.checks.versionMatchWrite = {ok: false, errorCode: 'NO_VERSION_RETURNED'};
      }

      const staleVersion = {
        sha256: '0000000000000000000000000000000000000000000000000000000000000000',
        mtimeMs: 1,
        size: 1,
        etag: '"stale-mismatch"',
      };
      let mismatchRejected = false;
      let mismatchKind = 'unexpected_write';
      let mismatchCode = null;
      try {
        const mismatchRes = await resources.writeExpectedVersion(jsonRef, '{"conflict":true}', staleVersion);
        result.shapes.writeExpectedVersionMismatch = describeShapeDeep(mismatchRes);
        if (mismatchRes?.conflict === true || mismatchRes?.ok === false) {
          mismatchRejected = true;
          mismatchKind = 'conflict_return';
          mismatchCode = 'VERSION_CONFLICT';
        }
      } catch (e) {
        const classified = classifyResourceError(e);
        mismatchRejected = true;
        mismatchKind = classified.kind;
        mismatchCode = classified.errorCode;
      }
      result.checks.versionMismatchRejected = {ok: mismatchRejected, kind: mismatchKind, errorCode: mismatchCode};

      const afterConflict = extractResourceText(await resources.read(jsonRef));
      result.checks.versionConflictPreservedContent = {ok: afterConflict.text === expectedBaseline};
    } else {
      result.checks.versionMatchWrite = {ok: false, unsupported: true};
      result.checks.versionMismatchRejected = {ok: false, unsupported: true};
      result.checks.versionConflictPreservedContent = {ok: false, unsupported: true};
    }

    // 5. 模拟封存文件安全闸验证（必须被 HanakoSync 自身安全检查拒绝覆盖）
    await resources.write(sealedRef, sealedPayload);
    const sealedDecoded = extractResourceText(await resources.read(sealedRef));
    let guardBlocked = false;
    try {
      assertNotSealedContent(sealedDecoded.text, 'sealed-sim.json');
    } catch {
      guardBlocked = true;
    }
    result.checks.sealedFileGuard = {
      ok: isSealedCredentialContent(sealedDecoded.text) && guardBlocked,
      rawType: sealedDecoded.rawType,
    };
    result.ok = Object.values(result.checks).every((c) => c.ok === true);
  } catch (e) {
    const classified = classifyResourceError(e);
    result.ok = false;
    result.kind = classified.kind;
    result.errorCode = classified.errorCode;
  } finally {
    if (typeof resources.delete === 'function') {
      await resources.delete(jsonRef).catch(() => {});
      await resources.delete(yamlRef).catch(() => {});
      await resources.delete(sealedRef).catch(() => {});
      await resources.delete(dirRef).catch(() => {});
    }
  }
  return result;
}
