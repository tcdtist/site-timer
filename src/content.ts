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
  let seq = 0;
  let lastInput = 0;
  let intentReady = false;
  let busy = false;
  let pending = false;
  let misses = 0;
  let dialog: HTMLDialogElement | undefined;
  let status: HTMLElement | undefined;
  let mode = '';
  let warning: HTMLElement | undefined;
  let previousVideo = new WeakMap<HTMLVideoElement, { position: number; at: number; rate: number }>();
  let wasExempt = false;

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
      warning.style.cssText = 'position:fixed;bottom:12px;right:12px;z-index:2147483647;padding:10px 14px;border-radius:8px;background:#202124;color:white;font:14px system-ui;pointer-events:none';
    }
    const parent = document.fullscreenElement;
    (parent && !(parent instanceof HTMLVideoElement) ? parent : document.documentElement).append(warning);
    warning.textContent = `TimeFence · Còn ${seconds} giây. Hãy lưu bản nháp nếu cần.`;
  }

  function closeDialog() {
    dialog?.close();
    dialog?.remove();
    dialog = undefined;
    status = undefined;
    mode = '';
  }

  function showDialog(nextMode: 'block' | 'intent', facebook: boolean) {
    if (mode === nextMode && dialog?.open && dialog.isConnected) return;
    closeDialog();
    mode = nextMode;
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = 'dialog{color-scheme:light dark;color:CanvasText;background:Canvas;border:1px solid GrayText;border-radius:12px;padding:24px;max-width:min(360px,80vw);font:16px system-ui}dialog::backdrop{background:#000a}h2{font-size:20px;margin-top:0}button,a{margin:4px;font:inherit;color:inherit}';
    dialog = document.createElement('dialog');
    dialog.setAttribute('aria-labelledby', 'tf-heading');
    dialog.addEventListener('cancel', event => event.preventDefault());
    const heading = document.createElement('h2');
    heading.id = 'tf-heading';
    heading.textContent = nextMode === 'block' ? 'TimeFence · Đã hết giờ' : 'Bạn vào trang này để làm gì?';
    status = document.createElement('p');
    dialog.append(heading, status);
    if (nextMode === 'intent') {
      for (const label of ['Thông báo', 'Tin AI', 'Đăng bài', 'Công việc', 'Bỏ qua']) {
        const button = document.createElement('button');
        button.textContent = label;
        button.addEventListener('click', event => {
          if (!event.isTrusted) return;
          intentReady = true;
          lastInput = Date.now();
          closeDialog();
          void pulse();
        });
        dialog.append(button);
      }
    }
    if (facebook) {
      const link = document.createElement('a');
      link.href = 'https://www.facebook.com/messages/';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Mở tin nhắn trong tab mới';
      dialog.append(link);
    }
    shadow.append(style, dialog);
    document.documentElement.append(host);
    // Remove the wrapper when the dialog is discarded.
    dialog.addEventListener('close', () => host.remove(), { once: true });
    dialog.showModal();
  }

  function stop() {
    controller.abort();
    clearInterval(timer);
    chrome.runtime.onMessage.removeListener(receive);
    delete scope.timeFenceRefresh;
    closeDialog();
    setWarning(0);
  }

  function receive(message: { type?: string }) {
    if (message.type === 'stop') stop();
    if (message.type === 'refresh') void pulse();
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
      intentReady = false;
      wasExempt = exempt;
    }
    try {
      const { value } = await chrome.runtime.sendMessage({
        type: 'pulse', seq: ++seq, at, visible, lastInput, exempt, intentReady,
        playing: media && videoAdvancing(at, visible),
      }) ?? {};
      if (signal.aborted) return;
      if (!value) {
        if (++misses >= 3) { closeDialog(); setWarning(0); }
        return;
      }
      misses = 0;
      if (!value.enabled) { stop(); return; }
      media = value.media === true;
      if (!visible || exempt) { closeDialog(); setWarning(0); return; }
      const left = Math.ceil((value.blockUntil - Date.now()) / 1000);
      if (left > 0) {
        if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
        if (signal.aborted) return;
        for (const element of document.querySelectorAll('video,audio')) (element as HTMLMediaElement).pause();
        showDialog('block', facebook);
        if (status) status.textContent = `Dùng lại sau ${Math.floor(left / 60)} phút ${left % 60} giây.`;
      } else if (value.intent && !intentReady) {
        showDialog('intent', facebook);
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
    }
  }

  function schedule() {
    clearInterval(timer);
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
    window.addEventListener('popstate', () => void pulse(), { signal });
    scope.timeFenceRefresh = () => void pulse();
    schedule();
  }).catch(stop);
})();
