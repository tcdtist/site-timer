import { hostname, type Limit, type Method, type Site } from './sites.js';
import { currentHost, grant, request, type SiteView } from './popup-client.js';

// Use the preferred width only for the browser-owned action popup.
if (chrome.extension.getViews({ type: 'popup' }).includes(window)) {
  document.documentElement.classList.add('toolbar-popup');
}

type NumericKey = 'session' | 'cooldown' | 'daily' | 'reset';
let sites: SiteView[] = [];
let selected = '';
let writing = false;
let revision = 0;
let dragged = '';
const labelFor = (host: string) => host === 'facebook.com' ? 'Facebook' : host === 'youtube.com' ? 'YouTube' : host;
const byId=<T extends HTMLElement>(id:string)=>document.getElementById(id) as T;
const tabs=byId<HTMLDivElement>('site-tabs');
const dialog=byId<HTMLDialogElement>('site-dialog');
const form=byId<HTMLFormElement>('site-form');
const allSites=byId<HTMLDivElement>('all-sites');
const input=byId<HTMLInputElement>('domain-input');
const method=byId<HTMLSelectElement>('method-select');
const idle=byId<HTMLSelectElement>('idle-select');
const current=()=>sites.find(site=>site.host===selected);
const btn=(label:string, text:string, click:()=>void)=>{
  const b=document.createElement('button'); b.type='button'; b.textContent=text;
  b.setAttribute('aria-label',label);b.addEventListener('click',click);return b;
};
function ensureSelectedVisible() {
  const active=tabs.querySelector<HTMLElement>('[aria-selected="true"]');if(!active)return;
  const item=active.getBoundingClientRect(), strip=tabs.getBoundingClientRect();
  if(item.right>strip.right-2)tabs.scrollLeft+=item.right-strip.right+2;
  else if(item.left<strip.left+2)tabs.scrollLeft-=strip.left+2-item.left;
}
function choose(host:string,focus=false) {
  selected=host;render();
  if(focus) tabs.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
  ensureSelectedVisible();
}
function showError(message: string) {
  byId(dialog.open ? 'dialog-error' : 'popup-error').textContent = message;
}

async function write(message: object, nextHost = selected, after?: () => void) {
  if (writing) return;
  writing = true;
  revision++;
  showError('');
  try {
    sites = await request(message);
    selected = sites.some(site => site.host === nextHost)
      ? nextHost : sites.find(site => site.pinned)?.host ?? sites[0]?.host ?? '';
    render();
    void refreshScope();
    after?.();
  } catch (error) {
    showError(error instanceof Error ? error.message : 'Không thể lưu thay đổi.');
  } finally {
    revision++;
    writing = false;
  }
}

const update = (site: Site, patch: Partial<Site>, after?: () => void) =>
  write({ type: 'update', host: site.host, patch }, selected, after);
const move = (host: string, target: string) =>
  write({ type: 'move', host, target }, host, () => choose(host, true));

