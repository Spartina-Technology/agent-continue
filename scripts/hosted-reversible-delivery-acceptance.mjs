import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TASK_ID_RE, readAuditReceipts } from '../bridge/mcp-security.mjs';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const DEFAULT_MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;

function sha256Hex(bufferOrText) {
  return createHash('sha256').update(bufferOrText).digest('hex').toLowerCase();
}

function isWithinDirectory(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function validateWorkspaceRoot(workspace) {
  const explicit = workspace !== undefined && workspace !== null;
  const candidate = explicit ? workspace : os.tmpdir();
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) {
    throw new Error('INVALID_WORKSPACE');
  }
  if (/[\u0000-\u001f\u007f\u2028\u2029]/u.test(candidate)) {
    throw new Error('INVALID_WORKSPACE');
  }
  if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(candidate)) {
    throw new Error('INVALID_WORKSPACE');
  }
  const st = fs.lstatSync(candidate);
  if (explicit && (st.isSymbolicLink() || !st.isDirectory())) {
    throw new Error('INVALID_WORKSPACE');
  }
  const canonical = fs.realpathSync.native(candidate);
  if (explicit && canonical !== path.resolve(candidate)) {
    throw new Error('INVALID_WORKSPACE');
  }
  if (canonical === path.parse(canonical).root || !fs.statSync(canonical).isDirectory()) {
    throw new Error('INVALID_WORKSPACE');
  }
  if (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(canonical)) {
    throw new Error('INVALID_WORKSPACE');
  }
  return canonical;
}

function validateSafeFilename(filename) {
  if (typeof filename !== 'string' || !filename || filename.length > 128) {
    throw new Error('INVALID_FILENAME');
  }
  if (filename === '.' || filename === '..' || filename.includes('/') || filename.includes('\\') ||
      filename.includes(':') || /[\u0000-\u001f\u007f]/.test(filename)) {
    throw new Error('INVALID_FILENAME');
  }
  return filename;
}

function sameInode(a, b) {
  if (a.ino !== b.ino || a.birthtimeNs !== b.birthtimeNs) return false;
  if (a.dev === b.dev) return true;
  // Some Windows Node 22 builds report dev=0n on path-based lstatSync while fstatSync reports the volume ID.
  return process.platform === 'win32' && (a.dev === 0n || b.dev === 0n);
}

function readRegularSingleLink(filePath, maxBytes = DEFAULT_MAX_ARTIFACT_BYTES) {
  const before = fs.lstatSync(filePath, { bigint: true });
  if (before.isSymbolicLink()) {
    throw Object.assign(new Error('symlink_target_refused'), { code: 'symlink_target_refused' });
  }
  if (!before.isFile()) {
    throw Object.assign(new Error('non_regular_target_refused'), { code: 'non_regular_target_refused' });
  }
  if (before.nlink !== 1n) {
    throw Object.assign(new Error('hardlink_target_refused'), { code: 'hardlink_target_refused' });
  }
  if (before.size > BigInt(maxBytes)) {
    throw Object.assign(new Error('artifact_too_large'), { code: 'artifact_too_large' });
  }
  if (fs.realpathSync.native(filePath) !== filePath) {
    throw Object.assign(new Error('unsafe_artifact_path'), { code: 'unsafe_artifact_path' });
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !sameInode(before, opened) ||
        (process.platform === 'win32' && opened.dev === 0n)) {
      throw Object.assign(new Error('unsafe_artifact_identity'), { code: 'unsafe_artifact_identity' });
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const n = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
    }
    if (length > maxBytes) {
      throw Object.assign(new Error('artifact_too_large'), { code: 'artifact_too_large' });
    }
    const after = fs.lstatSync(filePath, { bigint: true });
    if (after.isSymbolicLink() || !after.isFile() || after.nlink !== 1n || !sameInode(opened, after) ||
        after.size !== BigInt(length) || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
      throw Object.assign(new Error('artifact_changed_during_read'), { code: 'artifact_changed_during_read' });
    }
    return { bytes: buffer.subarray(0, length), stat: opened };
  } finally {
    fs.closeSync(fd);
  }
}

function matchesExpectedInode(stat, expectedInode) {
  if (!expectedInode || typeof expectedInode !== 'object') return true;
  try {
    const expIno = BigInt(expectedInode.ino);
    const expBirth = BigInt(expectedInode.birthtimeNs);
    const expDev = BigInt(expectedInode.dev);
    if (stat.ino !== expIno || stat.birthtimeNs !== expBirth) return false;
    if (stat.dev === expDev) return true;
    return process.platform === 'win32' && expDev === 0n && stat.dev !== 0n;
  } catch {
    return false;
  }
}

function pathExistsSync(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    return true;
  }
}

/**
 * Prepare a scoped, reversible create-only delivery specification without creating the target file yet.
 */
