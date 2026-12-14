import {randomUUID} from 'node:crypto';
import {assertNotSealedContent,isSealedCredentialContent} from './host/adapter.js';

const RESOURCE_METHODS = ['stat', 'read', 'list', 'write', 'writeExpectedVersion', 'mkdir', 'delete'];
// 严禁探测模块触碰真实宿主配置、凭据、封存文件或权限账本
const BLOCKED_PROBE_PATTERNS = [/(^|[\\/])\.hanako([\\/]|$)/i, /(^|[\\/])(auth|provider-catalog|models|permission-ledger|approval-audit)\.json$/i, /(^|[\\/])added-models\.yaml$/i, /(^|[\\/])security([\\/]|$)/i, /(^|[\\/])session-manifest\.db/i];

function describeShape(val) {
  if (val === null) {
    return {type: 'null'};
  }
  if (val === undefined) {
    return {type: 'undefined'};
  }
  if (Array.isArray(val)) {
    return {type: 'array', length: val.length};
  }
  if (typeof val === 'object') {
    return {type: 'object', keys: Object.keys(val).sort()};
  }
  return {type: typeof val};
}

function extractTextContent(readResult) {
  if (typeof readResult === 'string') {
    return readResult;
  }
  if (Buffer.isBuffer(readResult) || readResult instanceof Uint8Array) {
    return Buffer.from(readResult).toString('utf8');
  }
  if (readResult && typeof readResult === 'object') {
    if (typeof readResult.content === 'string') {
      return readResult.content;
    }
    if (typeof readResult.text === 'string') {
      return readResult.text;
    }
    if (typeof readResult.data === 'string') {
      return readResult.data;
    }
    if (Buffer.isBuffer(readResult.bytes) || readResult.bytes instanceof Uint8Array) {
      return Buffer.from(readResult.bytes).toString('utf8');
    }
  }
  return null;
}

function sanitizeErrorCode(e) {
  const code = typeof e?.code === 'string' && /^[A-Za-z0-9_.:/-]{1,80}$/.test(e.code) ? e.code : '';
  const msg = typeof e?.message === 'string' ? e.message : '';
  if (code) {
    return code;
  }
  if (/resource_access_denied|denied|permission|forbidden|拒绝|未授权/i.test(msg)) {
    return 'RESOURCE_ACCESS_DENIED';
  }
  if (/version|conflict|etag|mismatch|stale/i.test(msg)) {
    return 'VERSION_MISMATCH';
  }
  return 'RESOURCE_ERROR';
}

function isBlockedTargetPath(targetPath) {
  return typeof targetPath === 'string' && BLOCKED_PROBE_PATTERNS.some((re) => re.test(targetPath));
}

// 最小化 ResourceIO 能力验证（仅操作 dataDir 内或用户指定的独立测试目录，绝不触碰真实宿主配置）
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
    const cleanDir = testDir.trim();
    if (isBlockedTargetPath(cleanDir)) {
      report.externalDirProbe = {
        ok: false,
        blocked: true,
        errorCode: 'PROTECTED_HOST_PATH_BLOCKED',
        message: '已拒绝访问受保护宿主路径，请仅指定独立空白测试目录',
      };
    } else {
      const sep = cleanDir.endsWith('/') || cleanDir.endsWith('\\') ? '' : '/';
      report.externalDirProbe = await probeDirectory(resources, cleanDir + sep + probeId, true);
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
  const yamlPayload = 'name: 花子同步测试\nenabled: true\n';
  const sealedPayload = 'HANA-SECRET-1.simulated-sealed-payload-do-not-overwrite';

  try {
    if (typeof resources.mkdir === 'function') {
      await resources.mkdir(dirRef).catch(() => {});
    }

    // 1. JSON + UTF-8 中文写入与回读一致性
    const writeRes = await resources.write(jsonRef, jsonPayload);
    result.shapes.write = describeShape(writeRes);
    const readRes = await resources.read(jsonRef);
    result.shapes.read = describeShape(readRes);
    const readText = extractTextContent(readRes);
    result.checks.jsonUtf8Roundtrip = {ok: readText === jsonPayload};

    // 2. YAML 写入与回读一致性
    await resources.write(yamlRef, yamlPayload);
    const yamlRead = extractTextContent(await resources.read(yamlRef));
    result.checks.yamlUtf8Roundtrip = {ok: yamlRead === yamlPayload};

    // 3. stat 与 list 返回结构
    if (typeof resources.stat === 'function') {
      const statRes = await resources.stat(jsonRef);
      result.shapes.stat = describeShape(statRes);
      result.checks.stat = {ok: statRes !== null && statRes !== undefined};
    }
    if (typeof resources.list === 'function') {
      const listRes = await resources.list(dirRef);
      result.shapes.list = describeShape(listRes);
      result.checks.list = {ok: listRes !== null && listRes !== undefined};
    }

    // 4. writeExpectedVersion 版本不匹配拒绝测试
    if (typeof resources.writeExpectedVersion === 'function') {
      let rejected = false;
      let errCode = null;
      try {
        await resources.writeExpectedVersion(jsonRef, '{"conflict":true}', {sha256: '0000000000000000000000000000000000000000000000000000000000000000', mtimeMs: 1});
      } catch (e) {
        rejected = true;
        errCode = sanitizeErrorCode(e);
      }
      result.checks.versionMismatchRejected = {ok: rejected, errorCode: errCode};
    } else {
      result.checks.versionMismatchRejected = {ok: false, unsupported: true};
    }

    // 5. 模拟封存文件安全闸测试（必须被 HanakoSync 自身安全检查拒绝覆盖）
    await resources.write(sealedRef, sealedPayload);
    const sealedRead = extractTextContent(await resources.read(sealedRef));
    let guardBlocked = false;
    try {
      assertNotSealedContent(sealedRead, 'sealed-sim.json');
    } catch {
      guardBlocked = true;
    }
    result.checks.sealedFileGuard = {ok: isSealedCredentialContent(sealedRead) && guardBlocked};
    result.ok = Object.values(result.checks).every((c) => c.ok === true);
  } catch (e) {
    result.ok = false;
    result.errorCode = sanitizeErrorCode(e);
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