function renderTabs() {
  tabs.replaceChildren();
  for(const site of sites.filter(s=>s.pinned)) {
    const nameText = labelFor(site.host);
    const b=btn(nameText,'',()=>choose(site.host,true)); b.className='site-tab';
    b.id='tab-'+site.host; b.setAttribute('role','tab'); b.setAttribute('aria-controls','panel');
    b.setAttribute('aria-selected',String(site.host===selected));b.tabIndex=site.host===selected?0:-1;
    b.title=site.host;
    b.draggable = true;
    b.addEventListener('dragstart', event => {
      dragged = site.host;
      event.dataTransfer?.setData('text/plain', site.host);
    });
    b.addEventListener('dragend', () => { dragged = ''; });
    b.addEventListener('dragover', event => { if (dragged) event.preventDefault(); });
    b.addEventListener('drop', event => {
      event.preventDefault();
      if (dragged && dragged !== site.host) void move(dragged, site.host);
      dragged = '';
    });
    const mark=document.createElement('span');mark.className='site-mark';mark.setAttribute('aria-hidden','true');
    if(site.host==='facebook.com') {mark.classList.add('facebook');mark.textContent='f'}
    else if(site.host==='youtube.com')mark.classList.add('youtube');
    else mark.textContent=nameText[0].toUpperCase();
    const name=document.createElement('span');name.className='site-name';name.textContent=nameText;
    b.append(mark,name);tabs.append(b);
  }
}
function row(site:Site,label:string,key:NumericKey,min:number,max:number,step=5) {
  const el=document.createElement('div');el.className='setting-row';
  const text=document.createElement('span');text.className='setting-label';text.textContent=label;
  const stepper=document.createElement('div');stepper.className='stepper';
  const value=document.createElement('output');value.setAttribute('aria-label',label);
  value.textContent=key==='reset'?String(site[key]).padStart(2,'0')+':00':site[key]+' phút';
  const change = (delta: number) => void update(site, {
    [key]: Math.min(max, Math.max(min, site[key] + delta)),
  }, () => document.getElementById('step-' + key + '-' + (delta > 0 ? 'up' : 'down'))?.focus());
  const down=btn('Giảm '+label,'−',()=>change(-step));down.id='step-'+key+'-down';down.disabled=site[key]<=min;
  const up=btn('Tăng '+label,'+',()=>change(step));up.id='step-'+key+'-up';up.disabled=site[key]>=max;
  stepper.append(down,value,up);el.append(text,stepper);return el;
}
function renderPanel() {
  const site=current();const panel=byId('panel');panel.hidden=!site;byId('empty').hidden=!!site;
  byId<HTMLButtonElement>('unpin').disabled=!site||!site.pinned;
  if(!site)return;
  panel.setAttribute('aria-labelledby','tab-'+site.host);
  byId('hostname').textContent=site.host;
  renderTimer(site);
  byId('enable').hidden = site.granted;
  byId<HTMLInputElement>('intent').checked = site.intent;
  document.querySelectorAll<HTMLButtonElement>('[data-limit]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.limit===site.limit)));
  const rows=byId('limit-rows');rows.replaceChildren();
  if(site.limit!=='daily')rows.append(row(site,'Thời gian sử dụng','session',5,240),row(site,'Nghỉ bắt buộc','cooldown',5,240));
  if(site.limit!=='session')rows.append(row(site,'Hạn mức mỗi ngày','daily',5,480),row(site,'Đặt lại lúc','reset',0,23,1));
  method.value=site.method;idle.value=String(site.idle);byId('idle-row').hidden=site.method!=='interaction';
}
function renderTimer(site: SiteView) {
  const blocked = Math.max(0, site.blockUntil - Date.now());
  const seconds = Math.ceil((blocked || site.remaining) / 1000);
  const duration = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
  byId('timer').textContent = site.granted ? duration : '—';
  byId('timer-caption').textContent = !site.granted ? 'Chưa cấp quyền truy cập'
    : blocked ? 'Thời gian đến khi mở lại'
    : site.active ? 'Đang tính giờ' : 'Đang tạm dừng';
}

function render() { renderTabs(); renderPanel(); ensureSelectedVisible(); }
function openAdd(){
  byId('dialog-error').textContent = '';
  byId('use-current').hidden = true;
  allSites.hidden = true;
  form.querySelector('label')!.hidden = false;
  input.hidden = false;
  input.value = '';
  byId('dialog-title').textContent = 'Thêm trang web';
  (form.querySelector('button[type=submit]') as HTMLElement).hidden=false;
  if (!dialog.open) dialog.showModal();
  input.focus();
  void currentHost().then(host => {
    if (!host || !dialog.open || form.hidden || input.hidden) return;
    const useCurrent = byId<HTMLButtonElement>('use-current');
    useCurrent.hidden = false;
    useCurrent.onclick = () => { input.value = host; input.focus(); };
  }).catch(() => undefined);
}
function openList(){
  byId('dialog-error').textContent = '';
  byId('use-current').hidden = true;
  byId('dialog-title').textContent = 'Tất cả trang web';
  allSites.hidden = false;
  form.querySelector('label')!.hidden = true;
  input.hidden = true;
  // Keep the close button accessible; hide only form fields.
  (form.querySelector('button[type=submit]') as HTMLElement).hidden=true;
  allSites.replaceChildren();
  for(const site of sites){
    const r=document.createElement('div');r.className='site-list-row';const name=document.createElement('span');name.textContent=site.host;
    const b = btn(site.pinned ? 'Mở ' + site.host : 'Ghim ' + site.host, site.pinned ? 'Mở' : 'Ghim', () => {
      if (site.pinned) { dialog.close(); choose(site.host, true); }
      else void write({ type: 'update', host: site.host, patch: { pinned: true } }, site.host,
        () => { dialog.close(); choose(site.host, true); });
    });
    const remove = btn('Xóa ' + site.host, 'Xóa', () => {
      if (confirm(`Xóa giới hạn cho ${site.host}?`)) {
        void write({ type: 'remove', host: site.host }, selected, openList);
      }
    });
    r.append(name, b, remove);
    allSites.append(r);
  }
  if(!sites.length)allSites.textContent='Chưa có trang nào.';
  allSites.append(btn('Thêm trang web','+ Thêm trang',openAdd));
  if(!dialog.open)dialog.showModal();
}
async function enableAndAdd(host: string) {
  if (writing) return;
  writing = true;
  try {
    if (!await grant(host)) { showError('Quyền đã bị từ chối. Bạn có thể thử lại.'); return; }
  } catch (error) {
    console.warn('Site access request failed', error);
    showError('Không thể xin quyền. Hãy mở lại popup và thử lại.');
    return;
  } finally {
    writing = false;
  }
  await write({ type: 'add', host }, host, () => { if (dialog.open) dialog.close(); choose(host, true); });
}

form.addEventListener('submit', event => {
  event.preventDefault();
  const host = hostname(input.value);
  if (!host) { showError('Vui lòng nhập tên miền hợp lệ. Messenger được miễn giới hạn.'); return; }
  void enableAndAdd(host);
});
byId('enable').addEventListener('click', () => { const site = current(); if (site) void enableAndAdd(site.host); });
byId('close-dialog').addEventListener('click', () => dialog.close());
byId('add').addEventListener('click', openAdd);
byId('empty-add').addEventListener('click', openAdd);
byId('menu').addEventListener('click', openList);
byId('unpin').addEventListener('click', () => {
  const site = current();
  if (site) void write({ type: 'update', host: site.host, patch: { pinned: false } },
    sites.find(item => item.pinned && item !== site)?.host ?? '');
});
document.querySelectorAll<HTMLButtonElement>('[data-limit]').forEach(b => b.addEventListener('click', () => {
  const site = current();
  if (site) void update(site, { limit: b.dataset.limit as Limit });
}));
method.addEventListener('change', () => { const site = current(); if (site) void update(site, { method: method.value as Method }); });
idle.addEventListener('change', () => { const site = current(); if (site) void update(site, { idle: Number(idle.value) }); });
const intent = byId<HTMLInputElement>('intent');
intent.addEventListener('change', () => { const site = current(); if (site) void update(site, { intent: intent.checked }); });
tabs.addEventListener('keydown',event=>{
  if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
  const pinned=sites.filter(s=>s.pinned);if(!pinned.length)return;
  event.preventDefault();const index=pinned.findIndex(s=>s.host===selected);
  const next=event.key==='Home'?0:event.key==='End'?pinned.length-1:(index+(event.key==='ArrowRight'?1:-1)+pinned.length)%pinned.length;
  if (event.altKey && ['ArrowLeft', 'ArrowRight'].includes(event.key) && index >= 0) {
    const target = pinned[index + (event.key === 'ArrowRight' ? 1 : -1)];
    if (target) void move(selected, target.host);
  } else choose(pinned[next].host, true);
});
async function refresh() {
  if (writing) return;
  const snapshot = revision;
  try {
    const next = await request({ type: 'view' });
    if (writing || snapshot !== revision) return;
    const firstLoad = !sites.length;
    sites = next;
    if (!current()) selected = sites.find(site => site.pinned)?.host ?? sites[0]?.host ?? '';
    const site = current();
    if (firstLoad || !site) render();
    else {
      renderTimer(site);
      byId('enable').hidden = site.granted;
    }
  } catch (error) {
    showError(error instanceof Error ? error.message : 'Không thể tải giới hạn.');
  }
}
void refresh();
setInterval(() => void refresh(), 1000);
new ResizeObserver(ensureSelectedVisible).observe(tabs);

type ScopeView = {
  mode: 'sites' | 'tabs';
  picks: Array<{ id: number; host: string }>;
  current?: { id: number; host: string };
};

const trackingMode = byId<HTMLSelectElement>('tracking-mode');
const pickTab = byId<HTMLButtonElement>('pick-tab');
let scopePending = 0;
let scopeWriting = false;
let scope: ScopeView | undefined;

function renderScope(view: ScopeView) {
  const focusedPick = document.activeElement?.getAttribute('data-pick-id');
  scope = view;
  trackingMode.value = view.mode;
  trackingMode.disabled = false;
  byId('tab-scope').hidden = view.mode !== 'tabs';
  if (view.mode !== 'tabs') return;
  const picked = view.current && view.picks.some(tab => tab.id === view.current?.id);
  pickTab.hidden = !view.current;
  pickTab.textContent = picked ? 'Bỏ tab này' : 'Chọn tab này';
  byId('tab-status').textContent = view.current
    ? view.current.host + (picked ? ' · Đã chọn' : ' · Chưa chọn')
    : 'Mở tab thuộc một site đã cấp quyền.';
  byId('picked-summary').textContent = `${view.picks.length} tab đã chọn`;
  const list = byId('picked-list');
  list.replaceChildren(...view.picks.map(({ id, host }, index) => {
    const row = document.createElement('li');
    const title = document.createElement('span');
    title.textContent = host;
    const remove = btn(`Bỏ tab ${index + 1} · ${host}`, 'Bỏ', () =>
      void refreshScope({ type: 'unpick', id }));
    remove.dataset.pickId = String(id);
    row.append(title, remove);
    return row;
  }));
  if (focusedPick) {
    (list.querySelector<HTMLButtonElement>(`[data-pick-id="${focusedPick}"]`) ??
      byId('picked-summary')).focus();
  }
}

async function refreshScope(message: object = { type: 'scope' }) {
  if (scopeWriting) return;
  const mutating = 'type' in message && message.type !== 'scope';
  const revision = ++scopePending;
  scopeWriting = mutating;
  if (mutating) showError('');
  try {
    const next = await request<ScopeView>(message);
    if (scopePending === revision) renderScope(next);
  } catch (error) {
    if (scopePending !== revision) return;
    if (scope) renderScope(scope);
    showError(error instanceof Error ? error.message : 'Không thể cập nhật phạm vi.');
  } finally {
    if (mutating) scopeWriting = false;
  }
}

trackingMode.addEventListener('change', () =>
  void refreshScope({ type: 'scope-mode', mode: trackingMode.value }));
pickTab.addEventListener('click', () => {
  const id = scope?.current?.id;
  if (id !== undefined) {
    const type = scope?.picks.some(tab => tab.id === id) ? 'unpick' : 'pick';
    void refreshScope({ type, id });
  }
});
chrome.tabs.onActivated.addListener(() => void refreshScope());
chrome.tabs.onRemoved.addListener(id => {
  if (scope?.picks.some(tab => tab.id === id)) void refreshScope();
});
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if ((tab.active && change.status === 'complete') ||
      (change.url && scope?.picks.some(pick => pick.id === id))) {
    void refreshScope();
  }
});
chrome.permissions.onAdded.addListener(() => void refreshScope());
chrome.permissions.onRemoved.addListener(() => void refreshScope());
void refreshScope();
