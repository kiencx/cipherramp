'use client';
import { COOKIE, type MockSettings, SCENARIOS } from '../mock/scenarios';

export function MockRibbon({ scenario, speed }: MockSettings) {
  const go = (s: string, v: string) => {
    document.cookie = `${COOKIE}=${encodeURIComponent(`${s}|${v}`)}; path=/; samesite=strict`;
    sessionStorage.removeItem('cipherramp/mock/run/1');
    localStorage.removeItem('cipherramp/mock/order/1');
    location.reload();
  };
  return (
    <aside className="mock-ribbon" aria-label="Mock API controls">
      <strong>MOCK API: every live run here is invented</strong>
      <label>
        <span className="sr">State</span>
        <select value={scenario} onChange={(e) => go(e.currentTarget.value, String(speed))}>
          {Object.entries(SCENARIOS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>
      <label>
        <span className="sr">Clock</span>
        <select value={String(speed)} onChange={(e) => go(scenario, e.currentTarget.value)}>
          {[1, 4, 10, 20, 40].map((n) => <option key={n} value={String(n)}>{n}×</option>)}
        </select>
      </label>
    </aside>
  );
}
