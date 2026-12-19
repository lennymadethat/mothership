// Non-blocking stdin feed for headless CLI runners.
// A single write() of a 100k+ rehydrate prime can stall the bridge event loop
// (every session.transcript / WS reply freezes → "click session, blank shell").
// Chunk + drain keeps the loop free while the child drains its pipe.

const CHUNK = 48 * 1024; // 48 KiB — well under typical pipe buffer

/**
 * Write `data` to a child stdin stream in chunks, honouring backpressure, then end.
 * Never throws for EPIPE (child already closed). Resolves when end() has been called
 * and the kernel accepted the bytes (or the pipe died).
 */
function writeStdin(stream, data) {
  return new Promise((resolve) => {
    if (!stream || stream.destroyed || stream.writableEnded) return resolve();
    const str = data == null ? '' : String(data);
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    stream.once('error', (e) => {
      // EPIPE / ERR_STREAM_DESTROYED = child exited early; not our problem
      if (e && (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED')) return done();
      done();
    });
    if (!str.length) {
      try { stream.end(); } catch { /* ignore */ }
      return done();
    }
    let offset = 0;
    const writeNext = () => {
      if (settled || stream.destroyed || stream.writableEnded) return done();
      while (offset < str.length) {
        const slice = str.slice(offset, offset + CHUNK);
        offset += slice.length;
        let ok = true;
        try { ok = stream.write(slice, 'utf8'); } catch { return done(); }
        if (!ok) {
          stream.once('drain', writeNext);
          return;
        }
      }
      try { stream.end(done); } catch { done(); }
    };
    writeNext();
  });
}

module.exports = { writeStdin, CHUNK };
