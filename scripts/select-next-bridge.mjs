import { observeOpenAIRelease } from '../bridge/windows-bridge-cli.mjs';
import { activateImmutableRelease, resolveActiveRelease } from '../bridge/release-manager.mjs';

// Pointer selection only. Does not request shutdown, spawn or reconnect.
export async function selectNextBridge({installDir, port, expectedPid, expectedCurrent, releaseId}) {
  const read = () => observeOpenAIRelease(installDir, port);
  const live = await read();
  if (live.state !== 'ReleaseObserved' || live.pid !== expectedPid) {
    throw new Error('Unverified running Bridge');
  }
  const matches = async () => {
    const observed = await read();
    return observed.state === 'ReleaseObserved' && observed.pid === live.pid &&
      observed.releaseId === live.releaseId;
  };
  const selected = () => resolveActiveRelease({installDir, allowLegacyFallback:false}).releaseId;
  return activateImmutableRelease({
    installDir, releaseId, requireMatchingLabels:true,
    async observeDaemon() {
      if (selected() !== expectedCurrent || !(await matches())) throw new Error('Bridge changed during selection');
      return {state:'Authenticated', releaseId:live.releaseId, pid:live.pid, port};
    },
    async preflightCheck({priorPointer}) {
      return priorPointer?.releaseId === expectedCurrent && selected() === releaseId && await matches();
    },
  });
}
