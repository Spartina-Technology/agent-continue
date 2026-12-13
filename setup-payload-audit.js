const exactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const safeName = value => typeof value === 'string' && value.length > 0 && value.length <= 255 &&
  value !== '.' && value !== '..' && !/[<>:"/\\|?*\x00-\x1f\x7f]/.test(value) && !/[. ]$/.test(value);
const fail = () => { throw new Error('invalid_payload_audit'); };

function nameList(value) {
  if (!Array.isArray(value) || value.length > 256 || !value.every(safeName)) fail();
  const unique = [...new Set(value)];
  if (unique.length !== value.length || JSON.stringify(unique) !== JSON.stringify([...unique].sort())) fail();
  return Object.freeze(unique);
}

export function parsePayloadAuditResult(input) {
  if (typeof input !== 'string' || !input.length || input.length > 65536) fail();
  let value;
  try { value = JSON.parse(input); } catch { fail(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  if (value.ok === false) {
    if (exactKeys(value, ['ok','error','payloadStatus','replacementBlocked','changed']) &&
        value.error === 'browser_wake_invalid_install' && value.changed === false &&
        value.replacementBlocked === 'existing_install_connection_state' &&
        ['upgrade-required','installed-baseline-unverified'].includes(value.payloadStatus)) {
      return Object.freeze({kind:'protected', status:'replacement-blocked', payloadStatus:value.payloadStatus});
    }
    if (!exactKeys(value, ['ok','status','error']) || !['absent','invalid'].includes(value.status) ||
        typeof value.error !== 'string' || !/^[a-z_]{1,80}$/.test(value.error)) fail();
    return Object.freeze({kind:'invalid',status:value.status,error:value.error});
  }
  const keys = ['ok','status','currentFiles','installedFiles','installedProviderVersion',
    'missing','drifted','extra','manifestDrift','manifestMatches'];
  if (value.replacementBlocked === 'existing_install_connection_state' && value.status === 'upgrade-required') {
    keys.push('replacementBlocked');
  }
  if (!exactKeys(value, keys) || value.ok !== true || !['current','upgrade-required'].includes(value.status) ||
      !Number.isInteger(value.currentFiles) || value.currentFiles < 1 || value.currentFiles > 256 ||
      !Number.isInteger(value.installedFiles) || value.installedFiles < 1 || value.installedFiles > 256 ||
      typeof value.installedProviderVersion !== 'string' ||
      !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(value.installedProviderVersion) ||
      typeof value.manifestMatches !== 'boolean') fail();
  const result = {
    ok: true,
    status: value.status,
    currentFiles: value.currentFiles,
    installedFiles: value.installedFiles,
    installedProviderVersion: value.installedProviderVersion,
    missing: nameList(value.missing),
    drifted: nameList(value.drifted),
    extra: nameList(value.extra),
    manifestDrift: nameList(value.manifestDrift),
    manifestMatches: value.manifestMatches,
  };
  const hasDrift = result.installedFiles !== result.currentFiles || !result.manifestMatches ||
    result.missing.length || result.drifted.length || result.extra.length || result.manifestDrift.length;
  if (result.status === 'current' ? hasDrift : !hasDrift) fail();
  if (value.replacementBlocked) return Object.freeze({...result, kind:'protected',
    status:'replacement-blocked', payloadStatus:'drift-detected'});
  return Object.freeze(result);
}

function listText(names, limit = 8) {
  const shown = names.slice(0, limit).join(', ');
  return shown + (names.length > limit ? ` (+${names.length - limit} more)` : '');
}

// The Devices status table gets one bounded line: counts only, never the
// host-supplied filenames, so a drift row cannot inject content into the page.
export function renderRuntimePayloadState(payload, language = 'en') {
  const zh = language === 'zh_CN' || language === 'zh-CN';
  if (!payload || typeof payload !== 'object') return zh ? '未验证' : 'Not verified';
  if (payload.status === 'current') return zh ? '当前' : 'Current';
  if (payload.status === 'invalid') return zh ? '无效' : 'Invalid';
  if (payload.status !== 'upgrade-required') return zh ? '未观测' : 'Not observed';
  const counts = zh
    ? `缺失 ${payload.missing.length}；漂移 ${payload.drifted.length}；额外 ${payload.extra.length}；` +
      (payload.manifestMatches ? '清单一致' : '清单不一致')
    : `missing ${payload.missing.length}; drifted ${payload.drifted.length}; extra ${payload.extra.length}; ` +
      (payload.manifestMatches ? 'manifest matched' : 'manifest mismatch');
  return (zh ? `需要升级：${payload.installedFiles}/${payload.expectedFiles} 个文件；` :
    `Upgrade required: ${payload.installedFiles}/${payload.expectedFiles} files; `) + counts;
}

export function renderPayloadAuditResult(value, language = 'en') {
  const zh = language === 'zh_CN' || language === 'zh-CN';
  if (value.kind === 'protected') {
    const drift = value.payloadStatus !== 'installed-baseline-unverified';
    return zh
      ? (drift ? '运行组件与候选包不一致。' : '无法核实本机安装文件。') +
        '为保护现有连接，已阻止替换安装。请在「设备」中核对绑定和登录恢复配置。未修改任何文件。'
      : (drift ? 'Runtime differs from the candidate package. ' : 'Installed files could not be verified. ') +
        'Replacement blocked to protect existing connections. Review binding and sign-in recovery in Devices. No files changed.';
  }
  if (value.kind === 'invalid') {
    return value.status === 'absent'
      ? (zh ? '未检测到安装：没有载荷清单。未修改任何文件或连接。' : 'Installation absent: no payload manifest was found. No files or connections were changed.')
      : (zh ? `安装审计无效：${value.error}。未修改任何文件或连接。` : `Installation audit invalid: ${value.error}. No files or connections were changed.`);
  }
  if (value.status === 'current') {
    return zh
      ? `载荷当前：${value.installedFiles}/${value.currentFiles} 个文件，清单一致。未修改任何文件或连接。`
      : `Payload current: ${value.installedFiles}/${value.currentFiles} files; manifest matched. No files or connections were changed.`;
  }
  const lines = zh
    ? [`需要升级：检测到 ${value.installedFiles}/${value.currentFiles} 个文件；缺失 ${value.missing.length}；漂移 ${value.drifted.length}；额外 ${value.extra.length}；清单漂移 ${value.manifestDrift.length}。`]
    : [`Upgrade required: installed ${value.installedFiles}/${value.currentFiles} files; missing ${value.missing.length}; drifted ${value.drifted.length}; extra ${value.extra.length}; manifest drift ${value.manifestDrift.length}.`];
  for (const [label, names] of [['missing',value.missing],['drifted',value.drifted],['extra',value.extra],['manifestDrift',value.manifestDrift]]) {
    if (names.length) lines.push(`${label}: ${listText(names)}`);
  }
  lines.push(zh ? '现有文件和连接均未改变；此结果不构成修复或升级。' : 'Existing files and connections are not changed; no repair or upgrade was performed.');
  lines.push(zh
    ? '如果旧安装已绑定隧道或设置了登录恢复，请勿运行替换命令。请回到「设备」页检查现有连接。'
    : 'If the old installation has a saved tunnel binding or sign-in recovery, do not run the replacement command. Check the existing connection on the Devices page instead.');
  lines.push(zh
    ? '如需替换旧安装并重装：勾选同意后，复制下方替换安装命令（install.cmd guided-browser-replace …），在您自己的 CMD（位于已校验、已解压的当前版本安装包目录）中粘贴并运行。旧目录会被改名保留，不会被删除。'
    : 'To replace the old installation and reinstall: after confirming consent, copy the replacement command below (install.cmd guided-browser-replace …) and paste it into your own CMD, run from the verified, extracted current-version setup bundle. The previous directory is renamed and kept, never deleted.');
  return lines.join('\n').slice(0, 4096);
}