export function prepareReversibleDelivery(options = {}) {
  const workspace = validateWorkspaceRoot(options.workspace);
  const taskId = options.taskId ?? `ac-rev-task-${randomBytes(8).toString('hex')}`;
  if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) {
    throw new Error('INVALID_TASK_ID');
  }
  const idempotencyKey = options.idempotencyKey ?? `ac-rev-idem-${randomBytes(8).toString('hex')}`;
  if (typeof idempotencyKey !== 'string' || !TASK_ID_RE.test(idempotencyKey)) {
    throw new Error('INVALID_IDEMPOTENCY_KEY');
  }
  const filename = validateSafeFilename(options.filename ?? `ac-reversible-${randomBytes(6).toString('hex')}.txt`);
  const content = options.content ?? `AC_REVERSIBLE_DELIVERY_${randomBytes(16).toString('hex')}\n`;
  if (typeof content !== 'string') {
    throw new Error('INVALID_CONTENT');
  }
  const runDir = options.subdir === true ? fs.mkdtempSync(path.join(workspace, 'ac-reversible-')) : null;
  const artifactPath = path.join(runDir || workspace, filename);
  if (!isWithinDirectory(workspace, artifactPath)) {
    throw new Error('OUTSIDE_WORKSPACE');
  }
  if (pathExistsSync(artifactPath)) {
    throw new Error('TARGET_ALREADY_EXISTS');
  }
  const contentBytes = Buffer.from(content, 'utf8');
  const expectedBytes = contentBytes.length;
  const expectedSha256 = sha256Hex(contentBytes);
  return {
    ok: true,
    workspace,
    runDir,
    artifactPath,
    taskId,
    idempotencyKey,
    content,
    expectedBytes,
    expectedSha256,
    mode: 'create_only',
    request: Object.freeze({
      path: artifactPath,
      content,
      mode: 'create_only',
      taskId,
      idempotencyKey,
    }),
  };
}

/**
 * Verify independent on-disk readback (non-symlink regular file + SHA-256) and optional MCP readback / audit receipt.
 */
export function verifyIndependentReadback(delivery, options = {}) {
  const artifactPath = delivery?.artifactPath;
  const expectedSha256 = typeof delivery?.expectedSha256 === 'string' ? delivery.expectedSha256.toLowerCase() : '';
  if (typeof artifactPath !== 'string' || !path.isAbsolute(artifactPath) || !SHA256_HEX_RE.test(expectedSha256)) {
    throw new Error('INVALID_DELIVERY_DESCRIPTOR');
  }
  if (delivery?.workspace && !isWithinDirectory(delivery.workspace, artifactPath)) {
    throw new Error('OUTSIDE_WORKSPACE');
  }
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_ARTIFACT_BYTES;

  let diskMatched = false;
  let actualSha256 = null;
  let bytesRead = 0;
  let inodeSnapshot = null;
  let reason = '';
  try {
    const { bytes, stat } = readRegularSingleLink(artifactPath, maxBytes);
    bytesRead = bytes.length;
    actualSha256 = sha256Hex(bytes);
    const bytesMatch = delivery?.expectedBytes === undefined || bytes.length === delivery.expectedBytes;
    diskMatched = actualSha256 === expectedSha256 && bytesMatch;
    inodeSnapshot = {
      dev: stat.dev.toString(),
      ino: stat.ino.toString(),
      birthtimeNs: stat.birthtimeNs.toString(),
      size: Number(stat.size),
    };
    if (!diskMatched) reason = 'hash_mismatch';
  } catch (err) {
    reason = err?.code || 'artifact_unavailable';
  }

  let readbackMatched = true;
  if (options.readbackContent !== undefined) {
    readbackMatched = typeof options.readbackContent === 'string' &&
      sha256Hex(Buffer.from(options.readbackContent, 'utf8')) === expectedSha256;
    if (!readbackMatched && !reason) reason = 'readback_content_mismatch';
  } else if (options.readbackSha256 !== undefined) {
    readbackMatched = typeof options.readbackSha256 === 'string' &&
      options.readbackSha256.trim().toLowerCase() === expectedSha256;
    if (!readbackMatched && !reason) reason = 'readback_sha256_mismatch';
  }

  let auditMatched = null;
  let matchingReceipts = [];
  if (options.auditLogPath) {
    const receipts = readAuditReceipts({
      auditLogPath: options.auditLogPath,
      previousAuditLogPath: options.previousAuditLogPath,
      taskId: delivery?.taskId || '',
      idempotencyKey: delivery?.idempotencyKey || '',
      toolName: 'write_file',
      limit: 50,
    });
    matchingReceipts = receipts.filter(row =>
      row.tool === 'write_file' &&
      row.outcome === 'ok' &&
      row.artifactSha256 === expectedSha256 &&
      (!delivery?.taskId || row.taskId === delivery.taskId) &&
      (!delivery?.idempotencyKey || row.idempotencyKey === delivery.idempotencyKey));
    auditMatched = matchingReceipts.length === 1;
    if (!auditMatched && !reason) reason = 'audit_receipt_unconfirmed';
  } else if (options.requireAuditReceipt === true) {
    auditMatched = false;
    if (!reason) reason = 'audit_log_path_required';
  }

  const verified = Boolean(diskMatched && readbackMatched && (auditMatched === null ? true : auditMatched));
  return {
    ok: verified,
    verified,
    artifactPath,
    expectedSha256,
    actualSha256,
    bytesRead,
    diskMatched,
    readbackMatched,
    auditMatched,
    receiptCount: matchingReceipts.length,
    receipt: matchingReceipts[0] || null,
    inodeSnapshot,
    ...(verified ? {} : { reason: reason || 'readback_unverified' }),
  };
}

