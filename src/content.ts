(() => {
  // One observer per top-level document, including after a manual injection.
  const scope = globalThis as typeof globalThis & { timeFenceRefresh?: () => void };
  if (scope.timeFenceRefresh) {
    scope.timeFenceRefresh();
    return;
  }
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setInterval> | undefined;
  let media = false;
  let activity = false;
  let seq = 0;
  let lastInput = 0;
  let intentReady = false;
  let intentEpoch = 0;
  let busy = false;
  let pending = false;
  let misses = 0;
  let dialog: HTMLDialogElement | undefined;
  let countdownEl: HTMLElement | undefined;
  let statusEl: HTMLElement | undefined;
  let headingEl: HTMLElement | undefined;
  let pillEl: HTMLElement | undefined;
  let nudgeEl: HTMLElement | undefined;
  let mode = '';
  let warning: HTMLElement | undefined;
  let previousVideo = new WeakMap<HTMLVideoElement, { position: number; at: number; rate: number }>();
  let wasExempt = false;

  const PRESETS: ReadonlyArray<readonly [string, string]> = [
    ['notifications', 'Notifications'],
    ['ai_news', 'AI news'],
    ['posting', 'Posting'],
    ['work', 'Work'],
    ['quick_check', 'Quick check'],
  ];

  const DIALOG_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    dialog {
      --bg: #ffffff;
      --surface: rgba(0, 0, 0, 0.05);
      --surface-hover: rgba(0, 0, 0, 0.085);
      --text: #1d1d1f;
      --muted: #6e6e73;
      --border: rgba(0, 0, 0, 0.09);
      --accent: #1d1d1f;
      --accent-text: #ffffff;
      --focus: #007aff;
      --warn: #b25000;
      --warn-soft: rgba(255, 159, 10, 0.14);
      --danger: #d70015;
      --danger-soft: rgba(255, 59, 48, 0.10);
      --shadow: 0 20px 54px -16px rgba(0, 0, 0, 0.24), 0 0 0 0.5px rgba(0, 0, 0, 0.06);
      color-scheme: light dark;
      width: min(380px, calc(100vw - 32px));
      padding: 20px;
      border: 1px solid var(--border);
      border-radius: 14px;
      background: var(--bg);
      color: var(--text);
      box-shadow: var(--shadow);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
      font-size: 13px;
      line-height: 1.45;
      margin: auto;
      -webkit-font-smoothing: antialiased;
      animation: tf-in 150ms ease-out;
    }
    @media (prefers-color-scheme: dark) {
      dialog {
        --bg: #2a2a2d;
        --surface: rgba(255, 255, 255, 0.075);
        --surface-hover: rgba(255, 255, 255, 0.12);
        --text: #f5f5f7;
        --muted: #98989d;
        --border: rgba(255, 255, 255, 0.10);
        --accent: #f5f5f7;
        --accent-text: #1d1d1f;
        --focus: #0a84ff;
        --warn: #ff9f0a;
        --warn-soft: rgba(255, 159, 10, 0.18);
        --danger: #ff453a;
        --danger-soft: rgba(255, 69, 58, 0.16);
        --shadow: 0 26px 64px -12px rgba(0, 0, 0, 0.62), inset 0 0.5px 0 rgba(255, 255, 255, 0.08);
      }
    }
    @keyframes tf-in {
      from { opacity: 0; transform: translateY(6px) scale(0.985); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @media (prefers-reduced-motion: reduce) {
      dialog { animation: none; }
    }
    dialog::backdrop {
      background: rgba(9, 9, 11, 0.48);
      backdrop-filter: blur(6px);
      -webkit-backdrop-filter: blur(6px);
    }
    .tf-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 14px;
    }
    .tf-brand {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 13px;
      font-weight: 700;
      color: var(--text);
      letter-spacing: -0.15px;
    }
    .tf-brand svg { width: 16px; height: 16px; flex: none; color: #0f766e; }
    @media (prefers-color-scheme: dark) {
      .tf-brand svg { color: #2dd4bf; }
    }
    .tf-pill {
      font-size: 11.5px;
      font-weight: 600;
      padding: 3px 9px;
      border-radius: 999px;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--muted);
      max-width: 180px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tf-pill.danger {
      color: var(--danger);
      background: var(--danger-soft);
      border-color: color-mix(in srgb, var(--danger) 35%, var(--border));
    }
    h2 {
      margin: 0 0 4px;
      font-size: 19px;
      font-weight: 720;
      letter-spacing: -0.35px;
      line-height: 1.25;
      color: var(--text);
    }
    .tf-sub {
      margin: 0;
      font-size: 13.5px;
      color: var(--muted);
    }
    .tf-nudge {
      display: inline-flex;
      align-items: center;
      margin: 10px 0 0;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 560;
      font-variant-numeric: tabular-nums;
      color: var(--muted);
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .tf-nudge.final {
      color: var(--warn);
      background: var(--warn-soft);
      border-color: color-mix(in srgb, var(--warn) 35%, var(--border));
    }
    .tf-countdown {
      margin: 14px 0 4px;
      font-size: 46px;
      font-weight: 740;
      letter-spacing: -1.6px;
      line-height: 1.05;
      font-variant-numeric: tabular-nums;
      color: var(--text);
    }
    .tf-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
      margin: 16px 0 14px;
    }
    button, a.tf-link-btn, input {
      font: inherit;
      color: inherit;
    }
    .tf-chip {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      padding: 8px 13px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 560;
      cursor: pointer;
      transition: background 120ms ease, border-color 120ms ease, transform 80ms ease;
    }
    .tf-chip:hover { background: var(--surface-hover); border-color: var(--muted); }
    .tf-chip:active { transform: scale(0.97); }
    button:focus-visible, input:focus-visible, a:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 2px;
    }
    .tf-divider {
      display: flex;
      align-items: center;
      gap: 10px;
      color: var(--muted);
      font-size: 11.5px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      margin-bottom: 10px;
    }
    .tf-divider::before, .tf-divider::after {
      content: "";
      flex: 1;
      height: 1px;
      background: var(--border);
    }
    .tf-form {
      display: flex;
      gap: 8px;
      align-items: stretch;
    }
    .tf-input {
      flex: 1;
      min-width: 0;
      padding: 9px 12px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--bg);
      color: var(--text);
      font-size: 13.5px;
    }
    .tf-input::placeholder { color: var(--muted); }
    .tf-primary {
      appearance: none;
      border: 0;
      border-radius: 10px;
      padding: 9px 14px;
      background: var(--accent);
      color: var(--accent-text);
      font-size: 13.5px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      transition: opacity 120ms ease;
    }
    .tf-primary:hover:not(:disabled) { opacity: 0.88; }
    .tf-primary:disabled { opacity: 0.38; cursor: not-allowed; }
    .tf-note {
      margin: 8px 0 0;
      font-size: 11.5px;
      color: var(--muted);
    }
    .tf-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-top: 16px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .tf-ghost {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--muted);
      font-size: 12.5px;
      font-weight: 560;
      padding: 5px 8px;
      margin-left: -8px;
      border-radius: 8px;
      cursor: pointer;
    }
    .tf-ghost:hover { background: var(--surface); color: var(--text); }
    a.tf-link-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      text-decoration: none;
      font-size: 12.5px;
      font-weight: 600;
      color: var(--focus);
      padding: 5px 8px;
      border-radius: 8px;
    }
    a.tf-link-btn:hover { background: var(--surface); }
    a.tf-link-block {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      margin-top: 14px;
      padding: 10px 14px;
      border-radius: 10px;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--text);
      text-decoration: none;
      font-size: 13.5px;
      font-weight: 600;
    }
    a.tf-link-block:hover { background: var(--surface-hover); }
  `;

  function friendlyHost() {
    const raw = location.hostname.replace(/^www\./i, '');
    if (/(^|\.)facebook\.com\.?$/i.test(raw)) return 'Facebook';
    if (/(^|\.)youtube\.com\.?$/i.test(raw)) return 'YouTube';
    if (/(^|\.)x\.com\.?$/i.test(raw)) return 'X';
    return raw || 'this site';
  }

  function formatCountdown(seconds: number) {
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    if (hrs > 0) return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function visitNudge(visits: number, maxVisits: number, visitActive: boolean): { text: string; final: boolean } {
    const nextVisit = visits + (visitActive ? 0 : 1);
    if (maxVisits > 0) {
      const leftAfter = Math.max(0, maxVisits - nextVisit);
      if (nextVisit > maxVisits) {
        return { text: `All ${maxVisits} ${maxVisits === 1 ? 'visit' : 'visits'} used today`, final: true };
      }
      if (leftAfter === 0) {
        return { text: `Visit ${nextVisit} of ${maxVisits} today · Final visit`, final: true };
      }
      return { text: `Visit ${nextVisit} of ${maxVisits} today · ${leftAfter} left after this`, final: false };
    }
    return { text: `Visit ${nextVisit} today`, final: false };
  }

  function blockCopy(reason: string | undefined, maxVisits: number, opensLabel?: string): { pill: string; heading: string; sub: string } {
    if (reason === 'visit') {
      const noun = maxVisits === 1 ? 'visit' : 'visits';
      return {
        pill: 'Visit cap',
        heading: 'All visits used today',
        sub: maxVisits > 0
          ? `You used all ${maxVisits} ${noun} for today. Resets when the countdown ends. Your drafts stay open underneath.`
          : 'Daily visit cap reached. Resets when the countdown ends. Your drafts stay open underneath.',
      };
    }
    if (reason === 'daily') {
      return {
        pill: 'Daily limit',
        heading: 'Time is up',
        sub: 'Daily budget reached. Resets when the countdown ends. Your drafts stay open underneath.',
      };
    }
    if (reason === 'group') {
      return {
        pill: 'Group limit',
        heading: 'Group limit reached',
        sub: 'Combined daily limit reached. Your drafts stay open underneath.',
      };
    }
    if (reason === 'schedule') {
      return {
        pill: 'Scheduled',
        heading: opensLabel ? `Opens at ${opensLabel}` : 'Outside allowed hours',
        sub: opensLabel
          ? 'Outside allowed hours. Your drafts stay open underneath.'
          : 'Available again when the next window opens. Your drafts stay open underneath.',
      };
    }
    return {
      pill: 'Limit reached',
      heading: 'Time is up',
      sub: 'Available again when the countdown ends. Your drafts stay open underneath.',
    };
  }

  function hourglassSvg() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.1');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M6 3h12M6 21h12M7 3v3a5 5 0 0 0 5 5 5 5 0 0 0 5-5V3M7 21v-3a5 5 0 0 1 5-5 5 5 0 0 1 5 5v3');
    svg.append(path);
    return svg;
  }

  function visibleVideo(video: HTMLVideoElement) {
    const box = video.getBoundingClientRect();
    const pip = document.pictureInPictureElement === video ||
      (video as HTMLVideoElement & { webkitPresentationMode?: string }).webkitPresentationMode === 'picture-in-picture';
    return !pip && box.width > 1 && box.height > 1 && box.bottom > 0 &&
      box.right > 0 && box.top < innerHeight && box.left < innerWidth &&
      video.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }

  function videoAdvancing(at: number, visible: boolean) {
    let advancing = false;
    const next = new WeakMap<HTMLVideoElement, { position: number; at: number; rate: number }>();
    if (visible) for (const video of document.querySelectorAll('video')) {
      if (video.paused || video.seeking || video.ended || video.readyState < 3 ||
          video.playbackRate <= 0 || !visibleVideo(video)) continue;
      const prior = previousVideo.get(video);
      const position = video.currentTime;
      next.set(video, { position, at, rate: video.playbackRate });
      if (!prior) continue;
      const elapsed = at - prior.at;
      const delta = position - prior.position;
      if (elapsed > 0 && elapsed <= 2500 && delta > 0 &&
          delta <= elapsed / 1000 * Math.max(prior.rate, video.playbackRate) + 0.12) advancing = true;
    }
    previousVideo = next;
    return advancing;
  }

  function setWarning(seconds: number) {
    if (!seconds) {
      warning?.remove();
      warning = undefined;
      return;
    }
    if (!warning) {
      warning = document.createElement('div');
      warning.setAttribute('role', 'status');
      warning.style.cssText = 'position:fixed;bottom:14px;right:14px;z-index:2147483647;padding:10px 14px;border-radius:10px;background:#18181b;color:#f4f4f5;border:1px solid #35353c;box-shadow:0 8px 24px rgba(0,0,0,.28);font:500 13.5px system-ui,-apple-system,sans-serif;pointer-events:none';
    }
    const parent = document.fullscreenElement;
    (parent && !(parent instanceof HTMLVideoElement) ? parent : document.documentElement).append(warning);
    warning.textContent = `TimeFence · ${seconds}s left — save any drafts if needed.`;
  }

  function closeDialog() {
    dialog?.close();
    dialog?.remove();
    dialog = undefined;
    countdownEl = undefined;
    statusEl = undefined;
    headingEl = undefined;
    pillEl = undefined;
    nudgeEl = undefined;
    mode = '';
  }

  async function completeIntent(bucket: string) {
    // Only send the anonymous category bucket; custom typed text is never transmitted or stored.
    intentEpoch++;
    intentReady = true;
    lastInput = Date.now();
    closeDialog();
    await chrome.runtime.sendMessage({ type: 'intent-log', bucket }).catch(() => undefined);
    void pulse();
  }

  function showDialog(nextMode: 'block' | 'intent', facebook: boolean) {
    if (mode === nextMode && dialog?.open && dialog.isConnected) return;
    closeDialog();
    mode = nextMode;

    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = DIALOG_CSS;

    dialog = document.createElement('dialog');
    dialog.setAttribute('aria-labelledby', 'tf-heading');
    dialog.addEventListener('cancel', event => event.preventDefault());

    const head = document.createElement('div');
    head.className = 'tf-head';
    const brand = document.createElement('span');
    brand.className = 'tf-brand';
    brand.append(hourglassSvg(), document.createTextNode('TimeFence'));
    pillEl = document.createElement('span');
    pillEl.className = nextMode === 'block' ? 'tf-pill danger' : 'tf-pill';
    pillEl.textContent = nextMode === 'block' ? 'Limit reached' : location.hostname.replace(/^www\./i, '');
    head.append(brand, pillEl);

    headingEl = document.createElement('h2');
    headingEl.id = 'tf-heading';
    dialog.append(head, headingEl);

    if (nextMode === 'intent') {
      headingEl.textContent = `Why are you opening ${friendlyHost()}?`;
      const sub = document.createElement('p');
      sub.className = 'tf-sub';
      sub.textContent = 'Take a quick breath and pick an intention.';
      nudgeEl = document.createElement('p');
      nudgeEl.className = 'tf-nudge';
      nudgeEl.hidden = true;

      const chips = document.createElement('div');
      chips.className = 'tf-chips';
      for (const [bucket, label] of PRESETS) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tf-chip';
        button.textContent = label;
        button.addEventListener('click', event => {
          if (!event.isTrusted) return;
          completeIntent(bucket);
        });
        chips.append(button);
      }

      const divider = document.createElement('div');
      divider.className = 'tf-divider';
      divider.textContent = 'or';

      const form = document.createElement('form');
      form.className = 'tf-form';
      const customInput = document.createElement('input');
      customInput.type = 'text';
      customInput.className = 'tf-input';
      customInput.placeholder = 'Type a quick reason…';
      customInput.maxLength = 80;
      customInput.autocomplete = 'off';
      customInput.spellcheck = false;
      customInput.setAttribute('aria-label', 'Custom reason');

      const submit = document.createElement('button');
      submit.type = 'submit';
      submit.className = 'tf-primary';
      submit.textContent = 'Continue';
      submit.disabled = true;

      for (const evt of ['keydown', 'keyup', 'keypress'] as const) {
        customInput.addEventListener(evt, event => event.stopPropagation());
      }
      customInput.addEventListener('input', () => {
        submit.disabled = !customInput.value.trim();
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (!customInput.value.trim()) return;
        customInput.value = '';
        completeIntent('custom');
      });
      form.append(customInput, submit);

      const note = document.createElement('p');
      note.className = 'tf-note';
      note.textContent = 'Custom text is never saved — only category counts stay local.';

      const footer = document.createElement('div');
      footer.className = 'tf-footer';
      const skip = document.createElement('button');
      skip.type = 'button';
      skip.className = 'tf-ghost';
      skip.textContent = 'Skip for now';
      skip.addEventListener('click', event => {
        if (!event.isTrusted) return;
        completeIntent('skip');
      });
      footer.append(skip);
      if (facebook) {
        const link = document.createElement('a');
        link.className = 'tf-link-btn';
        link.href = 'https://www.facebook.com/messages/';
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Open Messages ↗';
        footer.append(link);
      }
      dialog.append(sub, nudgeEl, chips, divider, form, note, footer);
    } else {
      headingEl.textContent = 'Time is up';
      countdownEl = document.createElement('div');
      countdownEl.className = 'tf-countdown';
      countdownEl.textContent = '00:00';
      statusEl = document.createElement('p');
      statusEl.className = 'tf-sub';
      statusEl.textContent = 'Your tab and drafts stay open underneath.';
      dialog.append(countdownEl, statusEl);
      if (facebook) {
        const link = document.createElement('a');
        link.className = 'tf-link-block';
        link.href = 'https://www.facebook.com/messages/';
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Open Messages in a new tab ↗';
        dialog.append(link);
      }
    }

    shadow.append(style, dialog);
    document.documentElement.append(host);
    // Remove the wrapper when the dialog is discarded.
    dialog.addEventListener('close', () => host.remove(), { once: true });
    dialog.showModal();
  }

  function stopTimer() {
    clearInterval(timer);
    timer = undefined;
  }

  function stop() {
    controller.abort();
    stopTimer();
    chrome.runtime.onMessage.removeListener(receive);
    delete scope.timeFenceRefresh;
    closeDialog();
    setWarning(0);
  }

  function receive(message: { type?: string }) {
    if (message.type === 'stop') stop();
    if (message.type === 'refresh') schedule();
  }

  function pageTitle() {
    const yt = /(^|\.)youtube\.com\.?$/i.test(location.hostname);
    if (yt && /^\/watch(?:\/|$)/i.test(location.pathname)) {
      const heading = document.querySelector('ytd-watch-metadata h1, #title h1')?.textContent?.trim();
      if (heading) return heading.slice(0, 120);
    }
    if (yt && /^\/shorts\//i.test(location.pathname)) {
      const heading = document.querySelector('ytd-reel-video-renderer[is-active] h2')?.textContent?.trim();
      if (heading) return heading.slice(0, 120);
    }
    return document.title.slice(0, 120);
  }

  async function pulse() {
    if (signal.aborted || !document.documentElement) return;
    if (busy) { pending = true; return; }
    busy = true;
    const at = Date.now();
    const visible = document.visibilityState === 'visible';
    const facebook = /(^|\.)facebook\.com\.?$/i.test(location.hostname);
    const exempt = facebook && /^\/messages(?:\/|$)/i.test(location.pathname);
    if (exempt !== wasExempt) {
      lastInput = 0;
      wasExempt = exempt;
    }
    const epoch = intentEpoch;
    try {
      const { value } = await chrome.runtime.sendMessage({
        type: 'pulse', seq: ++seq, at, visible, lastInput, exempt, intentReady,
        playing: media && videoAdvancing(at, visible),
        ...(activity ? { title: pageTitle() } : {}),
      }) ?? {};
      if (signal.aborted) return;
      if (!value) {
        if (++misses >= 3) { closeDialog(); setWarning(0); }
        return;
      }
      misses = 0;
      if (!value.enabled) { stop(); return; }
      media = value.media === true;
      activity = value.activity === true;
      if (epoch === intentEpoch && typeof value.intentReady === 'boolean') intentReady = value.intentReady;
      if (value.keepAlive === false) stopTimer();
      else if (value.keepAlive === true && !timer && document.visibilityState === 'visible') {
        timer = setInterval(() => void pulse(), 1000);
      }
      if (!visible || exempt) { closeDialog(); setWarning(0); return; }
      const left = Math.ceil((value.blockUntil - Date.now()) / 1000);
      const visits = typeof value.visits === 'number' ? value.visits : 0;
      const maxVisits = typeof value.maxVisits === 'number' ? value.maxVisits : 0;
      const visitActive = value.visitActive === true;
      if (left > 0) {
        if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
        if (signal.aborted) return;
        for (const element of document.querySelectorAll('video,audio')) (element as HTMLMediaElement).pause();
        const copy = blockCopy(
          typeof value.blockReason === 'string' ? value.blockReason : undefined,
          maxVisits,
          typeof value.opensLabel === 'string' ? value.opensLabel : undefined,
        );
        showDialog('block', facebook);
        if (pillEl) pillEl.textContent = copy.pill;
        if (headingEl) headingEl.textContent = copy.heading;
        if (countdownEl) countdownEl.textContent = formatCountdown(left);
        if (statusEl) statusEl.textContent = copy.sub;
      } else if (value.intent && !intentReady) {
        showDialog('intent', facebook);
        if (nudgeEl) {
          const nudge = visitNudge(visits, maxVisits, visitActive);
          nudgeEl.textContent = nudge.text;
          nudgeEl.classList.toggle('final', nudge.final);
          nudgeEl.hidden = false;
        }
      } else {
        closeDialog();
      }
      setWarning(value.warningSeconds);
    } catch {
      if (++misses >= 3) { closeDialog(); setWarning(0); }
      if (!chrome.runtime.id) stop();
    } finally {
      busy = false;
      if (pending) { pending = false; void pulse(); }
    }
  }

  function input(event: Event) {
    if (event.isTrusted && !dialog && document.visibilityState === 'visible' && document.hasFocus()) {
      const now = Date.now();
      if (now - lastInput >= 250) lastInput = now;
      if (!timer) schedule();
    }
  }

  function schedule() {
    stopTimer();
    if (document.visibilityState === 'visible') timer = setInterval(() => void pulse(), 1000);
    void pulse();
  }

  // Register observers only after the worker authorizes this document.
  chrome.runtime.onMessage.addListener(receive);
  scope.timeFenceRefresh = () => undefined;
  void chrome.runtime.sendMessage({ type: 'observe' }).then(({ value }) => {
    if (signal.aborted) return;
    if (!value) { stop(); return; }
    media = value.media === true;
    activity = value.activity === true;
    intentReady = value.intentReady === true;
    for (const event of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
      window.addEventListener(event, input, { signal, capture: true, passive: true });
    }
    for (const event of ['fullscreenchange', 'seeked', 'seeking', 'pause', 'waiting']) {
      document.addEventListener(event, () => {
        if (event !== 'fullscreenchange' && !media) return;
        if (event !== 'fullscreenchange') previousVideo = new WeakMap();
        if (document.visibilityState === 'visible') void pulse();
      }, { signal, capture: true });
    }
    document.addEventListener('visibilitychange', () => {
      previousVideo = new WeakMap();
      schedule();
    }, { signal });
    window.addEventListener('pageshow', schedule, { signal });
    window.addEventListener('focus', () => {
      if (!timer && document.visibilityState === 'visible') schedule();
    }, { signal });
    window.addEventListener('popstate', () => void pulse(), { signal });
    scope.timeFenceRefresh = () => void pulse();
    schedule();
  }).catch(stop);
})();
