export const AGENTS = [];
export const agentById = () => null;
export const agentImg = () => '/icons/icon-192.png';
export function portraitHtml() { return ''; }
export function destroy() {}
export function render(el) {
  el.innerHTML = '<div class="card" style="margin:18px;padding:18px"><h3>Custom Agents</h3><p class="sub" style="white-space:normal">Register custom project agents in web/js/views/agents.js to pin them to the navigation bar.</p></div>';
}