/**
 * Hash-guarded and inode-guarded cleanup: preserves user/IDE-modified artifacts and confirms zero residue on clean unlink.
 */
export function revertReversibleDelivery(delivery, options = {}) {
  const artifactPath = delivery?.artifactPath;
  const expectedSha256 = typeof delivery?.expectedSha256 === 'string' ? delivery.expectedSha256.toLowerCase() : '';
  if (typeof artifactPath !== 'string' || !path.isAbsolute(artifactPath) || !SHA256_HEX_RE.test(expectedSha256)) {
    throw new Error('INVALID_DELIVERY_DESCRIPTOR');
  }
  if (delivery?.workspace && !isWithinDirectory(delivery.workspace, artifactPath)) {
    throw new Error('OUTSIDE_WORKSPACE');
  }

  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_ARTIFACT_BYTES;
  const expectedInode = options.inodeSnapshot || options.readback?.inodeSnapshot || delivery?.inodeSnapshot || null;

  let statBefore;
  try {
    statBefore = fs.lstatSync(artifactPath, { bigint: true });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        ok: false,
        reverted: false,
        preserved: false,
        code: 'artifact_missing',
        reason: 'artifact_missing',
        artifactPath,
        zeroResidue: true,
      };
    }
    throw err;
  }

  if (statBefore.isSymbolicLink()) {
    return {
      ok: false,
      reverted: false,
      preserved: true,
      code: 'symlink_target_refused',
      reason: 'symlink_target_refused',
      artifactPath,
      zeroResidue: false,
    };
  }
  if (!statBefore.isFile()) {
    return {
      ok: false,
      reverted: false,
      preserved: true,
      code: 'non_regular_target_refused',
      reason: 'non_regular_target_refused',
      artifactPath,
      zeroResidue: false,
    };
  }
  if (statBefore.nlink !== 1n) {
    return {
      ok: false,
      reverted: false,
      preserved: true,
      code: 'hardlink_target_refused',
      reason: 'hardlink_target_refused',
      artifactPath,
      zeroResidue: false,
    };
  }

  let bytes;
  let openedStat;
  try {
    const read = readRegularSingleLink(artifactPath, maxBytes);
    bytes = read.bytes;
    openedStat = read.stat;
  } catch (err) {
    const code = err?.code || 'user_modified_artifact_preserved';
    return {
      ok: false,
      reverted: false,
      preserved: true,
      code,
      reason: code,
      artifactPath,
      zeroResidue: false,
    };
  }

  const actualSha256 = sha256Hex(bytes);
  if (actualSha256 !== expectedSha256) {
    return {
      ok: false,
      reverted: false,
      preserved: true,
      code: 'user_modified_artifact_preserved',
      reason: 'user_modified_artifact_preserved',
      artifactPath,
      expectedSha256,
      actualSha256,
      zeroResidue: false,
    };
  }

  if (!matchesExpectedInode(openedStat, expectedInode)) {
    return {
      ok: false,
      reverted: false,
      preserved: true,
      code: 'user_modified_artifact_preserved',
      reason: 'user_modified_artifact_preserved',
      artifactPath,
      expectedSha256,
      actualSha256,
      inodeMatched: false,
      zeroResidue: false,
    };
  }

  // Final pre-unlink lstat check after closing the read descriptor to block post-hash swaps.
  const preUnlink = fs.lstatSync(artifactPath, { bigint: true });
  if (preUnlink.isSymbolicLink() || !preUnlink.isFile() || preUnlink.nlink !== 1n ||
      !sameInode(openedStat, preUnlink) || preUnlink.mtimeNs !== openedStat.mtimeNs ||
      preUnlink.ctimeNs !== openedStat.ctimeNs || preUnlink.size !== openedStat.size) {
    return {
      ok: false,
      reverted: false,
      preserved: true,
      code: 'user_modified_artifact_preserved',
      reason: 'user_modified_artifact_preserved',
      artifactPath,
      zeroResidue: false,
    };
  }

  fs.unlinkSync(artifactPath);
  if (delivery?.runDir) {
    try { fs.rmdirSync(delivery.runDir); } catch { /* keep non-empty directory */ }
  }

  const hasExpectedInode = Boolean(expectedInode && typeof expectedInode === 'object');
  const artifactRemaining = pathExistsSync(artifactPath);
  const runDirRemaining = delivery?.runDir ? pathExistsSync(delivery.runDir) : false;
  const zeroResidue = !artifactRemaining && !runDirRemaining;
  return {
    ok: zeroResidue,
    reverted: true,
    preserved: false,
    code: 'reverted_cleanly',
    reason: 'reverted_cleanly',
    artifactPath,
    verifiedSha256: expectedSha256,
    inodeMatched: hasExpectedInode ? true : null,
    zeroResidue,
  };
}
