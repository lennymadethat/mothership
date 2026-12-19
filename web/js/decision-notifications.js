// Approval requests belong to Carl's shared Session inbox. The ordinary
// Notifications bell must not keep a second, stale red count after an answer.
export const isDecisionNotification = (notice) =>
  notice?.sc?.kind === 'decision' || notice?.supercarl?.kind === 'decision';

export const ordinaryNotifications = (rows) =>
  (Array.isArray(rows) ? rows : []).filter((row) => !isDecisionNotification(row));
