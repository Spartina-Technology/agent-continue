// Test-only lifetimes. No browser imports, profile discovery or product time limits.
export async function bounded(label, ms, operation) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('MV3 ' + label + ' exceeded ' + ms + 'ms')), ms);
    });
    return await Promise.race([operation(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// A cleanup error must fail a successful run but never replace the first error.
export async function withCleanup(run, cleanup, warn = console.warn) {
  let failed = false, primary;
  try {
    return await run();
  } catch (error) {
    failed = true;
    primary = error;
    throw error;
  } finally {
    try { await cleanup(); }
    catch (error) {
      if (!failed) throw error;
      if (error !== primary) warn('[mv3] secondary cleanup failure, retaining the original error');
    }
  }
}

async function diagnostic(label, inspect, log) {
  try {
    const result = await bounded(label + ' diagnostic', 4000, inspect);
    log('[mv3] ' + label + ' diagnostic', result);
  } catch {
    log('[mv3] ' + label + ' diagnostic unavailable');
  }
}

// A stalled evaluate() cannot reset this deadline. On expiry the caller closes
// the owned browser. A late continuation cannot begin a new scenario or launch.
export async function runStages(run, log = console.log, report = console.error) {
  let timer, rejectRun, stopped = false, current, started;
  const expired = new Promise((_, reject) => { rejectRun = reject; });
  const finish = outcome => {
    clearTimeout(timer);
    if (current) log('[mv3] ' + current + ' ' + outcome + ' elapsedMs=' + (Date.now() - started));
  };
  const stage = (name, ms = 90000) => {
    if (stopped) throw new Error('MV3 suite already stopped');
    finish('done');
    current = name;
    started = Date.now();
    log('[mv3] ' + name + ' start outerLimitMs=' + ms);
    timer = setTimeout(() => {
      stopped = true;
      rejectRun(new Error('MV3 ' + name + ' exceeded ' + ms + 'ms'));
    }, ms);
  };
  // A failure near a stage deadline gets its own diagnostic budget. The
  // earlier timer must not replace the error while we collect observations.
  const diagnose = (label, inspect) => {
    if (stopped) return;
    finish('failed');
    current = null;
    return diagnostic(label, inspect, report);
  };
  try {
    await Promise.race([run(stage, diagnose), expired]);
    finish('done');
  } catch (error) {
    finish('failed');
    throw error;
  } finally {
    stopped = true;
  }
}

// Chromium prints a newline-terminated address on stderr. The last chunk
// may stop in the middle of the browser ID, even after a valid URL prefix.
export function endpointParser() {
  let tail = '';
  return chunk => {
    const lines = (tail + chunk).split(/\r?\n/);
    tail = lines.pop().slice(-8192);
    for (const line of lines) {
      const match = line.match(/^\s*DevTools listening on (ws:\/\/(?:127\.0\.0\.1|\[::1\]):(\d{1,5})\/devtools\/browser\/[A-Za-z0-9_-]+)\s*$/);
      if (match && +match[2] > 0 && +match[2] <= 65535) return match[1];
    }
  };
}

// Only the child returned by this launch may be signalled. The caller retains
// this owner before awaiting connect(), including on startup failures.
export function ownChromium(child, launch, log = console.log) {
  let browser, closing, childError;
  const running = () => Boolean(child.pid) && child.exitCode === null && child.signalCode === null;
  const exited = new Promise(resolve => child.once('exit', resolve));
  const failed = new Promise(resolve => {
    const remember = error => { childError ??= error; resolve(error); };
    child.on('error', remember);
    child.stderr?.on('error', remember);
  });
  const prefix = 'launch=' + launch;
  async function connect(attach, stage) {
    const unavailable = Promise.race([failed, exited.then(() => new Error('MV3 Chromium exited during startup'))]);
    const duringStartup = operation => Promise.race([operation, unavailable.then(error => { throw error; })]);
    let onData, accept = true;
    try {
      stage(prefix + ' endpoint', 25000);
      const parse = endpointParser();
      const address = new Promise(resolve => {
        onData = chunk => {
          const value = parse(chunk);
          if (value) resolve(value);
        };
        child.stderr?.on('data', onData);
      });
      let endpoint;
      try {
        endpoint = await bounded('endpoint', 20000, () => duringStartup(address));
      } finally {
        child.stderr?.off('data', onData);
        child.stderr?.resume(); // Keep draining Chromium output without retaining it.
      }
      if (!running() || closing) throw new Error('MV3 Chromium stopped before attachment');
      stage(prefix + ' connect', 70000);
      // Bound the library call as well as our own wait. Never retry a test send.
      const pending = attach(endpoint, { noDefaults: true, timeout: 60000 }).then(connection => {
        if (accept && running() && !closing) {
          browser = connection;
          return connection;
        }
        void connection.close().catch(() => {});
        throw new Error('MV3 Chromium attached after shutdown');
      });
      return await bounded('connect', 65000, () => duringStartup(pending));
    } finally {
      accept = false;
    }
  }

  async function stop() {
    log('[mv3] ' + prefix + ' shutdown start');
    let failure = childError;
    try {
      if (browser) {
        // Normal restarts require Chromium to flush this exact profile. The
        // command can lose its transport as Chromium exits, before the reply.
        try {
          if (!running() || !browser.isConnected()) throw new Error('MV3 Chromium disconnected before normal shutdown');
          await bounded('graceful exit', 10000, () => Promise.race([exited, (async () => {
            const session = await browser.newBrowserCDPSession();
            if (running()) await session.send('Browser.close').catch(() => {});
            await exited;
          })()]));
        } catch (error) { failure ??= error; }
      }
      for (const signal of ['SIGTERM', 'SIGKILL']) {
        if (!running()) break;
        log('[mv3] ' + prefix + ' shutdown signal=' + signal);
        try {
          child.kill(signal);
          await bounded(signal + ' exit', 3000, () => exited);
        } catch (error) { failure ??= error; }
      }
      if (browser) {
        try { await bounded('disconnect', 4000, () => browser.close()); }
        catch (error) { failure ??= error; }
      }
      if (running()) failure ??= new Error('MV3 Chromium exit unconfirmed');
      if (browser && (child.exitCode !== 0 || child.signalCode !== null)) {
        failure ??= new Error('MV3 Chromium did not exit normally');
      }
      if (failure || childError) throw failure || childError;
    } finally {
      // Descendants can retain the write end of stderr after the parent exits.
      child.stderr?.destroy();
      if (running()) child.unref();
      log('[mv3] ' + prefix + ' shutdown exitCode=' + child.exitCode +
        ' signal=' + child.signalCode + ' running=' + running());
    }
  }

  return { connect, running, close: () => closing ??= stop() };
}
