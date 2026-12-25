import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function distribution(values) {
  const sorted = values.filter(v => Number.isFinite(v) && v >= 0).sort((a,b) => a-b);
  const rank = p => sorted.length ? Math.round(sorted[Math.ceil(sorted.length*p)-1]) : null;
  return { samples:sorted.length, p50:rank(.5), p95:rank(.95), max:rank(1) };
}

// Visibility is a snapshot, not evidence that the entire send ran in the background.
export function latency(report) {
  const maxDeliveries = report?.version === 7 ? 20 : report?.version === 8 ? 60 : null;
  if (report?.format !== 'agent-continue-activity' || maxDeliveries === null ||
      !Array.isArray(report.deliveries) || report.deliveries.length > maxDeliveries) throw Error('Invalid activity v7 or v8');
  const rows = report.deliveries.filter(d => d?.state === 'sent' && d.reason === 'receipt-confirmed');
  const sent = report.summary?.countsByEvent?.sent;
  const result = { sentEvents:Number.isSafeInteger(sent) && sent >= 0 ? sent : null,
    retained:report.deliveries.length, confirmed:rows.length };
  for (const [key, hidden] of [['hidden',true], ['visible',false], ['unknown',null]]) {
    const group = rows.filter(d => {
      const flag = d.observations?.hidden;
      return (typeof flag === 'boolean' ? flag : null) === hidden;
    });
    const counts = group.map(d => d.counters?.dispatchAttempts);
    result[key] = {
      confirmed:group.length,
      elapsedMs:distribution(group.map(d => d.timings?.elapsedMs)),
      domWriteMs:distribution(group.map(d => d.timings?.domWriteMs)),
      extraDispatchAttempts:counts.every(n => Number.isSafeInteger(n) && n >= 1 && n <= 1e6)
        ? counts.reduce((sum,n) => sum + n - 1, 0) : null,
    };
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const file = process.argv[2];
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error();
    console.log(JSON.stringify(latency(JSON.parse(readFileSync(file,'utf8'))), null, 2));
  } catch {
    console.error('Expected a local activity v7 or v8 JSON file up to 8 MiB.');
    process.exitCode = 1;
  }
}
