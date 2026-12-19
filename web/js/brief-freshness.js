// Shared published-brief freshness. Never starts a builder or model.
export function briefDateLabel(digest, now = new Date()) {
  const d = new Date(digest?.generatedAt);
  if (!Number.isFinite(d.getTime())) return 'Brief date unavailable';
  const date = d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  return d.toDateString() === now.toDateString() ? `Today · ${date}` : `Older brief · ${date} — today’s brief is not available yet`;
}
export function watchBriefRefresh(refresh, repaint = () => {}) {
  let stopped = false, running = false, last = 0;
  let day = new Date().toDateString();
  const check = async (force = false) => {
    if (stopped || document.visibilityState === 'hidden') return;
    const currentDay = new Date().toDateString();
    const changed = currentDay !== day;
    day = currentDay;
    repaint();
    if (running || (!force && !changed && Date.now() - last < 30000)) return;
    running = true; last = Date.now();
    try { await refresh(); } catch { /* host retains its last brief and reports failure */ }
    finally { running = false; }
  };
  const resume = () => check();
  window.addEventListener('focus', resume);
  window.addEventListener('pageshow', resume);
  document.addEventListener('visibilitychange', resume);
  const timer = setInterval(resume, 60000);
  return () => {
    stopped = true; clearInterval(timer);
    window.removeEventListener('focus', resume);
    window.removeEventListener('pageshow', resume);
    document.removeEventListener('visibilitychange', resume);
  };
}
