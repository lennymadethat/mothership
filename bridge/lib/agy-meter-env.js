'use strict';
function cleanEnv(src = process.env) {
  return Object.fromEntries(Object.entries(src).filter(([k]) => !/(API_KEY|AUTH_TOKEN|ACCESS_TOKEN|^GOOGLE_|^GEMINI_|^AGY_|^CLOUDSDK_AUTH_|MOTHERSHIP_OP_)/i.test(k)));
}
module.exports = { cleanEnv };
