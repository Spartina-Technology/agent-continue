import {readFileSync, statSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {latency} from './activity-latency.mjs';

// Never join relative timestamps across exports or expose identifiers from the input.
export function recovery(report) {
  const {sentEvents, confirmed} = latency(report);
  const {logs, deliveries} = report;
  if (!Array.isArray(logs) || logs.length > 200) throw Error('Invalid logs');
  const restored = logs.findLastIndex(x => x.event === 'browser-restored');
  const after = restored < 0 ? null : logs.slice(restored + 1);
  const bridge = logs.findLast(x => x.event === 'bridge-heal');
  const job = logs.findLast(x => x.event !== 'bridge-heal' && typeof x.diagnostic?.enabled === 'boolean')?.diagnostic;
  const pending = job?.enabled === false && job.unknownCount > 0;
  const latest = deliveries.at(-1);
  const preparing = latest?.state === 'running' && latest.stage === 'prepare';
  return {
    sentEvents, retainedConfirmed: confirmed,
    lastBridgeReportedHealthy: bridge ? bridge.diagnostic?.code === 'bridge-healthy' : null,
    lastJobEnabled: job?.enabled ?? null,
    afterRestoreSends: after?.filter(x => x.event === 'sent').length ?? null,
    pausedWithUnknownResult: pending,
    retainedApprovalBlocks: deliveries.filter(x => x.state === 'blocked' && x.reason === 'approval-required').length,
    lastDeliveryPreparing: preparing,
    slowSentEvents: logs.filter(x => x.event === 'sent' && x.diagnostic?.durationMs > 600000).length,
    next: pending ? 'verify-original-before-resume' : job?.enabled === false ? 'preserve-pause'
      : preparing ? 'check-existing-attempt' : after?.some(x => x.event === 'sent') ? 'send-observed' : 'not-verified'
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  if (!files.length) process.exitCode = 1;
  for (const [index,file] of files.entries()) {
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error();
      console.log(JSON.stringify({index,...recovery(JSON.parse(readFileSync(file,'utf8')))}));
    } catch {
      console.error('Invalid activity v7 export at index ' + index);
      process.exitCode = 1;
    }
  }
}
