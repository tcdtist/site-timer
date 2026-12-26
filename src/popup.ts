/** Visual prototype only. Real storage, permission and accounting belong to the worker. */
type Limit = 'session' | 'daily' | 'both';
type Method = 'interaction' | 'media' | 'focus';
type Site = { host: string; name: string; pinned: boolean; limit: Limit; session: number; cooldown: number; daily: number; reset: number; method: Method; idle: number };
type NumericKey = 'session' | 'cooldown' | 'daily' | 'reset';
const defaults: Omit<Site,'host'|'name'> = {pinned:true,limit:'session',session:10,cooldown:30,daily:60,reset:6,method:'interaction',idle:90};
const sites: Site[] = [
  {...defaults,host:'facebook.com',name:'Facebook'},
  {...defaults,host:'youtube.com',name:'YouTube',limit:'daily',method:'media'},
];
let selected=sites[0].host;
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
function renderTabs() {
  tabs.replaceChildren();
  for(const site of sites.filter(s=>s.pinned)) {
    const b=btn(site.name,'',()=>choose(site.host,true)); b.className='site-tab';
    b.id='tab-'+site.host; b.setAttribute('role','tab'); b.setAttribute('aria-controls','panel');
    b.setAttribute('aria-selected',String(site.host===selected));b.tabIndex=site.host===selected?0:-1;
    b.title=site.host;
    const mark=document.createElement('span');mark.className='site-mark';mark.setAttribute('aria-hidden','true');
    if(site.host==='facebook.com') {mark.classList.add('facebook');mark.textContent='f'}
    else if(site.host==='youtube.com')mark.classList.add('youtube');
    else mark.textContent=site.name[0].toUpperCase();
    const name=document.createElement('span');name.className='site-name';name.textContent=site.name;
    b.append(mark,name);tabs.append(b);
  }
}
function row(site:Site,label:string,key:NumericKey,min:number,max:number,step=5) {
  const el=document.createElement('div');el.className='setting-row';
  const text=document.createElement('span');text.className='setting-label';text.textContent=label;
  const stepper=document.createElement('div');stepper.className='stepper';
  const value=document.createElement('output');value.setAttribute('aria-label',label);
  value.textContent=key==='reset'?String(site[key]).padStart(2,'0')+':00':site[key]+' phút';
  const change=(delta:number)=>{site[key]=Math.min(max,Math.max(min,site[key]+delta));renderPanel();document.getElementById('step-'+key+'-'+(delta>0?'up':'down'))?.focus()};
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
  const minutes=site.limit==='daily'?site.daily:site.limit==='both'?Math.min(site.session,site.daily):site.session;
  byId('timer').textContent=String(minutes).padStart(2,'0')+':00';
  byId('timer-caption').textContent=site.limit==='daily'?'Hạn mức mỗi ngày':site.limit==='both'?'Hạn mức hiện tại':'Hạn mức mỗi phiên';
  document.querySelectorAll<HTMLButtonElement>('[data-limit]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.limit===site.limit)));
  const rows=byId('limit-rows');rows.replaceChildren();
  if(site.limit!=='daily')rows.append(row(site,'Thời gian sử dụng','session',5,240),row(site,'Nghỉ bắt buộc','cooldown',5,240));
  if(site.limit!=='session')rows.append(row(site,'Hạn mức mỗi ngày','daily',5,480),row(site,'Đặt lại lúc','reset',0,23,1));
  method.value=site.method;idle.value=String(site.idle);byId('idle-row').hidden=site.method!=='interaction';
}
function render(){renderTabs();renderPanel()}
function openAdd(){
  form.hidden=false;allSites.hidden=true;byId('dialog-title').textContent='Thêm trang web';
  form.querySelector('label')!.removeAttribute('hidden');input.hidden=false;byId('error').hidden=false;
  (form.querySelector('button[type=submit]') as HTMLElement).hidden=false;
  byId('error').textContent='';input.value='';form.querySelector('button[type=submit]')?.removeAttribute('disabled');
  if(!dialog.open)dialog.showModal();input.focus();
}
function openList(){
  form.hidden=false;byId('dialog-title').textContent='Tất cả trang web';allSites.hidden=false;
  // Keep the close button accessible; hide only form fields.
  form.querySelector('label')!.setAttribute('hidden','');input.hidden=true;byId('error').hidden=true;
  (form.querySelector('button[type=submit]') as HTMLElement).hidden=true;
  allSites.replaceChildren();
  for(const site of sites){
    const r=document.createElement('div');r.className='site-list-row';const name=document.createElement('span');name.textContent=site.host;
    const b=btn(site.pinned?'Mở '+site.host:'Ghim '+site.host,site.pinned?'Mở':'Ghim',()=>{site.pinned=true;dialog.close();choose(site.host,true);});
    r.append(name,b);allSites.append(r);
  }
  if(!sites.length)allSites.textContent='Chưa có trang nào.';
  allSites.append(btn('Thêm trang web','+ Thêm trang',openAdd));
  if(!dialog.open)dialog.showModal();
}
dialog.addEventListener('close',()=>{
  form.querySelector('label')!.removeAttribute('hidden');input.hidden=false;byId('error').hidden=false;
  (form.querySelector('button[type=submit]') as HTMLElement).hidden=false;
});
form.addEventListener('submit',event=>{
  event.preventDefault();
  let host=input.value.trim().toLowerCase();
  try {
    const url=new URL(host.includes('://')?host:'https://'+host);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.port)throw Error();
    host=url.hostname.replace(/^www\./,'');
    if(!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host))throw Error();
  } catch {byId('error').textContent='Vui lòng nhập tên miền hợp lệ.';return}
  const found=sites.find(s=>s.host===host);
  if(found)found.pinned=true;
  else sites.push({...defaults,host,name:host});
  dialog.close();choose(host,true);
});
byId('close-dialog').addEventListener('click',()=>dialog.close());
byId('add').addEventListener('click',openAdd);byId('empty-add').addEventListener('click',openAdd);byId('menu').addEventListener('click',openList);
byId('unpin').addEventListener('click',()=>{const site=current();if(!site)return;site.pinned=false;selected=sites.find(s=>s.pinned)?.host??'';render()});
document.querySelectorAll<HTMLButtonElement>('[data-limit]').forEach(b=>b.addEventListener('click',()=>{const site=current();if(site){site.limit=b.dataset.limit as Limit;renderPanel()}}));
method.addEventListener('change',()=>{const site=current();if(site){site.method=method.value as Method;renderPanel()}});
idle.addEventListener('change',()=>{const site=current();if(site)site.idle=Number(idle.value)});
tabs.addEventListener('keydown',event=>{
  if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
  const pinned=sites.filter(s=>s.pinned);if(!pinned.length)return;
  event.preventDefault();const index=pinned.findIndex(s=>s.host===selected);
  const next=event.key==='Home'?0:event.key==='End'?pinned.length-1:(index+(event.key==='ArrowRight'?1:-1)+pinned.length)%pinned.length;
  choose(pinned[next].host,true);
});
render();
new ResizeObserver(ensureSelectedVisible).observe(tabs);
