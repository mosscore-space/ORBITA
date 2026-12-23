/* =========================================================
   Part 0: Boot
   ---------------------------------------------------------
   Login now happens on index.html. By the time app.html loads
   this file, auth.js has already checked isAuthed() and
   redirected back to index.html if not — see app.html.
   ========================================================= */
async function boot(){
  document.getElementById('main').innerHTML = '<div class="empty"><div class="t">Loading Orbita…</div></div>';
  await loadState();
  render();
  startClock();
}
/* =========================================================
   ORBITA — personal finance
   Part 1: data model, storage, utilities
   ========================================================= */
const STORAGE_KEY = 'orbita-state-v1';
const CURRENCIES = ['MVR','USD','EUR'];
const uid = (p) => (p||'id') + '_' + Math.random().toString(36).slice(2,9) + Date.now().toString(36).slice(-4);

function defaultState(){
  return {
    version: 1,
    settings: {
      accountTypes: ['Salary Account','Savings Account','Sinking Fund','Spending Account','Credit Card'],
      exchangeRates: { USD: 15.42, EUR: null },
      monthlyBudget: 0,
      incomeCodes: ['salary','bonus'],
      financialMonthStartDay: 28, // a transaction dated on/after this day counts toward NEXT month (pay-period-based "month")
      usdConversion: { mvrAmount: 3084, usdAmount: 200 }, // default amounts for the monthly MVR→USD conversion
    },
    tagGroups: [
      { id: uid('tg'), name:'Shop', savings:false, places:[], purposes:[] },
      { id: uid('tg'), name:'Subscription', savings:false, places:[], purposes:[] },
      { id: uid('tg'), name:'Internal Transfer', savings:false, excludeFromSpending:true, places:[], purposes:[] },
    ],
    accounts: [],
    liabilities: [],
  };
}

var state = defaultState();
var saveTimer = null;
var dataReady = false;
var githubSyncTimer = null;
var githubFileSha = null;
var githubLastSync = null; // {ok, time, message}
var githubSyncInFlight = false;

/* ---------------- local storage (always on, this device only) ---------------- */
function mergeIntoState(parsed){
  state = Object.assign(defaultState(), parsed);
  state.settings = Object.assign(defaultState().settings, parsed.settings||{});
  // migrate the old single-day-cutoff setting name to the new, more general one
  if(state.settings.salaryCutoffDay && !(parsed.settings && parsed.settings.financialMonthStartDay)){
    state.settings.financialMonthStartDay = state.settings.salaryCutoffDay;
  }
  delete state.settings.salaryCutoffDay;
  if(!state.tagGroups || !state.tagGroups.length) state.tagGroups = defaultState().tagGroups;
  // migrate tag groups into the current shape: independent Places and Purposes
  // lists per group, selected together on a transaction (placeId + purposeId),
  // rather than one nested inside the other.
  state.tagGroups.forEach(g => {
    if(g.places || g.purposes) return; // already current shape
    g.places = [];
    g.purposes = [];
    const entryToPurpose = {}; // old entry id -> new purpose id, for migrating transactions below
    if(g.subcategories){
      // one level up: group -> subcategory -> entry (each entry was BOTH a
      // place and implicitly scoped to one purpose = its subcategory's name)
      const purposeByName = {};
      for(const sub of g.subcategories){
        const key = sub.name.trim().toLowerCase();
        if(!purposeByName[key]) purposeByName[key] = { id: uid('purp'), name: sub.name };
        for(const e of (sub.entries||[])){
          g.places.push({ id: e.id, name: e.name, matches: e.matches||[] }); // keep the id — transactions reference it
          entryToPurpose[e.id] = purposeByName[key].id;
        }
      }
      g.purposes = Object.values(purposeByName);
      delete g.subcategories;
    } else if(g.entries){
      // oldest shape: group -> entry directly (no purpose distinction existed yet)
      for(const e of g.entries) g.places.push({ id: e.id, name: e.name, matches: e.matches||[] });
      delete g.entries;
    }
    // carry every transaction's old tagEntryId (now a placeId) forward, and
    // attach whichever purpose that entry used to imply, if any
    for(const acc of (state.accounts||[])){
      for(const tx of (acc.transactions||[])){
        if(tx.tagGroupId === g.id && tx.tagEntryId){
          tx.placeId = tx.tagEntryId;
          tx.purposeId = entryToPurpose[tx.tagEntryId] || null;
          delete tx.tagEntryId;
        }
      }
    }
  });
  // one-time rename: the monthly MVR→USD conversion used to auto-create a
  // place first called "USD Conversion", then "BML Staff Dollar Support" —
  // settle on "Staff Usd Exchange". Make sure it exists (with its match
  // keyword) even if you've never clicked "Convert to USD" yet, and
  // retroactively tag any existing, currently-untagged "STAFF USD" import
  // — covers statements imported before this feature/tag ever existed.
  let itGroup = state.tagGroups.find(g => g.name === 'Internal Transfer');
  if(!itGroup){
    itGroup = { id: uid('tg'), name:'Internal Transfer', savings:false, excludeFromSpending:true, places:[], purposes:[] };
    state.tagGroups.push(itGroup);
  }
  itGroup.places = itGroup.places || [];
  let usdPlace = itGroup.places.find(p => p.name==='USD Conversion' || p.name==='BML Staff Dollar Support' || p.name==='Staff Usd Exchange');
  if(usdPlace){
    usdPlace.name = 'Staff Usd Exchange';
    usdPlace.matches = usdPlace.matches || [];
    if(!usdPlace.matches.some(m=>m.toUpperCase()==='STAFF USD')) usdPlace.matches.push('STAFF USD');
  } else {
    usdPlace = { id: uid('te'), name:'Staff Usd Exchange', matches:['STAFF USD'] };
    itGroup.places.push(usdPlace);
  }
  applyPlaceToMatchingTransactions(itGroup.id, usdPlace.id, null);
  // one-time: every credit transaction already recognized as income
  // (isIncome, from a code in Settings' income codes) but still untagged
  // gets tagged "Salary" automatically — covers statements imported before
  // this existed. New ones are tagged live from here on (see commitImport /
  // openNewTxModal), and purpose is always left for you to pick by hand.
  const { group: incomeGroup, place: salaryPlace } = findOrCreateSalaryPlace();
  for(const acc of (state.accounts||[])){
    for(const tx of (acc.transactions||[])){
      if(tx.credit>0 && tx.isIncome && !tx.tagGroupId){
        tx.tagGroupId = incomeGroup.id; tx.placeId = salaryPlace.id;
      }
    }
  }
}
function loadLocal(){
  try{
    const raw = localStorage.getItem(STORAGE_KEY);
    if(raw) mergeIntoState(JSON.parse(raw));
    return true;
  }catch(e){ return false; }
}
function saveLocal(){
  try{ localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); return true; }
  catch(e){ console.error('Orbita local save failed', e); return false; }
}

/* ---------------- GitHub private-repo sync (opt-in, configured in Settings) ----------------
   Nothing here is ever hardcoded or shipped in this file. The owner/repo/token are
   typed into Settings by whoever uses this copy of the app, and live only in this
   browser's localStorage — they are never part of the page's source. */
const GH_CFG_KEY = 'orbita-github-cfg';
function loadGithubConfig(){
  try{ return JSON.parse(localStorage.getItem(GH_CFG_KEY) || 'null'); }catch(e){ return null; }
}
function saveGithubConfig(cfg){ localStorage.setItem(GH_CFG_KEY, JSON.stringify(cfg)); }
function clearGithubConfig(){ localStorage.removeItem(GH_CFG_KEY); githubFileSha = null; }

function utf8ToBase64(str){
  const bytes = new TextEncoder().encode(str);
  let bin = ''; bytes.forEach(b => bin += String.fromCharCode(b));
  return btoa(bin);
}
function base64ToUtf8(b64){
  const bin = atob((b64||'').replace(/\n/g,''));
  const bytes = new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
function githubContentsUrl(cfg){
  return `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodeURIComponent(cfg.path||'orbita-data.json')}`;
}
async function githubFetchFile(cfg){
  const res = await fetch(githubContentsUrl(cfg), {
    headers:{ 'Authorization':`Bearer ${cfg.token}`, 'Accept':'application/vnd.github+json' }
  });
  if(res.status===404) return null;
  if(!res.ok) throw new Error(`GitHub responded ${res.status}`);
  return res.json();
}
async function githubLoadState(cfg){
  const data = await githubFetchFile(cfg);
  if(!data) return null;
  githubFileSha = data.sha;
  return JSON.parse(base64ToUtf8(data.content));
}
async function githubSaveState(cfg){
  const body = { message: 'Orbita save '+new Date().toISOString(), content: utf8ToBase64(JSON.stringify(state)) };
  if(githubFileSha) body.sha = githubFileSha;
  let res = await fetch(githubContentsUrl(cfg), {
    method:'PUT',
    headers:{ 'Authorization':`Bearer ${cfg.token}`, 'Accept':'application/vnd.github+json', 'Content-Type':'application/json' },
    body: JSON.stringify(body)
  });
  if(res.status===409){ // our sha was stale — refetch once and retry
    const fresh = await githubFetchFile(cfg);
    if(fresh){ githubFileSha = fresh.sha; body.sha = fresh.sha;
      res = await fetch(githubContentsUrl(cfg), {
        method:'PUT',
        headers:{ 'Authorization':`Bearer ${cfg.token}`, 'Accept':'application/vnd.github+json', 'Content-Type':'application/json' },
        body: JSON.stringify(body)
      });
    }
  }
  if(!res.ok){ const t = await res.text().catch(()=>''); throw new Error(`GitHub save failed (${res.status}) ${t.slice(0,180)}`); }
  const data = await res.json();
  githubFileSha = data.content.sha;
}
async function githubTestConnection(cfg){
  const data = await githubFetchFile(cfg);
  return { exists: !!data };
}

/* ---------------- combined load/save ---------------- */
async function loadState(){
  loadLocal(); // fast local cache first, always available offline
  const cfg = loadGithubConfig();
  if(cfg && cfg.token && cfg.owner && cfg.repo){
    try{
      const remote = await githubLoadState(cfg);
      if(remote) mergeIntoState(remote);
      githubLastSync = { ok:true, time:new Date().toISOString() };
    }catch(e){
      githubLastSync = { ok:false, time:new Date().toISOString(), message:e.message };
      console.warn('Orbita: GitHub load failed, using local copy instead —', e.message);
    }
  }
  dataReady = true;
}

function scheduleSave(){
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 350);
}
async function saveNow(){
  if(!saveLocal()) toast('Could not save — your browser storage may be full', 'error');
  const cfg = loadGithubConfig();
  if(cfg && cfg.token && cfg.autoSync){
    clearTimeout(githubSyncTimer);
    githubSyncTimer = setTimeout(async ()=>{
      githubSyncInFlight = true;
      if(typeof updateStatusBar==='function') updateStatusBar();
      try{ await githubSaveState(cfg); githubLastSync = { ok:true, time:new Date().toISOString() }; }
      catch(e){ githubLastSync = { ok:false, time:new Date().toISOString(), message:e.message }; toast('GitHub sync failed — your data is still saved locally', 'error'); }
      githubSyncInFlight = false;
      if(typeof updateStatusBar==='function') updateStatusBar();
      if(route.view==='settings') render();
    }, 1400);
  }
}

/* ---------------- formatting helpers ---------------- */
function fmtMoney(n, cur){
  const v = (Math.round((n||0)*100)/100);
  const neg = v < 0;
  const abs = Math.abs(v).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
  return (neg?'-':'') + (cur?cur+' ':'') + abs;
}
function fmtDate(iso){
  if(!iso) return '';
  const d = new Date(iso+'T00:00:00');
  if(isNaN(d)) return iso;
  return d.toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'});
}
function monthKey(iso){ return (iso||'').slice(0,7); }
function attributedMonthKey(iso){
  // This is Orbita's whole "financial month" concept: any transaction dated
  // on/after settings.financialMonthStartDay belongs to NEXT month, not the
  // calendar month it actually landed in (e.g. a pay-period that starts the
  // 28th — spending AND income alike shift forward together).
  const mk = monthKey(iso);
  if(!mk) return mk;
  const day = Number((iso||'').slice(8,10));
  const cutoff = state.settings.financialMonthStartDay || 28;
  if(!day || day < cutoff) return mk;
  const [y,m] = mk.split('-').map(Number);
  const d = new Date(y, m, 1); // JS month index m = the (m+1)th month, i.e. next month
  return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0');
}
function todayIso(){ return new Date().toISOString().slice(0,10); }
function currentMonthKey(){ return todayIso().slice(0,7); }
function monthLabel(mk){
  const [y,m] = mk.split('-').map(Number);
  return new Date(y, m-1, 1).toLocaleDateString('en-US',{month:'short',year:'numeric'});
}
function escapeHtml(s){
  return String(s==null?'':s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function cleanCsvField(raw){
  if(raw==null) return '';
  let s = String(raw).trim();
  const m = s.match(/^="(.*)"$/s);
  if(m) return m[1].trim();
  return s.trim();
}
function toIsoDate(s){
  // input like 2026/03/29 -> 2026-03-29
  if(!s) return '';
  const t = s.trim().replace(/\./g,'/').replace(/-/g,'/');
  const parts = t.split('/');
  if(parts.length===3){
    let [y,mo,da] = parts;
    if(y.length!==4){ // maybe dd/mm/yyyy
      [da,mo,y] = parts;
    }
    return `${y.padStart(4,'0')}-${mo.padStart(2,'0')}-${da.padStart(2,'0')}`;
  }
  return s;
}
function parseAmount(s){
  if(s==null || s==='') return 0;
  const n = parseFloat(String(s).replace(/,/g,''));
  return isNaN(n) ? 0 : n;
}
function daysBetween(a,b){
  return Math.abs((new Date(a) - new Date(b)) / 86400000);
}

/* ---------------- toasts ---------------- */
function toast(msg, kind){
  const root = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' '+kind : '');
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(()=>{ el.style.transition='opacity .25s'; el.style.opacity='0'; setTimeout(()=>el.remove(),250); }, 3200);
}

/* ---------------- account computations ---------------- */
function getAccount(id){ return state.accounts.find(a=>a.id===id); }
function liveTx(acc){ return (acc.transactions||[]).filter(t=>!t.excluded); }

// Learning a match keyword only ever affected FUTURE transactions (new
// imports, new manual entries) — it never reached back to tag transactions
// already sitting in an account. This does exactly that: given a place's
// current match keywords, tag every existing, currently-UNTAGGED transaction
// whose description matches, across every account. Never overrides a
// transaction that's already tagged with some other place.
function applyPlaceToMatchingTransactions(groupId, placeId, purposeId){
  const g = state.tagGroups.find(x=>x.id===groupId);
  const place = g && (g.places||[]).find(p=>p.id===placeId);
  if(!place || !place.matches || !place.matches.length) return 0;
  let count = 0;
  for(const acc of state.accounts){
    for(const tx of liveTx(acc)){
      if(tx.placeId) continue;
      const desc = (tx.description || tx.altDescription || '').toUpperCase();
      if(!desc) continue;
      if(place.matches.some(m => m && desc.includes(m.toUpperCase()))){
        tx.tagGroupId = groupId;
        tx.placeId = placeId;
        if(purposeId && !tx.purposeId) tx.purposeId = purposeId;
        linkTxToLiabilityIfTagged(acc, tx);
        count++;
      }
    }
  }
  return count;
}

// Detects likely transfers between YOUR OWN accounts that happened through
// the real bank (not through Orbita's own "Transfer funds" tool) — they
// import as two separate, seemingly-unrelated rows (a debit in one account,
// a credit in another) with no way to know they're the same movement. The
// signal that's actually reliable across banks is: same amount, opposite
// direction, close dates, different accounts, same currency. A matching
// description (e.g. your own name on both sides) is a nice extra clue but
// not required, since wording varies. Never auto-applies anything — these
// are candidates for you to confirm or dismiss.
function detectTransferCandidates(){
  const candidates = [];
  const seen = new Set();
  const eligible = (tx) => !tx.transferGroupId && !tx.transferDismissed && !isExcludedFromSpending(tx) && (tx.debit>0 || tx.credit>0);
  for(const accA of state.accounts){
    for(const txA of liveTx(accA)){
      if(!eligible(txA)) continue;
      const isDebitA = txA.debit > 0;
      const amtA = isDebitA ? txA.debit : txA.credit;
      for(const accB of state.accounts){
        if(accB.id === accA.id || accB.currency !== accA.currency) continue;
        for(const txB of liveTx(accB)){
          if(!eligible(txB)) continue;
          const isDebitB = txB.debit > 0;
          if(isDebitA === isDebitB) continue; // need opposite directions to be a transfer
          const amtB = isDebitB ? txB.debit : txB.credit;
          if(Math.abs(amtA - amtB) > 0.01) continue;
          if(daysBetween(txA.date, txB.date) > 3) continue;
          const pairKey = [txA.id, txB.id].sort().join('|');
          if(seen.has(pairKey)) continue;
          seen.add(pairKey);
          candidates.push({ txA, accA, txB, accB, amount: amtA });
        }
      }
    }
  }
  return candidates;
}
function findTxInAccount(accId, txId){
  const acc = getAccount(accId);
  return acc ? acc.transactions.find(t=>t.id===txId) : null;
}

// Some liability repayments are deducted automatically by the bank itself —
// never logged through "Log payment" — so they import as ordinary, unlinked
// transactions. Two independent, optional signals can identify them: the
// destination account number appearing in the description (e.g.
// "To: 7770000252078"), or the transaction's own type/code matching exactly
// (e.g. "Credit Card Payment"). Either one matching is enough. This finds
// every matching, not-yet-linked transaction and links it directly — never
// creates a new transaction, only attaches a payment record to one that's
// already there, so nothing is ever double-counted. Safe to re-run any
// time: it always skips a transaction already linked to ANY liability
// (whether by this sweep or by "Log payment" merging with a real import).
// Every transaction id already claimed by some liability's payment history —
// whether logged by hand, found by the account-number/code sweep below, or
// linked because its tag maps to a liability (linkTxToLiabilityIfTagged) —
// so nothing is ever attached to more than one payment record.
function liabilityLinkedTxIds(){
  const set = new Set();
  for(const l of state.liabilities) for(const p of (l.payments||[])) if(p.txId) set.add(p.txId);
  return set;
}
function linkLiabilityPaymentsByAccountNumber(){
  let count = 0;
  const linkedElsewhere = liabilityLinkedTxIds();
  for(const l of state.liabilities){
    const needle = (l.accountNumber||'').trim().toUpperCase();
    const codeNeedle = (l.matchCode||'').trim().toUpperCase();
    if(!needle && !codeNeedle) continue;
    for(const acc of state.accounts){
      for(const tx of liveTx(acc)){
        if(!tx.debit || linkedElsewhere.has(tx.id) || tx.liabilityLinkDismissed) continue;
        const desc = (tx.description || tx.altDescription || '').toUpperCase();
        const code = (tx.code || '').trim().toUpperCase();
        const matchesAccountNumber = needle && desc.includes(needle);
        const matchesCode = codeNeedle && code === codeNeedle;
        if(!matchesAccountNumber && !matchesCode) continue;
        l.payments = l.payments || [];
        l.payments.push({ id: uid('pay'), date: tx.date, amount: tx.debit, accountId: acc.id, txId: tx.id, autoLinked: true });
        l.totalPaid = (l.totalPaid||0) + tx.debit;
        if(!l.trackingMode && l.totalPaid > l.principal) l.interestPaid = l.totalPaid - l.principal;
        linkedElsewhere.add(tx.id);
        count++;
      }
    }
  }
  return count;
}

// A tag PLACE can be associated with a specific liability (set in Settings,
// next to that place). From then on, tagging any transaction with that place
// — by hand, via the retroactive "Apply" sweep, or automatically on import —
// is treated as a payment against that liability: a payment record is
// attached to the existing transaction (never a new one) and Remaining drops
// accordingly. Only debits count, and a transaction already linked to any
// liability (by any mechanism) is left alone. Returns true if it linked.
function linkTxToLiabilityIfTagged(acc, tx){
  if(!tx || !(tx.debit>0) || !tx.placeId || !tx.tagGroupId) return false;
  const g = state.tagGroups.find(x=>x.id===tx.tagGroupId);
  const place = g && (g.places||[]).find(p=>p.id===tx.placeId);
  if(!place || !place.linkedLiabilityId) return false;
  const l = state.liabilities.find(x=>x.id===place.linkedLiabilityId);
  if(!l) return false;
  if(liabilityLinkedTxIds().has(tx.id)) return false;
  l.payments = l.payments || [];
  l.payments.push({ id: uid('pay'), date: tx.date, amount: tx.debit, accountId: acc.id, txId: tx.id, autoLinked: true, viaPlaceTag: true });
  l.totalPaid = (l.totalPaid||0) + tx.debit;
  if(!l.trackingMode && l.totalPaid > l.principal) l.interestPaid = l.totalPaid - l.principal;
  return true;
}
// The reverse: if a transaction loses the place that had it linked to a
// liability (re-tagged, cleared, or that place deleted), the payment record
// that link created should go too — but only one created THIS way (a manual
// "Log payment" or the account-number sweep stays untouched).
function unlinkTxFromLiabilityIfPlaceTagged(tx){
  if(!tx) return false;
  for(const l of state.liabilities){
    const idx = (l.payments||[]).findIndex(p=>p.txId===tx.id && p.viaPlaceTag);
    if(idx > -1){
      const p = l.payments[idx];
      l.payments.splice(idx,1);
      l.totalPaid = Math.max(0, (l.totalPaid||0) - p.amount);
      if(!l.trackingMode) l.interestPaid = Math.max(0, l.totalPaid - l.principal);
      return true;
    }
  }
  return false;
}
// When a place is first linked to a liability (or re-linked), transactions
// already tagged with it — past imports included — should count too, not
// just ones tagged from now on.
function linkExistingTaggedTxToLiability(groupId, placeId){
  let count = 0;
  for(const acc of state.accounts){
    for(const tx of liveTx(acc)){
      if(tx.tagGroupId===groupId && tx.placeId===placeId){
        if(linkTxToLiabilityIfTagged(acc, tx)) count++;
      }
    }
  }
  return count;
}

// A "tracking" liability (e.g. a credit card) isn't paid down to zero — it's
// an ongoing yearly ledger of what went to it. These views work directly off
// the same l.payments array every other liability already uses.
function liabilityYearsWithPayments(l){
  const years = new Set();
  for(const p of (l.payments||[])) years.add(Number(p.date.slice(0,4)));
  years.add(new Date().getFullYear());
  return [...years].sort((a,b)=>b-a);
}
function liabilityPaymentsByMonthForYear(l, year){
  const months = {};
  for(const p of (l.payments||[])){
    if(Number(p.date.slice(0,4)) !== year) continue;
    const mk = p.date.slice(5,7);
    if(!months[mk]) months[mk] = { monthKey:mk, amount:0, payments:[] };
    months[mk].amount += p.amount;
    months[mk].payments.push(p);
  }
  return Object.keys(months).sort().map(mk=>months[mk]);
}

function accountTotal(acc){
  let t = acc.startingBalance || 0;
  for(const tx of liveTx(acc)){ t += (tx.credit||0) - (tx.debit||0); }
  return t;
}
function envelopeSum(acc){
  return (acc.envelopes||[]).reduce((s,e)=>s+(e.balance||0),0);
}
function unassignedBalance(acc){
  return accountTotal(acc) - envelopeSum(acc);
}
function tagLookup(tagGroupId, placeId, purposeId){
  const g = state.tagGroups.find(g=>g.id===tagGroupId);
  if(!g) return null;
  const place = placeId ? (g.places||[]).find(p=>p.id===placeId) : null;
  const purpose = purposeId ? (g.purposes||[]).find(p=>p.id===purposeId) : null;
  if(!place && !purpose) return null;
  return { group:g, place, purpose };
}
function txDisplayDescription(tx){
  return tx.descriptionOverride || tx.description || tx.altDescription || tx.code || '(no description)';
}
function autoTagForDescription(desc){
  if(!desc) return null;
  const up = desc.toUpperCase();
  for(const g of state.tagGroups){
    for(const p of (g.places||[])){
      for(const kw of (p.matches||[])){
        if(kw && up.includes(kw.toUpperCase())) return { tagGroupId:g.id, placeId:p.id };
      }
    }
  }
  return null;
}
function isIncomeCode(code){
  if(!code) return false;
  return state.settings.incomeCodes.some(c => c.toLowerCase() === code.toLowerCase());
}
// Credit transactions recognized as income had no tag at all — just the
// "income" badge, with nothing to click into. This gives them one
// automatically: a "Salary" place under an "Income" tag group (created once,
// reused after), so there's always something there. Purpose is still left
// for you to pick by hand, same as everywhere else.
function findOrCreateSalaryPlace(){
  let group = state.tagGroups.find(g => g.name === 'Income');
  if(!group){
    group = { id: uid('tg'), name:'Income', savings:false, excludeFromSpending:false, places:[], purposes:[] };
    state.tagGroups.push(group);
  }
  group.places = group.places || [];
  let place = group.places.find(p => p.name === 'Salary');
  if(!place){
    place = { id: uid('te'), name:'Salary', matches:[] };
    group.places.push(place);
  }
  return { group, place };
}
function isExcludedFromSpending(tx){
  if(!tx.tagGroupId) return false;
  const g = state.tagGroups.find(g=>g.id===tx.tagGroupId);
  return !!(g && g.excludeFromSpending);
}
function convertToMVR(amount, currency){
  if(currency==='MVR') return amount;
  if(currency==='USD') return amount * (state.settings.exchangeRates.USD||0);
  if(currency==='EUR') return state.settings.exchangeRates.EUR ? amount*state.settings.exchangeRates.EUR : null;
  return amount;
}
function netWorthMVR(){
  return state.accounts.filter(a=>!a.closed).reduce((s,a)=>{
    const conv = convertToMVR(accountTotal(a), a.currency);
    return s + (conv==null?0:conv);
  },0);
}
// Disambiguates accounts that share the same name (a real risk once you have
// several accounts — two named "salary account" are otherwise indistinguishable
// in any dropdown or label). Always append something that differs.
function accountLabel(a){
  if(!a) return '—';
  const suffix = a.accountNumber ? a.accountNumber : a.currency;
  return `${a.name} (${suffix})`;
}
// Finds liability payments whose linked transaction doesn't actually exist —
// the exact inconsistency that would make a payment show as "logged" on the
// liability page while the target account's own statement never reflects it.
function diagnoseLiabilityLinks(){
  const issues = [];
  for(const l of state.liabilities){
    for(const p of (l.payments||[])){
      const acc = getAccount(p.accountId);
      if(!acc){
        issues.push({ liabId:l.id, liabName:l.name, payment:p, type:'missing-account' });
        continue;
      }
      const tx = acc.transactions.find(t=>t.id===p.txId);
      if(!tx){
        issues.push({ liabId:l.id, liabName:l.name, payment:p, type:'missing-transaction', accId:acc.id, accName:accountLabel(acc) });
      }
    }
  }
  return issues;
}
/* =========================================================
   Part 2: shell — nav, router, modal helpers
   ========================================================= */
const ICONS = {
  dashboard:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="5" rx="2"/><rect x="13" y="12" width="8" height="9" rx="2"/><rect x="3" y="14" width="8" height="7" rx="2"/></svg>',
  accounts:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2.5" y="6" width="19" height="13" rx="2.5"/><path d="M2.5 10h19"/><path d="M6 14.5h4"/></svg>',
  liabilities:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 2v20"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>',
  flow:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 6h6l3 12h9"/><path d="M3 12h6"/><path d="M3 18h4"/></svg>',
  data:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M21 20H3"/></svg>',
  settings:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 13.5a7.9 7.9 0 0 0 0-3l2-1.6-2-3.4-2.4 1a8 8 0 0 0-2.6-1.5L14 2h-4l-.4 2.5a8 8 0 0 0-2.6 1.5l-2.4-1-2 3.4 2 1.6a7.9 7.9 0 0 0 0 3l-2 1.6 2 3.4 2.4-1a8 8 0 0 0 2.6 1.5L10 22h4l.4-2.5a8 8 0 0 0 2.6-1.5l2.4 1 2-3.4z"/></svg>',
};

const NAV_ITEMS = [
  { key:'dashboard', label:'Dashboard' },
  { key:'accounts', label:'Accounts' },
  { key:'liabilities', label:'Liabilities' },
  { key:'flow', label:'Yearly Flow' },
  { key:'data', label:'Data' },
  { key:'settings', label:'Settings' },
];

var route = { view:'dashboard', params:{} };

function go(view, params){
  route = { view, params: params||{} };
  render();
  window.scrollTo(0,0);
}

function renderNav(){
  const el = document.getElementById('navlist');
  el.innerHTML = NAV_ITEMS.map(n => `
    <div class="navitem ${route.view===n.key?'active':''}" data-action="nav" data-view="${n.key}">
      ${ICONS[n.key]}<span>${n.label}</span><span class="navdot"></span>
    </div>`).join('');
}

function renderPage(titleHtml, subHtml, actionsHtml, bodyHtml){
  return `
    <div class="topbar">
      <div>
        <div class="pagetitle">${titleHtml}</div>
        ${subHtml ? `<div class="pagesub">${subHtml}</div>` : ''}
      </div>
      ${actionsHtml ? `<div class="topbar-actions">${actionsHtml}</div>` : ''}
    </div>
    ${bodyHtml}
  `;
}

function render(){
  renderNav();
  const main = document.getElementById('main');
  if(route.view==='dashboard') main.innerHTML = renderDashboard();
  else if(route.view==='accounts') main.innerHTML = route.params.id ? renderAccountDetail(route.params.id) : renderAccountsList();
  else if(route.view==='liabilities') main.innerHTML = route.params.id ? renderLiabilityDetail(route.params.id) : renderLiabilitiesList();
  else if(route.view==='flow') main.innerHTML = renderFlow();
  else if(route.view==='data') main.innerHTML = renderDataPage();
  else if(route.view==='settings') main.innerHTML = renderSettings();
  afterRender();
}

/* ---------------- modal helpers ---------------- */
function openModal(html, opts){
  const root = document.getElementById('modal-root');
  const wide = opts && opts.wide ? ' wide' : '';
  root.innerHTML = `<div class="modal-overlay" data-action="closeModalBg"><div class="modal${wide}">${html}</div></div>`;
  const firstInput = root.querySelector('input,select,textarea');
  if(firstInput) setTimeout(()=>firstInput.focus(), 30);
}
function closeModal(){
  document.getElementById('modal-root').innerHTML = '';
}
function confirmDialog(title, msg, onYes, yesLabel, danger){
  openModal(`
    <div class="modal-head"><div class="modal-title">${escapeHtml(title)}</div></div>
    <div class="muted" style="font-size:13.5px;line-height:1.55">${msg}</div>
    <div class="modal-actions">
      <button class="btn ghost" data-action="closeModal">Cancel</button>
      <button class="btn ${danger?'danger':'primary'}" id="confirm-yes-btn">${yesLabel||'Confirm'}</button>
    </div>
  `);
  document.getElementById('confirm-yes-btn').onclick = () => { closeModal(); onYes(); };
}

// Like confirmDialog, but for the "possible duplicate" warning specifically:
// adds a "Link to existing" option alongside Cancel / Add-anyway, so a real
// duplicate never has to become two separate transactions. If more than one
// existing transaction matches, a chooser lets you pick which one.
function duplicateConfirmDialog(title, msg, linkCandidates, onAddAnyway, addLabel, onLink){
  if(!linkCandidates || !linkCandidates.length){
    confirmDialog(title, msg, onAddAnyway, addLabel);
    return;
  }
  openModal(`
    <div class="modal-head"><div class="modal-title">${escapeHtml(title)}</div></div>
    <div class="muted" style="font-size:13.5px;line-height:1.55">${msg}</div>
    <div class="modal-actions">
      <button class="btn ghost" data-action="closeModal">Cancel</button>
      <button class="btn ghost" id="dup-link-btn">Link to existing…</button>
      <button class="btn primary" id="dup-add-btn">${addLabel||'Add anyway'}</button>
    </div>
  `);
  document.getElementById('dup-add-btn').onclick = () => { closeModal(); onAddAnyway(); };
  document.getElementById('dup-link-btn').onclick = () => {
    if(linkCandidates.length === 1){ closeModal(); onLink(linkCandidates[0]); }
    else openDuplicateChooser(linkCandidates, onLink);
  };
}
function openDuplicateChooser(candidates, onLink){
  openModal(`
    <div class="modal-head"><div class="modal-title">Link to which transaction?</div><span class="x-close" data-action="closeModal">✕</span></div>
    <div class="muted" style="font-size:12.5px;margin-bottom:10px;">A few transactions match closely enough — pick the one this is really the same as.</div>
    <div class="tag-picker-list" style="max-height:280px;">
      ${candidates.map((c,i)=>`
        <div class="tag-tree-row lvl3" data-action="chooseDuplicateLink" data-idx="${i}" style="justify-content:space-between;cursor:pointer;">
          <div>
            <div>${escapeHtml(txDisplayDescription(c))}</div>
            <div class="faint" style="font-size:11px;">${fmtDate(c.date)}</div>
          </div>
          <div class="amt debit">−${fmtMoney(c.debit||c.credit)}</div>
        </div>`).join('')}
    </div>
    <div class="modal-actions"><button class="btn ghost" data-action="closeModal">Cancel</button></div>
  `);
  window.__dupLinkCandidates = candidates;
  window.__dupLinkCallback = onLink;
}

/* ---------------- global click delegation ---------------- */
document.addEventListener('click', (e)=>{
  const t = e.target.closest('[data-action]');
  if(!t) return;
  const action = t.dataset.action;
  if(action==='closeModalBg' && e.target === t){ closeModal(); return; }
  if(action==='closeModal'){ closeModal(); return; }
  if(action==='nav'){ go(t.dataset.view); return; }
  if(typeof ACTIONS[action] === 'function'){ ACTIONS[action](t, e); }
});

var ACTIONS = {}; // populated by later parts
ACTIONS.chooseDuplicateLink = (t)=>{
  const idx = Number(t.dataset.idx);
  const c = (window.__dupLinkCandidates||[])[idx];
  const cb = window.__dupLinkCallback;
  closeModal();
  if(c && cb) cb(c);
};

function afterRender(){
  Object.keys(AFTER_RENDER_HOOKS).forEach(k=>{
    if(route.view===k) AFTER_RENDER_HOOKS[k]();
  });
}
var AFTER_RENDER_HOOKS = {};
/* =========================================================
   Part 3: Dashboard
   ========================================================= */
var dashboardMonth = currentMonthKey();

function collectUnmatched(){
  // Liabilities don't have their own statement to reconcile against — a
  // logged payment creates a real transaction in the actual account, and
  // that transaction's own reconciliation (via the account's statement
  // import) is what shows up here. No liability-specific tracking needed.
  const items = [];
  for(const a of state.accounts){
    for(const tx of liveTx(a)){
      if(tx.source==='manual' && !tx.matched){
        items.push({ type:'manual entry', label:`${txDisplayDescription(tx)} — ${fmtMoney(tx.debit||tx.credit)} on ${fmtDate(tx.date)} (${a.name})`, accId:a.id });
      }
    }
  }
  return items;
}

function monthDelta(mk, delta){
  const [y,m] = mk.split('-').map(Number);
  const d = new Date(y, m-1+delta, 1);
  return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0');
}

// Shared by the Dashboard's "Places" card and the Data page's by-month /
// by-year breakdowns — same place-spending bucketing logic, just filtered
// to a different window of transactions, so it only has to be right once.
function placesSpendingMap(includeTx){
  const placeMap = {};
  for(const acc of state.accounts){
    for(const tx of liveTx(acc)){
      if(!includeTx(tx)) continue;
      if(tx.debit && !isExcludedFromSpending(tx)){
        const mvr = convertToMVR(tx.debit, acc.currency) || 0;
        const place = txDisplayDescription(tx);
        placeMap[place] = (placeMap[place]||0) + mvr;
      }
    }
  }
  return Object.entries(placeMap).sort((a,b)=>b[1]-a[1]);
}
function computePlacesForMonth(mk){
  // Orbita's "month" is pay-period based (see attributedMonthKey), so this
  // matches the Dashboard's own month bucketing: a transaction dated on/after
  // the financial-month start day belongs to next month.
  return placesSpendingMap(tx => attributedMonthKey(tx.date)===mk);
}
function computePlacesForYear(year){
  return placesSpendingMap(tx => Number(attributedMonthKey(tx.date).slice(0,4))===year);
}

function renderDashboard(){
  const mk = dashboardMonth;
  let salary=0, spent=0;

  for(const acc of state.accounts){
    for(const tx of liveTx(acc)){
      // Orbita's "month" is pay-period based (see attributedMonthKey), so
      // income and spending both bucket the same way — a transaction dated
      // on/after the financial-month start day belongs to next month.
      const tmk = attributedMonthKey(tx.date);
      if(tmk!==mk) continue;
      if(tx.credit && tx.isIncome) salary += convertToMVR(tx.credit, acc.currency) || 0;
      if(tx.debit && !isExcludedFromSpending(tx)) spent += convertToMVR(tx.debit, acc.currency) || 0;
    }
  }

  const budget = state.settings.monthlyBudget || 0;
  const left = budget - spent;
  const pct = budget>0 ? Math.min(100, (spent/budget)*100) : 0;
  const salaryLeft = salary - spent;
  const salaryLeftPct = salary>0 ? Math.max(0, Math.min(100, (salaryLeft/salary)*100)) : 0;

  const netWorth = netWorthMVR();
  const eurAccounts = state.accounts.filter(a=>!a.closed && a.currency==='EUR');
  const salaryAcc = state.accounts.find(a=>a.isSalary && !a.closed);

  const topPlaces = computePlacesForMonth(mk);
  const maxPlace = Math.max(1, ...topPlaces.map(p=>p[1]));

  const unmatched = collectUnmatched();
  const transferCandidateCount = detectTransferCandidates().length;

  const monthNav = `
    <button class="btn icon ghost" data-action="dashPrevMonth" title="Previous month">‹</button>
    <div class="badge grad" style="min-width:110px;justify-content:center">${monthLabel(mk)}</div>
    <button class="btn icon ghost" data-action="dashNextMonth" title="Next month" ${mk>=maxDashboardMonth()?'disabled':''}>›</button>
  `;

  const body = `
    ${unmatched.length ? `<div class="banner">
      ⚠️ ${unmatched.length} transaction${unmatched.length>1?'s':''} need reconciling against your statement.
      <button class="btn sm" data-action="showUnmatched">Review</button>
    </div>` : ''}
    ${transferCandidateCount>0 ? `<div class="banner">
      🔀 ${transferCandidateCount} possible internal transfer${transferCandidateCount>1?'s':''} between your accounts, waiting for you to confirm.
      <button class="btn sm" data-action="goToSettings">Review</button>
    </div>` : ''}

    <div class="grid grid-5" style="margin-bottom:18px;">
      <div class="card stat-card">
        <div class="stat-label">Salary account balance</div>
        <div class="stat-value">${salaryAcc?fmtMoney(accountTotal(salaryAcc)):'—'}<small>${salaryAcc?salaryAcc.currency:''}</small></div>
        <div class="stat-foot">${salaryAcc?escapeHtml(salaryAcc.name):'set a salary account in Accounts'}</div>
      </div>
      <div class="card stat-card">
        <div class="stat-label">Salary received</div>
        <div class="stat-value">${fmtMoney(salary)}<small>MVR</small></div>
        <div class="stat-foot">${monthLabel(mk)}</div>
      </div>
      <div class="card stat-card">
        <div class="stat-label">Spent</div>
        <div class="stat-value">${fmtMoney(spent)}<small>MVR</small></div>
        <div class="stat-foot">${monthLabel(mk)}</div>
      </div>
      <div class="card stat-card">
        <div class="stat-label">Left to spend</div>
        <div class="stat-value" style="${left<0?'color:var(--red)':''}">${fmtMoney(left)}<small>MVR</small></div>
        <div class="stat-foot ${left<0?'down':''}">${budget>0?'of '+fmtMoney(budget)+' budget':'set a budget in Settings'}</div>
      </div>
      <div class="card stat-card">
        <div class="stat-label">Net worth</div>
        <div class="stat-value">${fmtMoney(netWorth)}<small>MVR≈</small></div>
        <div class="stat-foot">${eurAccounts.length? eurAccounts.length+' EUR account(s) not converted':'across all open accounts'}</div>
      </div>
    </div>

    <div class="grid grid-2" style="align-items:stretch;margin-bottom:16px;">
      <div class="card">
        <div class="section-title sm">Budget used</div>
        <div class="donut9">
          <div class="orbit-wrap">${orbitRingSvg(pct, '#000080')}
            <div class="orbit-center">
              <div class="pct">${budget>0?Math.round(pct)+'%':'—'}</div>
              <div class="lbl">${monthLabel(mk)}</div>
            </div>
          </div>
          <div class="dn-legend">
            <div><span class="sw" style="background:#000080"></span> Spent <b>${fmtMoney(spent)}</b></div>
            <div><span class="sw" style="background:#fff;box-shadow:var(--sunken-thin)"></span> Budget <b>${budget>0?fmtMoney(budget):'not set'}</b></div>
            <div style="margin-top:4px;">${monthNav}</div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="section-title sm">Left from salary</div>
        <div class="donut9">
          <div class="orbit-wrap">${orbitRingSvg(salaryLeftPct, '#008000')}
            <div class="orbit-center">
              <div class="pct">${salary>0?Math.round(salaryLeftPct)+'%':'—'}</div>
              <div class="lbl">${monthLabel(mk)}</div>
            </div>
          </div>
          <div class="dn-legend">
            <div><span class="sw" style="background:#008000"></span> Left <b style="${salaryLeft<0?'color:var(--red)':''}">${salary>0?fmtMoney(salaryLeft):'—'}</b></div>
            <div><span class="sw" style="background:#fff;box-shadow:var(--sunken-thin)"></span> Salary <b>${salary>0?fmtMoney(salary):'none received yet'}</b></div>
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="section-title sm">Places</div>
      ${topPlaces.length ? `<div class="barlist">${topPlaces.map(([label,val])=>`
        <div class="barlist-row">
          <div class="lbl" title="${escapeHtml(label)}">${escapeHtml(label)}</div>
          <div class="barlist-track"><div class="barlist-fill" style="width:${(val/maxPlace*100).toFixed(1)}%"></div></div>
          <div class="barlist-val">${fmtMoney(val)}</div>
        </div>`).join('')}</div>` : `<div class="faint" style="font-size:12.5px;">No spending yet this month.</div>`}
    </div>
  `;

  return renderPage('Dashboard', 'A quick look at where things stand.', '', body);
}

function orbitRingSvg(pct, color){
  const r = 50, cx=60, cy=60, circ = 2*Math.PI*r;
  const dash = (Math.max(0,Math.min(100,pct))/100) * circ;
  return `<svg viewBox="0 0 120 120">
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#fff" stroke-width="16"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${color||'#000080'}" stroke-width="16"
      transform="rotate(-90 ${cx} ${cy})" stroke-dasharray="${dash} ${circ-dash}"/>
  </svg>`;
}

function showUnmatchedModal(){
  const items = collectUnmatched();
  openModal(`
    <div class="modal-head"><div class="modal-title">Needs reconciling</div><span class="x-close" data-action="closeModal">✕</span></div>
    ${items.length ? items.map(it=>`
      <div class="settings-item" style="margin-bottom:8px;">
        <div>
          <div style="font-size:13px;">${escapeHtml(it.label)}</div>
          <div class="faint" style="font-size:11px;text-transform:uppercase;">${it.type}</div>
        </div>
        <button class="btn sm" data-action="openAccount" data-id="${it.accId}">Open</button>
      </div>`).join('') : `<div class="faint">All caught up — nothing to reconcile.</div>`}
  `, {wide:true});
}

ACTIONS.dashPrevMonth = ()=>{ dashboardMonth = monthDelta(dashboardMonth,-1); render(); };
ACTIONS.dashNextMonth = ()=>{ if(dashboardMonth<maxDashboardMonth()){ dashboardMonth = monthDelta(dashboardMonth,1); render(); } };
// You can always peek one month ahead of the real calendar month — salary paid
// near month-end is attributed to next month (see attributedMonthKey), so next
// month's dashboard needs to be viewable before the calendar actually turns over.
function maxDashboardMonth(){ return monthDelta(currentMonthKey(), 1); }
ACTIONS.showUnmatched = showUnmatchedModal;
ACTIONS.goToSettings = ()=> go('settings');
/* =========================================================
   Part 4: Accounts — list view + create/edit modals
   ========================================================= */
var showClosedAccounts = false;

function findDuplicateAccountNames(){
  // Checks ALL accounts (including sinking/closed) — a duplicate could be
  // hiding anywhere and would look completely identical everywhere unless
  // surfaced explicitly like this.
  const groups = {};
  for(const a of state.accounts){
    const key = a.name.trim().toLowerCase();
    (groups[key] = groups[key] || []).push(a);
  }
  return Object.values(groups).filter(g => g.length > 1);
}

function renderAccountsList(){
  const visible = state.accounts.filter(a=>!a.isSinking && (!a.closed || showClosedAccounts));
  const cards = visible.map(a => accountCardHtml(a)).join('');
  const closedCount = state.accounts.filter(a=>!a.isSinking && a.closed).length;
  const dupGroups = findDuplicateAccountNames();

  const body = `
    ${dupGroups.length ? `<div class="banner" style="align-items:flex-start;">
      <div>
        ⚠️ You have ${dupGroups.length>1?'multiple sets of ':''}accounts sharing the same name — they look identical everywhere (dropdowns, liability payments, etc.) except for the account number shown below. This is a common cause of a payment landing in the "wrong" one.
        ${dupGroups.map(g => `<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <b>"${escapeHtml(g[0].name)}"</b> — ${g.length} accounts:
          ${g.map(a=>`<button class="btn sm" data-action="openAccount" data-id="${a.id}">${escapeHtml(accountLabel(a))}${a.closed?' · closed':''}${a.isSinking?' · sinking':''}</button>`).join('')}
        </div>`).join('')}
      </div>
    </div>` : ''}
    ${visible.length ? `<div class="grid grid-3">${cards}</div>` : `
      <div class="empty">
        <div class="t">No accounts yet</div>
        <div style="font-size:12.5px;margin-bottom:14px;">Add your salary account to get started.</div>
        <button class="btn primary" data-action="newAccount">+ New account</button>
      </div>`}
    ${closedCount ? `<div style="margin-top:16px;">
      <button class="btn ghost sm" data-action="toggleClosedAccounts">${showClosedAccounts?'Hide':'Show'} closed accounts (${closedCount})</button>
    </div>` : ''}
  `;
  return renderPage('Accounts','Everything you hold, split the way you actually think about it.',
    `<button class="btn primary" data-action="newAccount">+ New account</button>`, body);
}

function accountCardHtml(a){
  const total = accountTotal(a);
  const unassigned = unassignedBalance(a);
  const envs = a.envelopes||[];
  const showUnassignedLine = unassigned > 0.004 || envs.length===0;
  return `
    <div class="card acct-card ${a.closed?'faint':''}" data-action="openAccount" data-id="${a.id}">
      <div class="top">
        <div>
          <div class="acct-name">${escapeHtml(a.name)}</div>
          <div class="acct-meta">${escapeHtml(a.type)}${a.accountNumber?' · '+escapeHtml(a.accountNumber):''}</div>
        </div>
        <div style="display:flex;gap:6px;">
          ${a.isMain?'<span class="badge grad">Main</span>':''}
          ${a.isSalary?'<span class="badge green">Salary</span>':''}
          ${a.closed?'<span class="badge">Closed</span>':''}
        </div>
      </div>
      <div class="acct-balance"><span class="cur">${a.currency}</span>${fmtMoney(showUnassignedLine?unassigned:0)}</div>
      ${envs.length ? `<div class="envelope-row">
        ${envs.map(e=>`<div class="env-chip">${escapeHtml(e.name)} <b>${fmtMoney(e.balance)}</b></div>`).join('')}
      </div>` : ''}
      ${!showUnassignedLine && envs.length ? `<div class="faint" style="font-size:11px;margin-top:8px;">fully allocated to envelopes · total ${fmtMoney(total)}</div>` : ''}
    </div>
  `;
}

function accountTypeOptions(selected){
  return state.settings.accountTypes.map(t=>`<option value="${escapeHtml(t)}" ${t===selected?'selected':''}>${escapeHtml(t)}</option>`).join('');
}

function openNewAccountModal(){
  openModal(`
    <div class="modal-head"><div class="modal-title">New account</div><span class="x-close" data-action="closeModal">✕</span></div>
    <form id="new-acct-form">
      <div class="field"><label>Account name</label><input type="text" name="name" placeholder="e.g. Salary Account" required></div>
      <div class="row">
        <div class="field"><label>Account number (optional)</label><input type="text" name="accountNumber" placeholder="7730-XXXXXXX"></div>
        <div class="field"><label>Currency</label><select name="currency">${CURRENCIES.map(c=>`<option>${c}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label>Type</label><select name="type">${accountTypeOptions()}</select></div>
      <div class="row">
        <div class="field"><label>Starting balance</label><input type="number" step="0.01" name="startingBalance" value="0"></div>
        <div class="field"><label>As of date</label><input type="date" name="startingDate" value="${todayIso()}"></div>
      </div>
      <div class="field" style="gap:10px;">
        <label class="checkline"><input type="checkbox" name="isMain"> This is my main account</label>
        <label class="checkline"><input type="checkbox" name="isSalary"> This is my salary account</label>
        <label class="checkline"><input type="checkbox" name="isSinking"> Sinking fund — hide from Accounts, manage from Settings</label>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-action="closeModal">Cancel</button>
        <button type="submit" class="btn primary">Create account</button>
      </div>
    </form>
  `);
  document.getElementById('new-acct-form').onsubmit = (e)=>{
    e.preventDefault();
    const f = new FormData(e.target);
    const acc = {
      id: uid('acc'),
      name: f.get('name').trim(),
      accountNumber: f.get('accountNumber').trim(),
      currency: f.get('currency'),
      type: f.get('type'),
      isMain: !!f.get('isMain'),
      isSalary: !!f.get('isSalary'),
      isSinking: !!f.get('isSinking'),
      closed: false,
      startingBalance: parseAmount(f.get('startingBalance')),
      startingDate: f.get('startingDate') || todayIso(),
      envelopes: [],
      transactions: [],
    };
    const createIt = ()=>{
      if(acc.isMain) state.accounts.forEach(a=>a.isMain=false);
      if(acc.isSalary) state.accounts.forEach(a=>a.isSalary=false);
      state.accounts.push(acc);
      scheduleSave();
      closeModal();
      toast('Account created','success');
      go('accounts', {id:acc.id});
    };
    // Two accounts with the same name are otherwise impossible to tell apart
    // anywhere they're picked from a list — confirm before allowing it.
    const dupName = state.accounts.find(a=>!a.closed && a.name.trim().toLowerCase()===acc.name.toLowerCase());
    if(dupName){
      confirmDialog('Same name as an existing account', `You already have an account named <b>${escapeHtml(dupName.name)}</b>${dupName.accountNumber?' ('+escapeHtml(dupName.accountNumber)+')':''}. Two accounts with the same name look identical in dropdowns and payment history — consider giving this one a distinct name or account number. Create it anyway?`, createIt, 'Create anyway');
    } else createIt();
  };
}

function openEditAccountModal(id){
  const a = getAccount(id); if(!a) return;
  openModal(`
    <div class="modal-head"><div class="modal-title">Edit account</div><span class="x-close" data-action="closeModal">✕</span></div>
    <form id="edit-acct-form">
      <div class="field"><label>Account name</label><input type="text" name="name" value="${escapeHtml(a.name)}" required></div>
      <div class="row">
        <div class="field"><label>Account number</label><input type="text" name="accountNumber" value="${escapeHtml(a.accountNumber||'')}"></div>
        <div class="field"><label>Currency</label><select name="currency">${CURRENCIES.map(c=>`<option ${c===a.currency?'selected':''}>${c}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label>Type</label><select name="type">${accountTypeOptions(a.type)}</select></div>
      <div class="row">
        <div class="field"><label>Starting balance</label><input type="number" step="0.01" name="startingBalance" value="${a.startingBalance}"></div>
        <div class="field"><label>As of date</label><input type="date" name="startingDate" value="${a.startingDate}"></div>
      </div>
      <div class="field" style="gap:10px;">
        <label class="checkline"><input type="checkbox" name="isMain" ${a.isMain?'checked':''}> Main account</label>
        <label class="checkline"><input type="checkbox" name="isSalary" ${a.isSalary?'checked':''}> Salary account</label>
        <label class="checkline"><input type="checkbox" name="isSinking" ${a.isSinking?'checked':''}> Sinking fund (hidden)</label>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn danger" data-action="closeAccountConfirm" data-id="${a.id}">Close account</button>
        <button type="submit" class="btn primary">Save changes</button>
      </div>
    </form>
  `);
  document.getElementById('edit-acct-form').onsubmit = (e)=>{
    e.preventDefault();
    const f = new FormData(e.target);
    if(f.get('isMain')) state.accounts.forEach(x=>x.isMain=false);
    if(f.get('isSalary')) state.accounts.forEach(x=>x.isSalary=false);
    Object.assign(a, {
      name: f.get('name').trim(),
      accountNumber: f.get('accountNumber').trim(),
      currency: f.get('currency'),
      type: f.get('type'),
      isMain: !!f.get('isMain'),
      isSalary: !!f.get('isSalary'),
      isSinking: !!f.get('isSinking'),
      startingBalance: parseAmount(f.get('startingBalance')),
      startingDate: f.get('startingDate'),
    });
    scheduleSave();
    closeModal();
    render();
    toast('Account updated','success');
  };
}

ACTIONS.newAccount = openNewAccountModal;
ACTIONS.openAccount = (t)=>{ closeModal(); go('accounts', {id:t.dataset.id}); };
ACTIONS.editAccount = (t)=> openEditAccountModal(t.dataset.id);
ACTIONS.toggleClosedAccounts = ()=>{ showClosedAccounts = !showClosedAccounts; render(); };
ACTIONS.closeAccountConfirm = (t)=>{
  const id = t.dataset.id;
  confirmDialog('Close this account?','Closed accounts are kept for your records but hidden from the main list. You can reopen them later from Settings history.',()=>{
    const a = getAccount(id); a.closed = true; scheduleSave(); go('accounts');
    toast('Account closed','success');
  }, 'Close account', true);
};
ACTIONS.reopenAccount = (t)=>{ const a=getAccount(t.dataset.id); a.closed=false; scheduleSave(); render(); toast('Account reopened','success'); };
/* =========================================================
   Part 5: Account detail — envelopes + statement
   ========================================================= */
var txFilters = { accId:null, q:'', code:'', tag:'', unmatchedOnly:false };

function resetFiltersIfNeeded(accId){
  if(txFilters.accId !== accId){ txFilters = { accId, q:'', code:'', tag:'', unmatchedOnly:false }; }
}

function renderAccountDetail(id){
  const a = getAccount(id);
  if(!a) return renderAccountsList();
  resetFiltersIfNeeded(id);

  const total = accountTotal(a);
  const unassigned = unassignedBalance(a);
  const envs = a.envelopes || [];
  const showUnassignedLine = unassigned > 0.004 || envs.length===0;

  const codes = [...new Set(liveTx(a).map(t=>t.code).filter(Boolean))].sort();

  const rows = filteredTransactions(a);

  const body = `
    <div class="card" style="margin-bottom:16px;">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:16px;">
        <div>
          <div style="display:flex;align-items:center;gap:9px;">
            <div class="acct-name" style="font-size:20px;">${escapeHtml(a.name)}</div>
            ${a.isMain?'<span class="badge grad">Main</span>':''}
            ${a.isSalary?'<span class="badge green">Salary</span>':''}
            ${a.isSinking?'<span class="badge amber">Sinking</span>':''}
            ${a.closed?'<span class="badge">Closed</span>':''}
          </div>
          <div class="acct-meta" style="margin-top:4px;">${escapeHtml(a.type)}${a.accountNumber?' · '+escapeHtml(a.accountNumber):''} · opened ${fmtDate(a.startingDate)}</div>
        </div>
        <div style="display:flex;gap:8px;">
          <button class="btn ghost sm" data-action="editAccount" data-id="${a.id}">Edit</button>
          <button class="btn sm" data-action="openImport" data-id="${a.id}">⇩ Import statement</button>
          ${state.accounts.some(x=>x.id!==a.id && !x.closed) ?
            `<button class="btn sm" data-action="openTransfer" data-id="${a.id}">⇄ Transfer funds</button>` : ''}
          ${a.currency!=='USD' && state.accounts.some(x=>x.currency==='USD' && x.id!==a.id && !x.closed) ?
            `<button class="btn sm" data-action="openUsdConversion" data-id="${a.id}">💱 Convert to USD</button>` : ''}
          <button class="btn primary sm" data-action="newTx" data-id="${a.id}">+ Add transaction</button>
        </div>
      </div>

      <div style="display:flex;gap:32px;flex-wrap:wrap;margin-top:20px;">
        ${showUnassignedLine ? `<div>
          <div class="stat-label">Account balance</div>
          <div class="acct-balance"><span class="cur">${a.currency}</span>${fmtMoney(unassigned)}</div>
        </div>` : ''}
        <div>
          <div class="stat-label">Total in account</div>
          <div class="acct-balance" style="font-size:17px;color:var(--text-dim);">${a.currency} ${fmtMoney(total)}</div>
        </div>
      </div>

      <div class="envelope-row" style="margin-top:18px;">
        ${envs.map(e=>`
          <div class="env-chip" style="cursor:pointer;padding:7px 12px;" data-action="openEnvelope" data-id="${a.id}" data-env="${e.id}">
            ${escapeHtml(e.name)} <b>${fmtMoney(e.balance)}</b>
            ${e.goal?`<span class="faint">/ ${fmtMoney(e.goal)}</span>`:''}
          </div>`).join('')}
        <button class="btn ghost sm" data-action="newEnvelope" data-id="${a.id}">+ Envelope</button>
      </div>
    </div>

    <div class="card">
      <div class="section-head">
        <div class="section-title">Statement</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <input type="text" id="tx-search" placeholder="Search description…" value="${escapeHtml(txFilters.q)}" style="width:180px;">
          <select id="tx-code-filter"><option value="">All types</option>${codes.map(c=>`<option value="${escapeHtml(c)}" ${txFilters.code===c?'selected':''}>${escapeHtml(c)}</option>`).join('')}</select>
          <select id="tx-tag-filter"><option value="">All tags</option>${state.tagGroups.map(g=>`<option value="${g.id}" ${txFilters.tag===g.id?'selected':''}>${escapeHtml(g.name)}</option>`).join('')}<option value="__none__" ${txFilters.tag==='__none__'?'selected':''}>Untagged</option></select>
          <label class="checkline"><input type="checkbox" id="tx-unmatched" ${txFilters.unmatchedOnly?'checked':''}> Unmatched only</label>
        </div>
      </div>
      ${rows.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Date</th><th>Description</th><th>Type</th><th>Tag</th><th>Envelope</th><th style="text-align:right;">Amount</th><th></th></tr></thead>
        <tbody>${rows.map(tx=>transactionRowHtml(a, tx)).join('')}</tbody>
      </table></div>` : `<div class="empty"><div class="t">No transactions match</div><div style="font-size:12.5px;">Import a statement or add one manually.</div></div>`}
    </div>
  `;

  return renderPage(
    `<span data-action="backToAccounts" style="cursor:pointer;color:var(--text-faint);">Accounts</span> <span class="faint">/</span> ${escapeHtml(a.name)}`,
    '', '', body
  );
}

function filteredTransactions(a){
  let rows = liveTx(a).slice();
  if(txFilters.q) rows = rows.filter(t=>txDisplayDescription(t).toLowerCase().includes(txFilters.q.toLowerCase()));
  if(txFilters.code) rows = rows.filter(t=>t.code===txFilters.code);
  if(txFilters.tag==='__none__') rows = rows.filter(t=>!t.tagGroupId);
  else if(txFilters.tag) rows = rows.filter(t=>t.tagGroupId===txFilters.tag);
  if(txFilters.unmatchedOnly) rows = rows.filter(t=>!t.matched);
  rows.sort((x,y)=> y.date.localeCompare(x.date) || (y._seq||0)-(x._seq||0));
  return rows;
}

function transactionRowHtml(a, tx){
  const lk = tagLookup(tx.tagGroupId, tx.placeId, tx.purposeId);
  const tagLabel = lk ? [lk.place?.name, lk.purpose?.name].filter(Boolean).join(' · ') : '';
  const env = (a.envelopes||[]).find(e=>e.id===tx.envelopeId);
  return `
    <tr>
      <td class="num" style="white-space:nowrap;color:var(--text-dim);">${fmtDate(tx.date)}</td>
      <td style="min-width:180px;">
        <input class="desc-edit" value="${escapeHtml(txDisplayDescription(tx))}" data-id="${a.id}" data-tx="${tx.id}">
        ${!tx.matched?'<span class="badge amber" style="margin-top:4px;">unmatched</span>':''}
        ${tx.notes?`<div class="faint" style="font-size:10.5px;margin-top:3px;cursor:pointer;" data-action="editNote" data-id="${a.id}" data-tx="${tx.id}" title="${escapeHtml(tx.notes)}">🗒️ ${escapeHtml(tx.notes.length>44?tx.notes.slice(0,44)+'…':tx.notes)}</div>`:''}
      </td>
      <td><span class="badge">${escapeHtml(tx.code||'—')}</span></td>
      <td>
        <span class="tagchip ${lk?'':'empty'}" data-action="tagTx" data-id="${a.id}" data-tx="${tx.id}">
          ${lk?`<span class="swatch"></span>${escapeHtml(tagLabel)}`:'+ tag'}
        </span>
      </td>
      <td>
        <select data-action="setEnvelope" data-id="${a.id}" data-tx="${tx.id}" style="padding:4px 7px;font-size:11.5px;width:auto;">
          <option value="">—</option>
          ${(a.envelopes||[]).map(e=>`<option value="${e.id}" ${tx.envelopeId===e.id?'selected':''}>${escapeHtml(e.name)}</option>`).join('')}
        </select>
      </td>
      <td class="amt ${tx.credit?'credit':'debit'}">
        ${tx.credit? '+'+fmtMoney(tx.credit) : '−'+fmtMoney(tx.debit)}
        ${tx.credit ? `<div><span class="badge ${tx.isIncome?'green':''}" style="cursor:pointer;margin-top:4px;" data-action="toggleIncome" data-id="${a.id}" data-tx="${tx.id}">${tx.isIncome?'income':'not income'}</span></div>` : ''}
      </td>
      <td>
        ${!tx.matched?`<span class="x-close" data-action="editTx" data-id="${a.id}" data-tx="${tx.id}" title="Edit" style="margin-right:6px;">✎</span>`:''}
        <span class="x-close" data-action="editNote" data-id="${a.id}" data-tx="${tx.id}" title="${tx.notes?'Edit note':'Add note'}" style="margin-right:6px;">🗒️</span>
        <span class="x-close" data-action="deleteTx" data-id="${a.id}" data-tx="${tx.id}" title="Remove">✕</span>
      </td>
    </tr>
  `;
}

/* ---------------- envelopes ---------------- */
function openNewEnvelopeModal(accId){
  openModal(`
    <div class="modal-head"><div class="modal-title">New envelope</div><span class="x-close" data-action="closeModal">✕</span></div>
    <form id="new-env-form">
      <div class="field"><label>Name</label><input type="text" name="name" placeholder="e.g. Travel" required></div>
      <div class="field"><label>Goal amount (optional)</label><input type="number" step="0.01" name="goal" placeholder="0"></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-action="closeModal">Cancel</button>
        <button type="submit" class="btn primary">Create</button>
      </div>
    </form>
  `);
  document.getElementById('new-env-form').onsubmit = (e)=>{
    e.preventDefault();
    const f = new FormData(e.target);
    const a = getAccount(accId);
    a.envelopes = a.envelopes || [];
    a.envelopes.push({ id: uid('env'), name: f.get('name').trim(), balance:0, goal: parseAmount(f.get('goal'))||null });
    scheduleSave(); closeModal(); render();
  };
}

function openEnvelopeModal(accId, envId){
  const a = getAccount(accId); const e = (a.envelopes||[]).find(x=>x.id===envId); if(!e) return;
  const unassigned = unassignedBalance(a);
  openModal(`
    <div class="modal-head"><div class="modal-title">${escapeHtml(e.name)}</div><span class="x-close" data-action="closeModal">✕</span></div>
    <div class="kv"><div class="k">Envelope balance</div><div class="v">${a.currency} ${fmtMoney(e.balance)}</div></div>
    ${e.goal?`<div class="kv"><div class="k">Goal</div><div class="v">${a.currency} ${fmtMoney(e.goal)}</div></div>
    <div class="progress"><div style="width:${Math.min(100,e.balance/e.goal*100)}%"></div></div>`:''}
    <div style="margin-top:18px;">
      <div class="section-title sm" style="margin-bottom:10px;">Move money</div>
      <form id="env-move-form">
        <div class="row">
          <div class="field"><label>Direction</label>
            <select name="dir">
              <option value="in">From account balance → ${escapeHtml(e.name)}</option>
              <option value="out">From ${escapeHtml(e.name)} → account balance</option>
            </select>
          </div>
          <div class="field"><label>Amount</label><input type="number" step="0.01" name="amount" required></div>
        </div>
        <div class="hint" style="margin-bottom:10px;">Unassigned account balance: ${fmtMoney(unassigned)}</div>
        <div class="modal-actions" style="justify-content:space-between;">
          <button type="button" class="btn danger sm" data-action="deleteEnvelopeConfirm" data-id="${accId}" data-env="${envId}">Delete envelope</button>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn ghost" data-action="closeModal">Close</button>
            <button type="submit" class="btn primary">Move</button>
          </div>
        </div>
      </form>
    </div>
  `);
  document.getElementById('env-move-form').onsubmit = (ev)=>{
    ev.preventDefault();
    const f = new FormData(ev.target);
    const amt = parseAmount(f.get('amount'));
    const dir = f.get('dir');
    if(amt<=0) return;
    if(dir==='in'){
      if(amt > unassignedBalance(a)+0.001){ toast('Not enough unassigned balance','error'); return; }
      e.balance += amt;
    } else {
      if(amt > e.balance+0.001){ toast('Envelope does not have that much','error'); return; }
      e.balance -= amt;
    }
    scheduleSave(); closeModal(); render();
  };
}

ACTIONS.newEnvelope = (t)=> openNewEnvelopeModal(t.dataset.id);
ACTIONS.openEnvelope = (t)=> openEnvelopeModal(t.dataset.id, t.dataset.env);
ACTIONS.deleteEnvelopeConfirm = (t)=>{
  const accId=t.dataset.id, envId=t.dataset.env;
  confirmDialog('Delete this envelope?','Its balance will fold back into the unassigned account balance.',()=>{
    const a = getAccount(accId);
    a.envelopes = a.envelopes.filter(e=>e.id!==envId);
    a.transactions.forEach(tx=>{ if(tx.envelopeId===envId) tx.envelopeId=null; });
    scheduleSave(); closeModal(); render();
  }, 'Delete', true);
};
ACTIONS.backToAccounts = ()=> go('accounts');
ACTIONS.toggleIncome = (t)=>{
  const a = getAccount(t.dataset.id); const tx = a.transactions.find(x=>x.id===t.dataset.tx);
  tx.isIncome = !tx.isIncome; scheduleSave(); render();
};
ACTIONS.setEnvelope = (t)=>{
  const a = getAccount(t.dataset.id); const tx = a.transactions.find(x=>x.id===t.dataset.tx);
  tx.envelopeId = t.value || null; scheduleSave();
};
ACTIONS.deleteTx = (t)=>{
  const a = getAccount(t.dataset.id); const tx = a.transactions.find(x=>x.id===t.dataset.tx);
  confirmDialog('Remove this transaction?', tx.source==='import' ? 'It will be hidden and excluded from totals. Re-importing the same statement will not bring it back.' : 'This manual entry will be deleted for good.', ()=>{
    if(tx.source==='import') tx.excluded = true;
    else a.transactions = a.transactions.filter(x=>x.id!==tx.id);
    scheduleSave(); render();
  }, 'Remove', true);
};

/* filter input wiring (delegated via input events, set up per render) */
AFTER_RENDER_HOOKS.accounts = function(){
  const s = document.getElementById('tx-search');
  const c = document.getElementById('tx-code-filter');
  const g = document.getElementById('tx-tag-filter');
  const u = document.getElementById('tx-unmatched');
  if(s) s.oninput = ()=>{ txFilters.q = s.value; renderInPlaceStatement(); };
  if(c) c.onchange = ()=>{ txFilters.code = c.value; render(); };
  if(g) g.onchange = ()=>{ txFilters.tag = g.value; render(); };
  if(u) u.onchange = ()=>{ txFilters.unmatchedOnly = u.checked; render(); };
  // description inline editing
  document.querySelectorAll('.desc-edit').forEach(inp=>{
    inp.addEventListener('change', ()=>{
      const a = getAccount(inp.dataset.id); const tx = a.transactions.find(x=>x.id===inp.dataset.tx);
      tx.descriptionOverride = inp.value.trim() || null;
      scheduleSave();
    });
  });
};
function renderInPlaceStatement(){ render(); }

/* =========================================================
   Monthly MVR → USD conversion
   ---------------------------------------------------------
   Debits a fixed MVR amount from this account and credits a
   fixed USD amount to a destination account chosen fresh each
   time. Both legs share a transferGroupId and are tagged under
   "Internal Transfer" (excluded from spending) so they don't
   skew the dashboard's spending totals.
   ========================================================= */
function findOrCreateInternalTransferEntry(name, matches){
  let group = state.tagGroups.find(g => g.name === 'Internal Transfer');
  if(!group){
    group = { id: uid('tg'), name:'Internal Transfer', savings:false, excludeFromSpending:true, places:[], purposes:[] };
    state.tagGroups.push(group);
  }
  group.places = group.places || [];
  let place = group.places.find(p => p.name === name);
  if(!place){
    place = { id: uid('te'), name, matches: matches.slice() };
    group.places.push(place);
  } else {
    // an existing place might predate this keyword — merge it in rather than ignore it
    for(const m of matches){
      if(!place.matches.some(existing => existing.toUpperCase()===m.toUpperCase())) place.matches.push(m);
    }
  }
  return { group, place };
}

function openUsdConversionModal(accId){
  const a = getAccount(accId);
  const usdAccounts = state.accounts.filter(x => x.currency==='USD' && x.id!==a.id && !x.closed);
  if(!usdAccounts.length){ toast('No open USD account to convert into yet', 'error'); return; }
  const cfg = state.settings.usdConversion || { mvrAmount:3084, usdAmount:200 };
  openModal(`
    <div class="modal-head"><div class="modal-title">Convert to USD</div><span class="x-close" data-action="closeModal">✕</span></div>
    <form id="usd-conv-form">
      <div class="field"><label>Date</label><input type="date" name="date" value="${todayIso()}" required></div>
      <div class="row">
        <div class="field"><label>MVR debited from ${escapeHtml(a.name)}</label><input type="number" step="0.01" name="mvrAmount" value="${cfg.mvrAmount}" required></div>
        <div class="field"><label>USD credited</label><input type="number" step="0.01" name="usdAmount" value="${cfg.usdAmount}" required></div>
      </div>
      <div class="field"><label>Which dollar account?</label>
        <select name="destAccountId">${usdAccounts.map(x=>`<option value="${x.id}">${escapeHtml(accountLabel(x))}</option>`).join('')}</select>
      </div>
      <div class="hint" style="margin-bottom:12px;">Records this as an internal transfer, not spending or income — matches your bank's monthly "STAFF USD" standing order, so it'll link up automatically next time you import that statement.</div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-action="closeModal">Cancel</button>
        <button type="submit" class="btn primary">Realize conversion</button>
      </div>
    </form>
  `);
  document.getElementById('usd-conv-form').onsubmit = (e)=>{
    e.preventDefault();
    const f = new FormData(e.target);
    const date = f.get('date');
    const mvrAmount = parseAmount(f.get('mvrAmount'));
    const usdAmount = parseAmount(f.get('usdAmount'));
    const dest = getAccount(f.get('destAccountId'));
    if(!dest || mvrAmount<=0 || usdAmount<=0) return;

    const doRealize = ()=>{
      const transferGroupId = uid('xfer');
      const { group, place } = findOrCreateInternalTransferEntry('Staff Usd Exchange', ['STAFF USD']);
      a.transactions.push({
        id: uid('tx'), date, code:'Standing Order', uniqueId:null,
        description:'STAFF USD', altDescription:'', descriptionOverride:null,
        debit: mvrAmount, credit:0, balance:null,
        tagGroupId: group.id, placeId: place.id, purposeId: null, envelopeId:null,
        source:'manual', matched:false, isIncome:false, transferGroupId, _seq: Date.now(),
      });
      dest.transactions.push({
        id: uid('tx'), date, code:'Standing Order', uniqueId:null,
        description:'Salary USD conversion', altDescription:'', descriptionOverride:null,
        debit:0, credit: usdAmount, balance:null,
        tagGroupId: group.id, placeId: place.id, purposeId: null, envelopeId:null,
        source:'manual', matched:false, isIncome:false, transferGroupId, _seq: Date.now()+1,
      });
      state.settings.usdConversion = { mvrAmount, usdAmount };
      scheduleSave(); closeModal(); render();
      toast(`Converted ${fmtMoney(mvrAmount)} MVR → ${fmtMoney(usdAmount)} USD`, 'success');
    };

    const dup = findPossibleDuplicate(a, date, mvrAmount, true);
    if(dup){
      confirmDialog('Possible duplicate', `There's already a debit of ${fmtMoney(mvrAmount)} around ${fmtDate(date)} in ${escapeHtml(a.name)} (${escapeHtml(txDisplayDescription(dup))}). Realize this conversion anyway?`, doRealize, 'Realize anyway');
    } else doRealize();
  };
}
ACTIONS.openUsdConversion = (t)=> openUsdConversionModal(t.dataset.id);

/* =========================================================
   General internal transfer — move funds between any two of your
   own accounts. Not spending, not income: the money's still yours,
   just moved (or converted). Tagged "Internal Transfer" so it's
   excluded from spending totals and the Yearly Flow, same as the
   USD conversion above — it only shows up there once it's actually
   spent on something, from wherever it ends up.
   ========================================================= */
function openTransferModal(accId){
  const a = getAccount(accId);
  const others = state.accounts.filter(x => x.id!==a.id && !x.closed);
  if(!others.length){ toast('You need at least one other open account to transfer to', 'error'); return; }
  openModal(`
    <div class="modal-head"><div class="modal-title">Transfer funds</div><span class="x-close" data-action="closeModal">✕</span></div>
    <form id="transfer-form">
      <div class="field"><label>Date</label><input type="date" name="date" value="${todayIso()}" required></div>
      <div class="row">
        <div class="field"><label>Amount out of ${escapeHtml(a.name)} (${a.currency})</label><input type="number" step="0.01" name="fromAmount" required></div>
        <div class="field"><label>To account</label>
          <select name="toAccountId" id="transfer-to-select">${others.map(x=>`<option value="${x.id}">${escapeHtml(accountLabel(x))}</option>`).join('')}</select>
        </div>
      </div>
      <div class="field"><label>Amount into destination (<span id="transfer-to-currency"></span>)</label><input type="number" step="0.01" name="toAmount" id="transfer-to-amount" required></div>
      <div class="field"><label>Note (optional)</label><input type="text" name="note" placeholder="e.g. topping up savings"></div>
      <div class="hint" style="margin-bottom:12px;">Recorded as an internal transfer, not spending or income — this money is still yours, just in a different account.</div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-action="closeModal">Cancel</button>
        <button type="submit" class="btn primary">Transfer</button>
      </div>
    </form>
  `);
  const toSelect = document.getElementById('transfer-to-select');
  const fromAmountInput = document.querySelector('#transfer-form [name=fromAmount]');
  const toAmountInput = document.getElementById('transfer-to-amount');
  const toCurrencyLabel = document.getElementById('transfer-to-currency');
  function syncToAmount(){
    const dest = getAccount(toSelect.value);
    toCurrencyLabel.textContent = dest ? dest.currency : '';
    // same currency on both sides — auto-fill the destination amount, unless the user's already typed their own
    if(dest && dest.currency === a.currency && !toAmountInput.dataset.userEdited){
      toAmountInput.value = fromAmountInput.value;
    }
  }
  toSelect.onchange = syncToAmount;
  fromAmountInput.oninput = syncToAmount;
  toAmountInput.addEventListener('input', ()=>{ toAmountInput.dataset.userEdited = '1'; });
  syncToAmount();

  document.getElementById('transfer-form').onsubmit = (e)=>{
    e.preventDefault();
    const f = new FormData(e.target);
    const date = f.get('date');
    const fromAmount = parseAmount(f.get('fromAmount'));
    const toAmount = parseAmount(f.get('toAmount'));
    const dest = getAccount(f.get('toAccountId'));
    const note = f.get('note').trim();
    if(!dest || fromAmount<=0 || toAmount<=0) return;

    const doTransfer = ()=>{
      const transferGroupId = uid('xfer');
      const { group, place } = findOrCreateInternalTransferEntry('Account Transfer', []);
      a.transactions.push({
        id: uid('tx'), date, code:'Transfer', uniqueId:null,
        description: note || `Transfer to ${dest.name}`, altDescription:'', descriptionOverride:null,
        debit: fromAmount, credit:0, balance:null,
        tagGroupId: group.id, placeId: place.id, purposeId:null, envelopeId:null,
        source:'manual', matched:false, isIncome:false, transferGroupId, _seq: Date.now(),
      });
      dest.transactions.push({
        id: uid('tx'), date, code:'Transfer', uniqueId:null,
        description: note || `Transfer from ${a.name}`, altDescription:'', descriptionOverride:null,
        debit:0, credit: toAmount, balance:null,
        tagGroupId: group.id, placeId: place.id, purposeId:null, envelopeId:null,
        source:'manual', matched:false, isIncome:false, transferGroupId, _seq: Date.now()+1,
      });
      scheduleSave(); closeModal(); render();
      toast(`Transferred ${fmtMoney(fromAmount)} ${a.currency} → ${fmtMoney(toAmount)} ${dest.currency}`, 'success');
    };

    const dup = findPossibleDuplicate(a, date, fromAmount, true);
    if(dup){
      confirmDialog('Possible duplicate', `There's already a debit of ${fmtMoney(fromAmount)} around ${fmtDate(date)} in ${escapeHtml(a.name)} (${escapeHtml(txDisplayDescription(dup))}). Transfer anyway?`, doTransfer, 'Transfer anyway');
    } else doTransfer();
  };
}
ACTIONS.openTransfer = (t)=> openTransferModal(t.dataset.id);
/* =========================================================
   Part 6: manual transactions + tagging
   ========================================================= */
function findPossibleDuplicates(a, date, amount, isDebit, excludeId){
  return liveTx(a).filter(t=>{
    if(excludeId && t.id===excludeId) return false;
    if(daysBetween(t.date, date) > 2) return false;
    const amt = isDebit ? t.debit : t.credit;
    return Math.abs((amt||0) - amount) < 0.005 && (isDebit ? t.debit>0 : t.credit>0);
  });
}
function findPossibleDuplicate(a, date, amount, isDebit, excludeId){
  return findPossibleDuplicates(a, date, amount, isDebit, excludeId)[0];
}

function openNewTxModal(accId){
  const a = getAccount(accId);
  openModal(`
    <div class="modal-head"><div class="modal-title">Add transaction</div><span class="x-close" data-action="closeModal">✕</span></div>
    <form id="new-tx-form">
      <div class="row">
        <div class="field"><label>Date</label><input type="date" name="date" value="${todayIso()}" required></div>
        <div class="field"><label>Type</label>
          <div class="segmented" id="tx-dir-seg">
            <button type="button" class="active" data-v="debit">Expense</button>
            <button type="button" data-v="credit">Income</button>
          </div>
          <input type="hidden" name="dir" value="debit">
        </div>
      </div>
      <div class="field"><label>Description (optional)</label><input type="text" name="description" placeholder="e.g. Nisal Mart"></div>
      <div class="row">
        <div class="field"><label>Amount (${a.currency})</label><input type="number" step="0.01" name="amount" required></div>
        <div class="field"><label>Category code (optional)</label><input type="text" name="code" placeholder="e.g. Purchase"></div>
      </div>
      <div class="field"><label>Notes (optional)</label><textarea name="notes" placeholder="Any extra details you want to remember — e.g. paid cash, will reimburse later"></textarea></div>
      <div class="field"><label>Envelope (optional)</label>
        <select name="envelopeId"><option value="">—</option>${(a.envelopes||[]).map(e=>`<option value="${e.id}">${escapeHtml(e.name)}</option>`).join('')}</select>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-action="closeModal">Cancel</button>
        <button type="submit" class="btn primary">Add transaction</button>
      </div>
    </form>
  `);
  const seg = document.getElementById('tx-dir-seg');
  seg.querySelectorAll('button').forEach(b=>b.onclick = ()=>{
    seg.querySelectorAll('button').forEach(x=>x.classList.remove('active'));
    b.classList.add('active');
    document.querySelector('#new-tx-form input[name=dir]').value = b.dataset.v;
  });
  document.getElementById('new-tx-form').onsubmit = (e)=>{
    e.preventDefault();
    const f = new FormData(e.target);
    const dir = f.get('dir');
    const amount = parseAmount(f.get('amount'));
    const date = f.get('date');
    const desc = f.get('description').trim();
    const notes = f.get('notes').trim();
    const code = f.get('code').trim()||'Manual';
    const envelopeId = f.get('envelopeId')||null;
    const doAdd = ()=>{
      const auto = autoTagForDescription(desc);
      const isIncomeTx = dir==='credit' && isIncomeCode(code);
      let tagGroupId = auto?auto.tagGroupId:null, placeId = auto?auto.placeId:null;
      if(!tagGroupId && isIncomeTx){
        const salary = findOrCreateSalaryPlace();
        tagGroupId = salary.group.id; placeId = salary.place.id;
      }
      const tx = {
        id: uid('tx'), date, code,
        uniqueId:null, description: desc, altDescription:'', descriptionOverride:null, notes: notes||null,
        debit: dir==='debit'?amount:0, credit: dir==='credit'?amount:0,
        balance:null, tagGroupId, placeId, purposeId: null,
        envelopeId, source:'manual', matched:false,
        isIncome: isIncomeTx, _seq: Date.now(),
      };
      a.transactions.push(tx);
      linkTxToLiabilityIfTagged(a, tx);
      scheduleSave(); closeModal(); render();
      toast('Transaction added','success');
    };
    // instead of creating a genuine duplicate, this lets you fold the notes/
    // envelope/tag you just entered into an existing matching transaction —
    // e.g. one that already came in on import — rather than adding a second
    // record of the same real-world expense.
    const doLinkToExisting = (candidate)=>{
      if(desc && !candidate.descriptionOverride && !(candidate.description||'').trim()) candidate.descriptionOverride = desc;
      if(notes) candidate.notes = candidate.notes ? (candidate.notes+'\n'+notes) : notes;
      if(envelopeId && !candidate.envelopeId) candidate.envelopeId = envelopeId;
      if(!candidate.tagGroupId){
        const auto = autoTagForDescription(desc || candidate.description || candidate.altDescription);
        if(auto){ candidate.tagGroupId = auto.tagGroupId; candidate.placeId = auto.placeId; }
      }
      linkTxToLiabilityIfTagged(a, candidate);
      scheduleSave(); closeModal(); render();
      toast('Linked to the existing transaction','success');
    };
    const dups = findPossibleDuplicates(a, date, amount, dir==='debit');
    if(dups.length){
      duplicateConfirmDialog('Possible duplicate',
        `There is already a transaction of ${fmtMoney(amount)} around ${fmtDate(date)} (${escapeHtml(txDisplayDescription(dups[0]))}). Add this one anyway, or link it to the existing transaction instead?`,
        dups, doAdd, 'Add anyway', doLinkToExisting);
    } else doAdd();
  };
}

/* ---------------- editing an unmatched (not-yet-reconciled) manual entry ----------------
   Once a transaction is matched — reconciled against a real imported statement
   row — its date/amount/etc. reflect the actual bank record and shouldn't be
   quietly changed here. Unmatched entries are still just your own record, so
   they stay fully correctable until that happens. */
function openEditTxModal(accId, txId){
  const a = getAccount(accId);
  const tx = a.transactions.find(x=>x.id===txId);
  if(!tx || tx.matched){ toast('Only unmatched transactions can be edited this way', 'error'); return; }
  const isCredit = tx.credit > 0;
  openModal(`
    <div class="modal-head"><div class="modal-title">Edit transaction</div><span class="x-close" data-action="closeModal">✕</span></div>
    <form id="edit-tx-form">
      <div class="row">
        <div class="field"><label>Date</label><input type="date" name="date" value="${tx.date}" required></div>
        <div class="field"><label>Type</label>
          <div class="segmented" id="edit-tx-dir-seg">
            <button type="button" class="${!isCredit?'active':''}" data-v="debit">Expense</button>
            <button type="button" class="${isCredit?'active':''}" data-v="credit">Income</button>
          </div>
          <input type="hidden" name="dir" value="${isCredit?'credit':'debit'}">
        </div>
      </div>
      <div class="field"><label>Description (optional)</label><input type="text" name="description" value="${escapeHtml(tx.descriptionOverride || tx.description || '')}" placeholder="e.g. Nisal Mart"></div>
      <div class="row">
        <div class="field"><label>Amount (${a.currency})</label><input type="number" step="0.01" name="amount" value="${isCredit?tx.credit:tx.debit}" required></div>
        <div class="field"><label>Category code (optional)</label><input type="text" name="code" value="${escapeHtml(tx.code||'')}" placeholder="e.g. Purchase"></div>
      </div>
      <div class="field"><label>Notes (optional)</label><textarea name="notes" placeholder="Any extra details you want to remember">${escapeHtml(tx.notes||'')}</textarea></div>
      <div class="hint" style="margin-bottom:12px;">Only unmatched, manually-entered transactions can be edited this way — once one matches your real statement, its details are locked in.</div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-action="closeModal">Cancel</button>
        <button type="submit" class="btn primary">Save changes</button>
      </div>
    </form>
  `);
  const seg = document.getElementById('edit-tx-dir-seg');
  seg.querySelectorAll('button').forEach(b=>b.onclick = ()=>{
    seg.querySelectorAll('button').forEach(x=>x.classList.remove('active'));
    b.classList.add('active');
    document.querySelector('#edit-tx-form input[name=dir]').value = b.dataset.v;
  });
  document.getElementById('edit-tx-form').onsubmit = (e)=>{
    e.preventDefault();
    const f = new FormData(e.target);
    const dir = f.get('dir');
    const amount = parseAmount(f.get('amount'));
    const date = f.get('date');
    const desc = f.get('description').trim();
    const notes = f.get('notes').trim();
    const code = f.get('code').trim() || 'Manual';
    const doSave = ()=>{
      const directionChanged = (dir==='credit') !== (tx.credit>0);
      tx.date = date;
      tx.debit = dir==='debit' ? amount : 0;
      tx.credit = dir==='credit' ? amount : 0;
      tx.description = desc;
      tx.descriptionOverride = null;
      tx.notes = notes || null;
      tx.code = code;
      if(dir==='debit'){
        tx.isIncome = false;
      } else if(directionChanged){
        // just switched from expense to income — infer a sensible default
        tx.isIncome = isIncomeCode(code);
      } // else staying a credit: preserve whatever isIncome already was (may have been manually toggled)
      scheduleSave(); closeModal(); render();
      toast('Transaction updated','success');
    };
    const dup = findPossibleDuplicate(a, date, amount, dir==='debit', tx.id);
    if(dup){
      confirmDialog('Possible duplicate', `There is already a transaction of ${fmtMoney(amount)} around ${fmtDate(date)} (${escapeHtml(txDisplayDescription(dup))}). Save this change anyway?`, doSave, 'Save anyway');
    } else doSave();
  };
}
ACTIONS.editTx = (t)=> openEditTxModal(t.dataset.id, t.dataset.tx);

/* ---------------- notes — a purely personal annotation, separate from the
   transaction's own description. Unlike date/amount/description, this
   doesn't reflect anything about the real bank record, so it stays editable
   on every transaction regardless of matched status — it's just a reminder
   to yourself. ---------------- */
function openNoteModal(accId, txId){
  const a = getAccount(accId);
  const tx = a.transactions.find(x=>x.id===txId);
  openModal(`
    <div class="modal-head"><div class="modal-title">Note</div><span class="x-close" data-action="closeModal">✕</span></div>
    <div class="faint" style="font-size:12px;margin-bottom:12px;">${escapeHtml(txDisplayDescription(tx))} · ${fmtDate(tx.date)}</div>
    <form id="note-form">
      <div class="field"><label>Notes (optional)</label><textarea name="notes" placeholder="Any extra details you want to remember">${escapeHtml(tx.notes||'')}</textarea></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-action="closeModal">Cancel</button>
        <button type="submit" class="btn primary">Save note</button>
      </div>
    </form>
  `);
  document.getElementById('note-form').onsubmit = (e)=>{
    e.preventDefault();
    const f = new FormData(e.target);
    tx.notes = f.get('notes').trim() || null;
    scheduleSave(); closeModal(); render();
    toast(tx.notes ? 'Note saved' : 'Note cleared', 'success');
  };
}
ACTIONS.editNote = (t)=> openNoteModal(t.dataset.id, t.dataset.tx);

/* ---------------- tagging: independent Place + Purpose selection ---------------- */
var tagModalState = { accId:null, txId:null, expandedGroup:null, placeSearch:'', purposeSearch:'', pendingPlaceId:null, pendingPurposeId:null, remember:true };

function openTagModal(accId, txId){
  const a = getAccount(accId); const tx = a.transactions.find(x=>x.id===txId);
  tagModalState = {
    accId, txId,
    expandedGroup: tx.tagGroupId || null,
    placeSearch:'', purposeSearch:'',
    pendingPlaceId: tx.placeId || null,
    pendingPurposeId: tx.purposeId || null,
    remember: true,
  };
  renderTagModal();
}

function renderTagModal(){
  const { accId, txId, expandedGroup, placeSearch, purposeSearch, pendingPlaceId, pendingPurposeId } = tagModalState;
  const a = getAccount(accId); const tx = a.transactions.find(x=>x.id===txId);
  const desc = (tx.description || tx.altDescription || '').trim();
  const descUp = desc.toUpperCase();

  const groupsHtml = state.tagGroups.map(g=>{
    const open = expandedGroup === g.id;
    return `
      <div class="tag-tree-row lvl1" data-action="toggleTagGroupExpand" data-group="${g.id}">
        <span class="tag-tree-arrow">${open?'▾':'▸'}</span>
        <span style="flex:1;">${escapeHtml(g.name)}</span>
        ${g.savings?'<span class="badge green">savings</span>':''}
      </div>
      ${open ? renderPlacePurposePickers(g) : ''}
    `;
  }).join('');

  function renderPlacePurposePickers(g){
    const places = (g.places||[]).filter(p=>!placeSearch || p.name.toLowerCase().includes(placeSearch.toLowerCase()));
    const purposes = (g.purposes||[]).filter(p=>!purposeSearch || p.name.toLowerCase().includes(purposeSearch.toLowerCase()));
    const selectedPlace = pendingPlaceId ? (g.places||[]).find(p=>p.id===pendingPlaceId) : null;
    const showRemember = selectedPlace && desc && !selectedPlace.matches.some(m=>descUp.includes(m.toUpperCase())||m.toUpperCase().includes(descUp));
    return `
      <div class="tag-picker-cols">
        <div class="tag-picker-col">
          <div class="tag-picker-label">Place ${(g.places||[]).length ? `<span class="faint">(${(g.places||[]).length})</span>` : ''}</div>
          <input type="text" class="tag-search-input" id="place-search-input" placeholder="Search places…" value="${escapeHtml(placeSearch)}">
          <div class="tag-picker-list">
            ${places.length ? places.map(p=>`
              <div class="tag-tree-row lvl3 ${p.id===pendingPlaceId?'selected':''}" data-action="pickPlace" data-group="${g.id}" data-place="${p.id}">
                <span class="swatch"></span>${escapeHtml(p.name)}
              </div>`).join('') : `<div class="tag-tree-row lvl3 faint">${(g.places||[]).length?'No match.':'No places yet — add some in Settings.'}</div>`}
          </div>
        </div>
        <div class="tag-picker-col">
          <div class="tag-picker-label">Purpose ${(g.purposes||[]).length ? `<span class="faint">(${(g.purposes||[]).length})</span>` : ''}</div>
          <input type="text" class="tag-search-input" id="purpose-search-input" placeholder="Search purposes…" value="${escapeHtml(purposeSearch)}">
          <div class="tag-picker-list">
            ${purposes.length ? purposes.map(p=>`
              <div class="tag-tree-row lvl3 ${p.id===pendingPurposeId?'selected':''}" data-action="pickPurpose" data-group="${g.id}" data-purpose="${p.id}">
                ${escapeHtml(p.name)}
              </div>`).join('') : `<div class="tag-tree-row lvl3 faint">${(g.purposes||[]).length?'No match.':'No purposes yet — add some in Settings.'}</div>`}
          </div>
        </div>
      </div>
      ${showRemember ? `<label class="checkline" style="margin-top:10px;"><input type="checkbox" id="remember-place-cb" ${tagModalState.remember?'checked':''}> Always tag "${escapeHtml(desc)}" as ${escapeHtml(selectedPlace.name)}</label>` : ''}
      <div class="modal-actions">
        <button type="button" class="btn ghost sm" data-action="closeModal">Cancel</button>
        <button type="button" class="btn primary sm" data-action="applyTagSelection">Apply</button>
      </div>
    `;
  }

  openModal(`
    <div class="modal-head"><div class="modal-title">Tag transaction</div><span class="x-close" data-action="closeModal">✕</span></div>
    <div class="faint" style="font-size:12px;margin-bottom:14px;">${escapeHtml(txDisplayDescription(tx))}</div>
    <div id="tag-tree-wrap"><div class="tag-tree">${groupsHtml}</div></div>
    <div class="hint" style="margin-top:10px;">Manage places and purposes in Settings.</div>
    ${tx.tagGroupId ? `<div class="modal-actions" style="justify-content:flex-start;"><button class="btn ghost sm" data-action="clearTag" data-id="${accId}" data-tx="${txId}">Remove current tag</button></div>` : ''}
  `, {wide:true});

  // re-focus + restore cursor position on whichever search box was just typed in
  const focusId = tagModalState._focusId;
  if(focusId){
    const el = document.getElementById(focusId);
    if(el){ el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  }
  const placeSearchEl = document.getElementById('place-search-input');
  if(placeSearchEl) placeSearchEl.oninput = ()=>{ tagModalState.placeSearch = placeSearchEl.value; tagModalState._focusId = 'place-search-input'; renderTagModal(); };
  const purposeSearchEl = document.getElementById('purpose-search-input');
  if(purposeSearchEl) purposeSearchEl.oninput = ()=>{ tagModalState.purposeSearch = purposeSearchEl.value; tagModalState._focusId = 'purpose-search-input'; renderTagModal(); };
  const rememberCbEl = document.getElementById('remember-place-cb');
  if(rememberCbEl) rememberCbEl.onchange = ()=>{ tagModalState.remember = rememberCbEl.checked; };
}

ACTIONS.newTx = (t)=> openNewTxModal(t.dataset.id);
ACTIONS.tagTx = (t)=> openTagModal(t.dataset.id, t.dataset.tx);
ACTIONS.toggleTagGroupExpand = (t)=>{
  const gid = t.dataset.group;
  const wasSameGroup = tagModalState.expandedGroup === gid;
  tagModalState.expandedGroup = wasSameGroup ? null : gid;
  if(!wasSameGroup){
    // switching to a different group starts a fresh selection under it
    const a = getAccount(tagModalState.accId); const tx = a.transactions.find(x=>x.id===tagModalState.txId);
    const alreadyThisGroup = tx.tagGroupId === gid;
    tagModalState.pendingPlaceId = alreadyThisGroup ? tx.placeId||null : null;
    tagModalState.pendingPurposeId = alreadyThisGroup ? tx.purposeId||null : null;
  }
  tagModalState.placeSearch = ''; tagModalState.purposeSearch = ''; tagModalState._focusId = null;
  renderTagModal();
};
ACTIONS.pickPlace = (t)=>{
  const pid = t.dataset.place;
  tagModalState.pendingPlaceId = (tagModalState.pendingPlaceId===pid) ? null : pid;
  tagModalState._focusId = null;
  renderTagModal();
};
ACTIONS.pickPurpose = (t)=>{
  const pid = t.dataset.purpose;
  tagModalState.pendingPurposeId = (tagModalState.pendingPurposeId===pid) ? null : pid;
  tagModalState._focusId = null;
  renderTagModal();
};
ACTIONS.applyTagSelection = ()=>{
  const { accId, txId, expandedGroup, pendingPlaceId, pendingPurposeId } = tagModalState;
  const a = getAccount(accId); const tx = a.transactions.find(x=>x.id===txId);
  const rememberCb = document.getElementById('remember-place-cb');
  let learnedKeyword = false;
  if(pendingPlaceId && rememberCb && rememberCb.checked){
    const g = state.tagGroups.find(x=>x.id===expandedGroup);
    const place = g.places.find(p=>p.id===pendingPlaceId);
    const desc = (tx.description || tx.altDescription || '').trim();
    if(desc){ place.matches.push(desc.toUpperCase()); learnedKeyword = true; }
  }
  // dropping whatever liability payment the OLD tag may have created first,
  // so re-tagging (or clearing) never leaves a stale payment behind
  unlinkTxFromLiabilityIfPlaceTagged(tx);
  // apply the manual choice to THIS transaction first, so the retroactive
  // sweep below (which skips already-tagged transactions) doesn't double-count it
  if(pendingPlaceId || pendingPurposeId){
    tx.tagGroupId = expandedGroup; tx.placeId = pendingPlaceId; tx.purposeId = pendingPurposeId;
  } else {
    tx.tagGroupId = null; tx.placeId = null; tx.purposeId = null;
  }
  const extraCount = learnedKeyword ? applyPlaceToMatchingTransactions(expandedGroup, pendingPlaceId, pendingPurposeId) : 0;
  const liabLinked = linkTxToLiabilityIfTagged(a, tx);
  scheduleSave(); closeModal(); render();
  if(liabLinked) toast('Tagged — and logged as a payment against that liability', 'success');
  else if(extraCount > 0) toast(`Also tagged ${extraCount} other matching transaction${extraCount>1?'s':''}`, 'success');
};
ACTIONS.clearTag = (t)=>{
  const a=getAccount(t.dataset.id); const tx=a.transactions.find(x=>x.id===t.dataset.tx);
  unlinkTxFromLiabilityIfPlaceTagged(tx);
  tx.tagGroupId=null; tx.placeId=null; tx.purposeId=null;
  scheduleSave(); closeModal(); render();
};
/* =========================================================
   Part 7: CSV statement import
   ========================================================= */
function parseStatementCSV(text){
  const parsed = Papa.parse(text.trim(), { skipEmptyLines:true });
  const out = [];
  for(const r of parsed.data){
    if(!r || !r[0]) continue;
    const date = toIsoDate(cleanCsvField(r[0]));
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue; // skip header/garbage rows
    const dRaw = cleanCsvField(r[3]);
    const eRaw = cleanCsvField(r[4]);
    const gDesc = cleanCsvField(r[6]);
    out.push({
      date,
      code: cleanCsvField(r[2]),
      // D alone isn't reliably unique — recurring standing orders (e.g. "STAFF USD")
      // reuse the exact same D value every month, so combine it with the E-column
      // reference, which is genuinely unique per transaction across the whole statement.
      uniqueId: dRaw + '|' + eRaw,
      altDescription: cleanCsvField(r[5]),
      // Some standing-order rows leave G blank; when that happens, D often holds a
      // human-readable label instead of a reference code (e.g. "STAFF USD" rather
      // than an alphanumeric ID) — fall back to it when it reads like a label.
      description: gDesc || (dRaw.includes(' ') ? dRaw : ''),
      debit: parseAmount(cleanCsvField(r[8])),
      credit: parseAmount(cleanCsvField(r[9])),
      balance: r[10]!==undefined ? parseAmount(cleanCsvField(r[10])) : null,
    });
  }
  return out;
}

function openImportModal(accId){
  const a = getAccount(accId);
  openModal(`
    <div class="modal-head"><div class="modal-title">Import statement — ${escapeHtml(a.name)}</div><span class="x-close" data-action="closeModal">✕</span></div>
    <div class="field">
      <label>CSV export from BML internet banking</label>
      <input type="file" id="csv-file" accept=".csv,text/csv">
      <div class="hint">Columns expected: date, code, unique ID, description, debit, credit — same layout as your BML statement export.</div>
    </div>
    <div id="import-preview"></div>
  `, {wide:true});
  document.getElementById('csv-file').addEventListener('change', (e)=>{
    const file = e.target.files[0]; if(!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      let rows;
      try{ rows = parseStatementCSV(reader.result); }
      catch(err){ document.getElementById('import-preview').innerHTML = `<div class="banner">Could not read that file as a statement CSV.</div>`; return; }
      if(!rows.length){ document.getElementById('import-preview').innerHTML = `<div class="banner">No recognizable transaction rows found.</div>`; return; }
      renderImportPreview(accId, rows);
    };
    reader.readAsText(file);
  });
}

function classifyRows(a, rows){
  const existingIds = new Set(a.transactions.filter(t=>t.uniqueId).map(t=>t.uniqueId));
  const toAdd = [], toMerge = [];
  let skipped = 0;
  for(const row of rows){
    if(row.uniqueId && existingIds.has(row.uniqueId)){ skipped++; continue; }
    const isDebit = row.debit > 0;
    const manualMatch = a.transactions.find(t =>
      t.source==='manual' && !t.matched &&
      Math.abs(((isDebit?t.debit:t.credit)||0) - (isDebit?row.debit:row.credit)) < 0.005 &&
      daysBetween(t.date, row.date) <= 5
    );
    if(manualMatch) toMerge.push({row, manualMatch});
    else toAdd.push(row);
  }
  return { toAdd, toMerge, skipped };
}

function renderImportPreview(accId, rows){
  const a = getAccount(accId);
  const { toAdd, toMerge, skipped } = classifyRows(a, rows);
  document.getElementById('import-preview').innerHTML = `
    <div class="grid grid-3" style="margin:14px 0;">
      <div class="card card-tight"><div class="stat-label">New</div><div class="stat-value" style="font-size:20px;">${toAdd.length}</div></div>
      <div class="card card-tight"><div class="stat-label">Matched to manual entries</div><div class="stat-value" style="font-size:20px;">${toMerge.length}</div></div>
      <div class="card card-tight"><div class="stat-label">Already imported</div><div class="stat-value" style="font-size:20px;">${skipped}</div></div>
    </div>
    <div class="modal-actions">
      <button class="btn ghost" data-action="closeModal">Cancel</button>
      <button class="btn primary" data-action="confirmImport" data-id="${accId}">Import ${toAdd.length + toMerge.length} transaction${(toAdd.length+toMerge.length)!==1?'s':''}</button>
    </div>
  `;
  window.__pendingImport = { accId, rows };
}

function commitImport(accId, rows){
  const a = getAccount(accId);
  const { toAdd, toMerge, skipped } = classifyRows(a, rows);
  for(const {row, manualMatch} of toMerge){
    manualMatch.uniqueId = row.uniqueId || null;
    manualMatch.code = row.code || manualMatch.code;
    manualMatch.description = row.description || manualMatch.description;
    manualMatch.altDescription = row.altDescription;
    manualMatch.balance = row.balance;
    manualMatch.source = 'import';
    manualMatch.matched = true;
    if(manualMatch.isIncome===undefined) manualMatch.isIncome = isIncomeCode(row.code);
    if(!manualMatch.tagGroupId){
      const auto = autoTagForDescription(row.description);
      if(auto){ manualMatch.tagGroupId = auto.tagGroupId; manualMatch.placeId = auto.placeId; }
      else if(manualMatch.isIncome && manualMatch.credit>0){
        const salary = findOrCreateSalaryPlace();
        manualMatch.tagGroupId = salary.group.id; manualMatch.placeId = salary.place.id;
      }
    }
    linkTxToLiabilityIfTagged(a, manualMatch);
  }
  for(const row of toAdd){
    const auto = autoTagForDescription(row.description);
    const isIncomeTx = isIncomeCode(row.code);
    let tagGroupId = auto?auto.tagGroupId:null, placeId = auto?auto.placeId:null;
    if(!tagGroupId && isIncomeTx && row.credit>0){
      const salary = findOrCreateSalaryPlace();
      tagGroupId = salary.group.id; placeId = salary.place.id;
    }
    const tx = {
      id: uid('tx'), date: row.date, code: row.code, uniqueId: row.uniqueId||null,
      description: row.description, altDescription: row.altDescription, descriptionOverride:null,
      debit: row.debit, credit: row.credit, balance: row.balance,
      tagGroupId, placeId, purposeId: null,
      envelopeId:null, source:'import', matched:true, isIncome: isIncomeTx, _seq: Date.now()+Math.random(),
    };
    a.transactions.push(tx);
    linkTxToLiabilityIfTagged(a, tx);
  }
  const autoLinked = linkLiabilityPaymentsByAccountNumber();
  scheduleSave();
  closeModal();
  render();
  toast(`Imported ${toAdd.length} new, matched ${toMerge.length}, skipped ${skipped} duplicate${skipped!==1?'s':''}${autoLinked>0?` · linked ${autoLinked} to a liability`:''}`, 'success');
}

ACTIONS.openImport = (t)=> openImportModal(t.dataset.id);
ACTIONS.confirmImport = (t)=>{
  const p = window.__pendingImport;
  if(p) commitImport(p.accId, p.rows);
};
/* =========================================================
   Part 8: Liabilities
   ========================================================= */
function renderLiabilitiesList(){
  const open = state.liabilities.filter(l=>!l.closed);
  const closed = state.liabilities.filter(l=>l.closed);
  const body = `
    ${open.length ? `<div class="grid grid-3">${open.map(liabilityCardHtml).join('')}</div>` : `
      <div class="empty"><div class="t">No liabilities tracked</div><div style="font-size:12.5px;margin-bottom:14px;">Add a loan or something you owe someone.</div>
      <button class="btn primary" data-action="newLiability">+ New liability</button></div>`}
    ${closed.length ? `<div style="margin-top:26px;">
      <div class="section-title sm" style="margin-bottom:10px;">Paid off</div>
      <div class="grid grid-3">${closed.map(liabilityCardHtml).join('')}</div>
    </div>` : ''}
  `;
  return renderPage('Liabilities','Loans and debts, tracked to zero.',
    open.length||closed.length ? `<button class="btn primary" data-action="newLiability">+ New liability</button>` : '', body);
}

function liabilityCardHtml(l){
  const acc = getAccount(l.repaymentAccountId);
  if(l.trackingMode){
    const thisYear = new Date().getFullYear();
    const yearTotal = (l.payments||[]).filter(p=>Number(p.date.slice(0,4))===thisYear).reduce((s,p)=>s+p.amount,0);
    const allTimeTotal = (l.payments||[]).reduce((s,p)=>s+p.amount,0);
    return `
      <div class="card liab-card" data-action="openLiability" data-id="${l.id}" style="cursor:pointer;">
        <div class="acct-name">${escapeHtml(l.name)}</div>
        <div class="acct-meta">${acc?escapeHtml(acc.name):'no account set'} · tracking yearly totals</div>
        <div class="acct-balance" style="font-size:20px;margin-top:12px;">${fmtMoney(yearTotal)}<span style="font-size:12px;color:var(--text-dim);"> paid in ${thisYear}</span></div>
        <div class="liab-row"><span>${fmtMoney(allTimeTotal)} all-time</span><span>${(l.payments||[]).length} payment${(l.payments||[]).length!==1?'s':''}</span></div>
      </div>
    `;
  }
  const pct = l.principal>0 ? Math.min(100, (l.totalPaid/l.principal)*100) : 0;
  const remaining = Math.max(0, l.principal - l.totalPaid);
  return `
    <div class="card liab-card ${l.closed?'faint':''}" data-action="openLiability" data-id="${l.id}" style="cursor:pointer;">
      <div class="acct-name">${escapeHtml(l.name)}</div>
      <div class="acct-meta">${acc?escapeHtml(acc.name):'no account set'} · ${fmtMoney(l.monthlyRepayment)}/mo</div>
      <div class="acct-balance" style="font-size:20px;margin-top:12px;${remaining>0?'color:var(--red);':''}">${remaining>0?'−':''}${fmtMoney(remaining)}<span style="font-size:12px;color:var(--text-dim);"> ${remaining>0?'owed':'settled'}</span></div>
      <div class="progress"><div style="width:${pct}%"></div></div>
      <div class="liab-row"><span>${fmtMoney(l.totalPaid)} paid</span><span>${fmtMoney(l.principal)} total</span></div>
      ${l.closed?`<div style="margin-top:10px;"><span class="badge green">Paid off</span> ${l.interestPaid>0?`<span class="badge amber">${fmtMoney(l.interestPaid)} interest</span>`:''}</div>`:''}
    </div>
  `;
}

function openNewLiabilityModal(){
  openModal(`
    <div class="modal-head"><div class="modal-title">New liability</div><span class="x-close" data-action="closeModal">✕</span></div>
    <form id="new-liab-form">
      <div class="field"><label>Name</label><input type="text" name="name" placeholder="e.g. Car loan / Pay back Ali / Credit card" required></div>
      <label class="checkline" style="margin-bottom:12px;"><input type="checkbox" name="trackingMode"> Just track totals paid each year — not paying down a fixed balance</label>
      <div class="row">
        <div class="field"><label>Total amount owed (if applicable)</label><input type="number" step="0.01" name="principal"></div>
        <div class="field"><label>Typical monthly repayment (if applicable)</label><input type="number" step="0.01" name="monthlyRepayment"></div>
      </div>
      <div class="field"><label>Repayment account</label>
        <select name="repaymentAccountId">${state.accounts.filter(a=>!a.closed).map(a=>`<option value="${a.id}">${escapeHtml(accountLabel(a))}</option>`).join('')}</select>
      </div>
      <div class="row">
        <div class="field"><label>Account number (optional)</label><input type="text" name="accountNumber" placeholder="e.g. 7770000252078"></div>
        <div class="field"><label>Transaction type to auto-match (optional)</label><input type="text" name="matchCode" placeholder="e.g. Credit Card Payment"></div>
      </div>
      <div class="hint" style="margin-bottom:12px;">Either of these — a matching account number in the description, or a matching transaction type — links matching transactions automatically, past and future, without creating a duplicate.</div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-action="closeModal">Cancel</button>
        <button type="submit" class="btn primary">Add liability</button>
      </div>
    </form>
  `);
  document.getElementById('new-liab-form').onsubmit = (e)=>{
    e.preventDefault();
    const f = new FormData(e.target);
    state.liabilities.push({
      id: uid('liab'), name: f.get('name').trim(), trackingMode: !!f.get('trackingMode'),
      principal: parseAmount(f.get('principal')),
      monthlyRepayment: parseAmount(f.get('monthlyRepayment')), repaymentAccountId: f.get('repaymentAccountId'),
      accountNumber: f.get('accountNumber').trim() || null,
      matchCode: f.get('matchCode').trim() || null,
      totalPaid:0, interestPaid:0, payments:[], closed:false,
    });
    const linked = linkLiabilityPaymentsByAccountNumber();
    scheduleSave(); closeModal(); render();
    toast(linked>0 ? `Liability added — linked ${linked} existing transaction${linked>1?'s':''} already` : 'Liability added','success');
  };
}

var liabYearViewState = { liabId: null, year: null };
function selectedLiabYear(l){
  const years = liabilityYearsWithPayments(l);
  if(liabYearViewState.liabId !== l.id || !years.includes(liabYearViewState.year)){
    liabYearViewState = { liabId: l.id, year: years[0] };
  }
  return liabYearViewState.year;
}
const LIAB_MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];

function renderTrackingLiabilityDetail(l){
  const acc = getAccount(l.repaymentAccountId);
  const years = liabilityYearsWithPayments(l);
  const year = selectedLiabYear(l);
  const yearTotal = (l.payments||[]).filter(p=>Number(p.date.slice(0,4))===year).reduce((s,p)=>s+p.amount,0);
  const allTimeTotal = (l.payments||[]).reduce((s,p)=>s+p.amount,0);
  const byMonth = liabilityPaymentsByMonthForYear(l, year);

  const body = `
    <div class="card" style="margin-bottom:16px;">
      <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:14px;">
        <div>
          <div class="acct-name" style="font-size:19px;">${escapeHtml(l.name)}</div>
          <div class="acct-meta">Tracking yearly totals — paid from ${acc?escapeHtml(accountLabel(acc)):'—'}${l.matchCode?` · auto-detects "${escapeHtml(l.matchCode)}" transactions`:''}${l.accountNumber?` · auto-detects transactions to ${escapeHtml(l.accountNumber)}`:''}</div>
        </div>
        <div style="display:flex;gap:8px;">
          <button class="btn primary sm" data-action="logPayment" data-id="${l.id}">+ Log payment</button>
          <button class="btn ghost sm" data-action="editLiability" data-id="${l.id}">Edit</button>
        </div>
      </div>
      <div style="display:flex;gap:32px;flex-wrap:wrap;margin-top:18px;">
        <div><div class="stat-label">${year} total</div><div class="acct-balance">${fmtMoney(yearTotal)}</div></div>
        <div><div class="stat-label">All-time total</div><div class="acct-balance" style="font-size:17px;color:var(--text-dim);">${fmtMoney(allTimeTotal)}</div></div>
      </div>
    </div>
    <div class="card">
      <div class="section-head">
        <div class="section-title">Payments by month</div>
        <select id="liab-year-select">${years.map(y=>`<option value="${y}" ${y===year?'selected':''}>${y}</option>`).join('')}</select>
      </div>
      ${byMonth.length ? byMonth.map(m=>`
        <div style="margin-bottom:14px;">
          <div style="display:flex;justify-content:space-between;font-weight:700;padding:6px 2px;border-bottom:1px solid var(--shadow);">
            <span>${LIAB_MONTH_NAMES[Number(m.monthKey)-1]}</span><span>${fmtMoney(m.amount)}</span>
          </div>
          <div class="table-wrap"><table>
            <tbody>${m.payments.slice().sort((a,b)=>a.date.localeCompare(b.date)).map(p=>{
              const pAcc = getAccount(p.accountId);
              const ptx = pAcc ? pAcc.transactions.find(t=>t.id===p.txId) : null;
              const reconciled = !!(ptx && ptx.matched);
              return `<tr>
                <td style="width:120px;white-space:nowrap;">${fmtDate(p.date)}${p.autoLinked?' <span class="faint" style="font-size:10px;" title="Found automatically, not logged by hand">🔗</span>':''}</td>
                <td class="amt debit">−${fmtMoney(p.amount)}</td>
                <td class="faint" style="font-size:12px;">${escapeHtml(pAcc?accountLabel(pAcc):'—')}</td>
                <td>${reconciled?'<span class="badge green">reconciled</span>':'<span class="badge amber">awaiting statement</span>'}</td>
                <td><span class="x-close" data-action="removeLiabilityPayment" data-liab="${l.id}" data-pay="${p.id}" title="Remove this payment from this liability — the transaction itself is untouched">✕</span></td>
              </tr>`;
            }).join('')}</tbody>
          </table></div>
        </div>
      `).join('') : `<div class="empty"><div class="t">No payments in ${year}</div></div>`}
    </div>
  `;
  return renderPage(
    `<span data-action="backToLiabilities" style="cursor:pointer;color:var(--text-faint);">Liabilities</span> <span class="faint">/</span> ${escapeHtml(l.name)}`,
    '', '', body
  );
}

function renderLiabilityDetail(id){
  const l = state.liabilities.find(x=>x.id===id);
  if(!l) return renderLiabilitiesList();
  if(l.trackingMode) return renderTrackingLiabilityDetail(l);
  const acc = getAccount(l.repaymentAccountId);
  const remaining = Math.max(0, l.principal - l.totalPaid);
  const pct = l.principal>0 ? Math.min(100,(l.totalPaid/l.principal)*100) : 0;
  const payments = l.payments.slice().sort((a,b)=>b.date.localeCompare(a.date));

  const body = `
    <div class="card" style="margin-bottom:16px;">
      <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:14px;">
        <div>
          <div class="acct-name" style="font-size:19px;">${escapeHtml(l.name)}</div>
          <div class="acct-meta">Repaid from ${acc?escapeHtml(accountLabel(acc)):'—'} · ${fmtMoney(l.monthlyRepayment)} / month${l.accountNumber?` · auto-detects transactions to ${escapeHtml(l.accountNumber)}`:''}</div>
        </div>
        <div style="display:flex;gap:8px;">
          ${!l.closed?`<button class="btn primary sm" data-action="logPayment" data-id="${l.id}">+ Log payment</button>`:''}
          ${!l.closed?`<button class="btn ghost sm" data-action="openAddLoan" data-id="${l.id}">+ Add loan amount</button>`:''}
          ${!l.closed?`<button class="btn ghost sm" data-action="editLiability" data-id="${l.id}">Edit</button>`:''}
          ${!l.closed?`<button class="btn ghost sm" data-action="closeLiabilityConfirm" data-id="${l.id}">Close out</button>`:''}
          ${l.closed?`<button class="btn ghost sm" data-action="reopenLiability" data-id="${l.id}">Reopen</button>`:''}
        </div>
      </div>
      <div style="display:flex;gap:32px;flex-wrap:wrap;margin-top:18px;">
        <div><div class="stat-label">Remaining</div><div class="acct-balance" style="${remaining>0?'color:var(--red);':''}">${remaining>0?'−':''}${fmtMoney(remaining)}</div></div>
        <div><div class="stat-label">Paid so far</div><div class="acct-balance" style="font-size:17px;color:var(--text-dim);">${fmtMoney(l.totalPaid)}</div></div>
        <div><div class="stat-label">Original amount</div>${
          (l.loanAdditions && l.loanAdditions.length>1)
            ? `<div class="acct-balance" style="font-size:17px;color:var(--text-dim);cursor:pointer;border-bottom:1px dotted var(--text-dim);display:inline-block;" data-action="showLoanBreakdown" data-id="${l.id}" title="Click to see the separate amounts">${fmtMoney(l.principal)}</div>`
            : `<div class="acct-balance" style="font-size:17px;color:var(--text-dim);">${fmtMoney(l.principal)}</div>`
        }</div>
        ${l.closed?`<div><div class="stat-label">Interest paid</div><div class="acct-balance" style="font-size:17px;color:var(--amber);">${fmtMoney(l.interestPaid)}</div></div>`:''}
      </div>
      <div class="progress" style="margin-top:16px;"><div style="width:${pct}%"></div></div>
      ${l.closed?`<div style="margin-top:12px;"><span class="badge green">Paid off in full</span></div>`:''}
    </div>
    <div class="card">
      <div class="section-title" style="margin-bottom:12px;">Payment history</div>
      ${payments.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Date</th><th>Amount</th><th>Account</th><th>Statement status</th><th></th></tr></thead>
        <tbody>${payments.map(p=>{
          const pAcc = getAccount(p.accountId);
          const ptx = pAcc ? pAcc.transactions.find(t=>t.id===p.txId) : null;
          const reconciled = !!(ptx && ptx.matched);
          return `
          <tr>
            <td>${fmtDate(p.date)}${p.autoLinked?' <span class="faint" style="font-size:10.5px;" title="Found automatically by matching the liability\'s account number — not logged by hand">🔗 auto-detected</span>':''}</td>
            <td class="amt debit">−${fmtMoney(p.amount)}</td>
            <td>${escapeHtml(pAcc?accountLabel(pAcc):'—')}</td>
            <td>${reconciled?'<span class="badge green">reconciled</span>':'<span class="badge amber">awaiting statement</span>'}</td>
            <td><span class="x-close" data-action="removeLiabilityPayment" data-liab="${l.id}" data-pay="${p.id}" title="Remove this payment from this liability — the transaction itself is untouched">✕</span></td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>` : `<div class="empty"><div class="t">No payments logged yet</div></div>`}
    </div>
  `;
  return renderPage(
    `<span data-action="backToLiabilities" style="cursor:pointer;color:var(--text-faint);">Liabilities</span> <span class="faint">/</span> ${escapeHtml(l.name)}`,
    '', '', body
  );
}

function openLogPaymentModal(liabId){
  const l = state.liabilities.find(x=>x.id===liabId);
  openModal(`
    <div class="modal-head"><div class="modal-title">Log a payment</div><span class="x-close" data-action="closeModal">✕</span></div>
    <form id="log-payment-form">
      <div class="row">
        <div class="field"><label>Date</label><input type="date" name="date" value="${todayIso()}" required></div>
        <div class="field"><label>Amount</label><input type="number" step="0.01" name="amount" value="${l.monthlyRepayment>0?l.monthlyRepayment:''}" required></div>
      </div>
      <div class="field"><label>Paid from</label>
        <select name="accountId">${state.accounts.filter(a=>!a.closed).map(a=>`<option value="${a.id}" ${a.id===l.repaymentAccountId?'selected':''}>${escapeHtml(accountLabel(a))}</option>`).join('')}</select>
      </div>
      <div class="hint" style="margin-bottom:12px;">This debits the amount from that account right away. When you later import its statement, the real transaction will link up to this one automatically — same as any other manual entry.</div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-action="closeModal">Cancel</button>
        <button type="submit" class="btn primary">Log payment</button>
      </div>
    </form>
  `);
  document.getElementById('log-payment-form').onsubmit = (e)=>{
    e.preventDefault();
    const f = new FormData(e.target);
    const date = f.get('date'), amount = parseAmount(f.get('amount')), accountId = f.get('accountId');
    const acc = getAccount(accountId);
    if(!acc || amount<=0) return;

    const doLog = ()=>{
      const tx = {
        id: uid('tx'), date, code:'Loan Payment', uniqueId:null,
        description: `${l.name} repayment`, altDescription:'', descriptionOverride:null,
        debit: amount, credit:0, balance:null,
        tagGroupId:null, placeId:null, purposeId:null, envelopeId:null,
        source:'manual', matched:false, isIncome:false, _seq: Date.now(),
      };
      acc.transactions.push(tx);
      l.payments.push({ id: uid('pay'), date, amount, accountId, txId: tx.id });
      l.totalPaid += amount;
      if(!l.trackingMode && l.totalPaid > l.principal) l.interestPaid = l.totalPaid - l.principal;
      scheduleSave(); closeModal(); render();
      toast(`Payment logged — ${fmtMoney(amount)} debited from ${acc.name}`, 'success');
    };
    // instead of logging a brand-new debit, attach the payment record to a
    // transaction that's already there — e.g. one the bank already deducted
    // and you later imported — so nothing gets double-counted.
    const doLinkToExisting = (candidate)=>{
      l.payments = l.payments || [];
      l.payments.push({ id: uid('pay'), date: candidate.date, amount: candidate.debit, accountId, txId: candidate.id });
      l.totalPaid += candidate.debit;
      if(!l.trackingMode && l.totalPaid > l.principal) l.interestPaid = l.totalPaid - l.principal;
      scheduleSave(); closeModal(); render();
      toast(`Linked — ${fmtMoney(candidate.debit)} on ${fmtDate(candidate.date)}`, 'success');
    };

    const allDups = findPossibleDuplicates(acc, date, amount, true);
    if(allDups.length){
      const linkable = allDups.filter(t => !liabilityLinkedTxIds().has(t.id));
      duplicateConfirmDialog('Possible duplicate',
        `There's already a debit of ${fmtMoney(amount)} around ${fmtDate(date)} in ${escapeHtml(acc.name)} (${escapeHtml(txDisplayDescription(allDups[0]))}). Log this as a new payment, or link it to the existing transaction instead?`,
        linkable, doLog, 'Log anyway', doLinkToExisting);
    } else doLog();
  };
}

function closeLiability(id){
  const l = state.liabilities.find(x=>x.id===id);
  l.closed = true;
  l.interestPaid = Math.max(0, l.totalPaid - l.principal);
  scheduleSave(); render();
  toast('Liability closed out — nicely done','success');
}
function reopenLiability(id){
  const l = state.liabilities.find(x=>x.id===id);
  if(!l) return;
  l.closed = false;
  l.interestPaid = Math.max(0, l.totalPaid - l.principal);
  scheduleSave(); render();
  toast('Liability reopened','success');
}
// Removes a payment that shouldn't have counted against this liability —
// e.g. a transaction that only coincidentally matched (same person, same
// account number) but wasn't actually a payment toward it. This only
// detaches the PAYMENT RECORD: the real transaction it pointed at is never
// touched or deleted. The transaction is also marked so the account-number/
// matchCode sweep won't just reattach it on the next import — a manual
// re-link (tagging it, or "Link to existing" on a future duplicate warning)
// still works, since that's a deliberate choice, not a guess.
function removeLiabilityPayment(liabId, payId){
  const l = state.liabilities.find(x=>x.id===liabId);
  if(!l) return;
  const idx = (l.payments||[]).findIndex(p=>p.id===payId);
  if(idx<0) return;
  const p = l.payments[idx];
  l.payments.splice(idx,1);
  l.totalPaid = Math.max(0, (l.totalPaid||0) - p.amount);
  if(!l.trackingMode) l.interestPaid = Math.max(0, l.totalPaid - l.principal);
  if(p.txId){
    const pAcc = getAccount(p.accountId);
    const tx = pAcc && pAcc.transactions.find(t=>t.id===p.txId);
    if(tx) tx.liabilityLinkDismissed = true;
  }
  scheduleSave(); render();
  toast('Payment removed from this liability — the transaction itself is untouched', 'success');
}

// Borrowing more from the same person/lender later doesn't replace the
// original loan — it stacks on top of it. This adds to both the total
// "original amount" and what's still owed, while keeping each separate
// amount on record (no dates needed — just the figures) so "Original
// amount" can be broken back down into what was actually lent, and when.
function openAddLoanModal(liabId){
  const l = state.liabilities.find(x=>x.id===liabId);
  openModal(`
    <div class="modal-head"><div class="modal-title">Add loan amount</div><span class="x-close" data-action="closeModal">✕</span></div>
    <form id="add-loan-form">
      <div class="field"><label>How much did you take this time?</label><input type="number" step="0.01" name="amount" required></div>
      <div class="hint" style="margin-bottom:12px;">Adds to both the total original amount and what's still owed. This doesn't touch any transaction or account — it's just the loan's own figures.</div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-action="closeModal">Cancel</button>
        <button type="submit" class="btn primary">Add to loan</button>
      </div>
    </form>
  `);
  document.getElementById('add-loan-form').onsubmit = (e)=>{
    e.preventDefault();
    const f = new FormData(e.target);
    const amount = parseAmount(f.get('amount'));
    if(amount<=0) return;
    if(!l.loanAdditions || !l.loanAdditions.length){
      l.loanAdditions = [{ id: uid('loanadd'), amount: l.principal }]; // seed with the original amount first
    }
    l.loanAdditions.push({ id: uid('loanadd'), amount });
    l.principal += amount;
    scheduleSave(); closeModal(); render();
    toast(`Added ${fmtMoney(amount)} — now owed ${fmtMoney(Math.max(0, l.principal-l.totalPaid))}`, 'success');
  };
}
function openLoanBreakdownModal(liabId){
  const l = state.liabilities.find(x=>x.id===liabId);
  const items = (l.loanAdditions && l.loanAdditions.length) ? l.loanAdditions : [{ id:'only', amount: l.principal }];
  const total = items.reduce((s,it)=>s+it.amount,0);
  openModal(`
    <div class="modal-head"><div class="modal-title">${escapeHtml(l.name)} — separate loans</div><span class="x-close" data-action="closeModal">✕</span></div>
    <div class="table-wrap"><table>
      <tbody>${items.map((it,i)=>`<tr><td>${i===0?'Original':'Addition '+i}</td><td class="amt debit">${fmtMoney(it.amount)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td style="font-weight:700;">Total</td><td class="amt debit" style="font-weight:700;">${fmtMoney(total)}</td></tr></tfoot>
    </table></div>
  `);
}
ACTIONS.openAddLoan = (t)=> openAddLoanModal(t.dataset.id);
ACTIONS.showLoanBreakdown = (t)=> openLoanBreakdownModal(t.dataset.id);

function openEditLiabilityModal(id){
  const l = state.liabilities.find(x=>x.id===id);
  openModal(`
    <div class="modal-head"><div class="modal-title">Edit liability</div><span class="x-close" data-action="closeModal">✕</span></div>
    <form id="edit-liab-form">
      <div class="field"><label>Name</label><input type="text" name="name" value="${escapeHtml(l.name)}" required></div>
      <label class="checkline" style="margin-bottom:12px;"><input type="checkbox" name="trackingMode" ${l.trackingMode?'checked':''}> Just track totals paid each year — not paying down a fixed balance</label>
      <div class="row">
        <div class="field"><label>Total amount owed (if applicable)</label><input type="number" step="0.01" name="principal" value="${l.principal}"></div>
        <div class="field"><label>Typical monthly repayment (if applicable)</label><input type="number" step="0.01" name="monthlyRepayment" value="${l.monthlyRepayment}"></div>
      </div>
      <div class="field"><label>Repayment account</label>
        <select name="repaymentAccountId">${state.accounts.filter(a=>!a.closed).map(a=>`<option value="${a.id}" ${a.id===l.repaymentAccountId?'selected':''}>${escapeHtml(accountLabel(a))}</option>`).join('')}</select>
        <div class="hint">This only changes where future logged payments go — it doesn't move any payments you've already logged.</div>
      </div>
      <div class="row">
        <div class="field"><label>Account number (optional)</label><input type="text" name="accountNumber" value="${escapeHtml(l.accountNumber||'')}" placeholder="e.g. 7770000252078"></div>
        <div class="field"><label>Transaction type to auto-match (optional)</label><input type="text" name="matchCode" value="${escapeHtml(l.matchCode||'')}" placeholder="e.g. Credit Card Payment"></div>
      </div>
      <div class="hint" style="margin-bottom:12px;">Either of these — a matching account number in the description, or a matching transaction type — links matching transactions automatically, past and future, without creating a duplicate.</div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-action="closeModal">Cancel</button>
        <button type="submit" class="btn primary">Save changes</button>
      </div>
    </form>
  `);
  document.getElementById('edit-liab-form').onsubmit = (e)=>{
    e.preventDefault();
    const f = new FormData(e.target);
    l.name = f.get('name').trim();
    l.trackingMode = !!f.get('trackingMode');
    l.principal = parseAmount(f.get('principal'));
    l.monthlyRepayment = parseAmount(f.get('monthlyRepayment'));
    l.repaymentAccountId = f.get('repaymentAccountId');
    l.accountNumber = f.get('accountNumber').trim() || null;
    l.matchCode = f.get('matchCode').trim() || null;
    const linked = linkLiabilityPaymentsByAccountNumber();
    scheduleSave(); closeModal(); render();
    toast(linked>0 ? `Saved — linked ${linked} existing transaction${linked>1?'s':''} to this liability` : 'Liability updated','success');
  };
}

AFTER_RENDER_HOOKS.liabilities = function(){
  const sel = document.getElementById('liab-year-select');
  if(sel) sel.onchange = ()=>{ liabYearViewState.year = Number(sel.value); render(); };
};
ACTIONS.newLiability = openNewLiabilityModal;
ACTIONS.openLiability = (t)=> go('liabilities',{id:t.dataset.id});
ACTIONS.backToLiabilities = ()=> go('liabilities');
ACTIONS.logPayment = (t)=> openLogPaymentModal(t.dataset.id);
ACTIONS.editLiability = (t)=> openEditLiabilityModal(t.dataset.id);
ACTIONS.closeLiabilityConfirm = (t)=>{
  const id = t.dataset.id;
  confirmDialog('Close this liability?','If you have paid more than the original amount, the difference will be recorded as interest paid.',()=>closeLiability(id),'Close out');
};
ACTIONS.reopenLiability = (t)=> reopenLiability(t.dataset.id);
ACTIONS.removeLiabilityPayment = (t)=>{
  const liabId = t.dataset.liab, payId = t.dataset.pay;
  confirmDialog('Remove this payment?','This only takes it out of this liability\'s history — the transaction itself stays exactly as it is, and Remaining goes back up.', ()=>removeLiabilityPayment(liabId, payId), 'Remove', true);
};
/* =========================================================
   Part 9: Yearly Flow (Sankey)
   ========================================================= */
var flowYear = new Date().getFullYear();
var flowZoom = 1;
const FLOW_PALETTE = ['#000080','#800080','#008080','#808000','#800000','#0000ff','#ff00ff','#808080'];

function yearsWithData(){
  const set = new Set();
  for(const acc of state.accounts) for(const tx of liveTx(acc)) set.add(Number(attributedMonthKey(tx.date).slice(0,4)));
  set.add(new Date().getFullYear());
  return [...set].sort((a,b)=>b-a);
}

function computeYearFlow(year){
  const cats = {};
  let income = 0;
  for(const acc of state.accounts){
    for(const tx of liveTx(acc)){
      if(Number(attributedMonthKey(tx.date).slice(0,4)) !== year) continue;
      if(tx.credit && tx.isIncome) income += convertToMVR(tx.credit, acc.currency) || 0;
      // internal transfers aren't spending — the money's still yours, just
      // moved or in a different form. It only shows up here once it's
      // actually spent on something, from wherever it ends up.
      if(tx.debit && !isExcludedFromSpending(tx)){
        const mvr = convertToMVR(tx.debit, acc.currency) || 0;
        const g = tx.tagGroupId ? state.tagGroups.find(x=>x.id===tx.tagGroupId) : null;
        const key = g ? g.id : '__untagged__';
        if(!cats[key]) cats[key] = { groupId: g?g.id:null, name: g?g.name:'Untagged', savings: g?!!g.savings:false, amount:0 };
        cats[key].amount += mvr;
      }
    }
  }
  return { income, categories: Object.values(cats).filter(c=>c.amount>0.005) };
}

// Beyond a handful of categories, thin slivers get unreadable no matter how
// much space they're given — fold the smallest ones into "Other" so every
// visible label has room to breathe.
function consolidateCategories(categories, maxVisible){
  if(categories.length <= maxVisible) return categories.slice();
  const sorted = categories.slice().sort((a,b)=> (b.savings-a.savings) || (b.amount-a.amount));
  const kept = sorted.slice(0, maxVisible - 1);
  const rest = sorted.slice(maxVisible - 1);
  const otherAmount = rest.reduce((s,c)=>s+c.amount, 0);
  if(otherAmount > 0.005) kept.push({ name:'Other', savings:false, amount:otherAmount, other:true });
  return kept;
}

function renderFlow(){
  const { income, categories: rawCategories } = computeYearFlow(flowYear);
  const categories = consolidateCategories(rawCategories, 7);
  categories.sort((a,b)=> (b.savings-a.savings) || (a.other?1:0)-(b.other?1:0) || (b.amount-a.amount));
  const totalOut = categories.reduce((s,c)=>s+c.amount,0);
  const leftover = income - totalOut;

  const body = income<=0 && !categories.length ? `
    <div class="empty"><div class="t">No flow to show for ${flowYear}</div>
    <div style="font-size:12.5px;">Mark some credit transactions as income, and tag your spending, to see the year come together here.</div></div>
  ` : `
    <div class="card sankey-wrap" id="sankey-fit-wrap">
      <div id="sankey-zoom-wrap">${sankeySvg(income, categories, leftover)}</div>
    </div>
    <div class="grid grid-3" id="flow-stats-grid" style="margin-top:16px;">
      <div class="card card-tight"><div class="stat-label">Income</div><div class="stat-value" style="font-size:19px;">${fmtMoney(income)}</div></div>
      <div class="card card-tight"><div class="stat-label">Savings</div><div class="stat-value" style="font-size:19px;color:var(--green);">${fmtMoney(categories.filter(c=>c.savings).reduce((s,c)=>s+c.amount,0))}</div></div>
      <div class="card card-tight"><div class="stat-label">Spent</div><div class="stat-value" style="font-size:19px;">${fmtMoney(categories.filter(c=>!c.savings).reduce((s,c)=>s+c.amount,0))}</div></div>
    </div>
  `;

  return renderPage('Yearly Flow', 'Where a year of income actually went.', `
    <button class="btn icon ghost sm" data-action="flowZoomOut" title="Zoom out">−</button>
    <button class="btn ghost sm" data-action="flowZoomReset" title="Reset to fit the screen">Reset view</button>
    <button class="btn icon ghost sm" data-action="flowZoomIn" title="Zoom in">+</button>
    <select id="flow-year-select" style="width:auto;">${yearsWithData().map(y=>`<option value="${y}" ${y===flowYear?'selected':''}>${y}</option>`).join('')}</select>
  `, body);
}

function sankeySvg(income, categories, leftover){
  // The canvas height is DERIVED from actual content, never fixed — a fixed
  // height meant nodes forced to their readable minimum (many small
  // categories) could push the real total past the canvas and get silently
  // clipped off the bottom. Sizing it to content first means nothing is ever
  // cut off; sizeSankeyToFit() + zoom then scale the WHOLE thing uniformly
  // to fit (or exceed, when zoomed) the available screen space.
  const W = 900, pad = 20;
  const nodeW = 18;
  const minNodeH = 26; // enough room for one legible label line, never overlaps a neighbor
  const gap = 14;
  const refH = 400; // fixed dollars-per-pixel reference scale for proportional sizing
  const leftX = pad, rightX = W - pad - nodeW;
  const denom = Math.max(income, categories.reduce((s,c)=>s+c.amount,0), 1);

  let nodes = categories.map(c => ({ ...c, h: Math.max(minNodeH, (c.amount/denom)*refH) }));
  if(leftover > 0.01) nodes.push({ name:'Left over', amount:leftover, savings:false, leftover:true, h: Math.max(minNodeH,(leftover/denom)*refH) });

  const totalNodesH = nodes.reduce((s,n)=>s+n.h,0) + Math.max(0,nodes.length-1)*gap;
  const usableH = Math.max(totalNodesH, refH); // canvas grows to fit content; only ever the floor, never a ceiling
  const H = usableH + pad*2;

  const incomeH = Math.max(minNodeH, (income/denom) * refH);
  const incomeY = pad + (usableH - incomeH)/2;
  let cursorY = pad + Math.max(0, (usableH - totalNodesH)/2);

  let colorI = 0;
  const ribbons = [];
  const nodeRects = [];
  const labels = [];
  let incomeCursor = incomeY;

  for(const n of nodes){
    const color = n.leftover ? '#808080' : n.other ? '#a0a0a0' : n.savings ? '#008000' : FLOW_PALETTE[(colorI++) % FLOW_PALETTE.length];
    const y0 = cursorY, y1 = cursorY + n.h;
    const srcY0 = incomeCursor, srcY1 = incomeCursor + n.h;
    incomeCursor += n.h;

    const midX = (leftX+nodeW + rightX)/2;
    ribbons.push(`<path d="M ${leftX+nodeW} ${srcY0} C ${midX} ${srcY0}, ${midX} ${y0}, ${rightX} ${y0}
      L ${rightX} ${y1} C ${midX} ${y1}, ${midX} ${srcY1}, ${leftX+nodeW} ${srcY1} Z"
      fill="${color}" opacity="0.4" stroke="${color}" stroke-width="0.5"/>`);

    // clicking any node (the block or its label) drills into what makes up that
    // amount — purposes within a category, or the transactions behind Left
    // over / Other / Untagged. All wrapped in one <g> so either the colored
    // block or the text label triggers it.
    const clickAttrs = n.leftover ? `data-action="drillFlowLeftover"`
      : n.other ? `data-action="drillFlowOther"`
      : n.groupId ? `data-action="drillFlowCategory" data-group="${n.groupId}" data-name="${escapeHtml(n.name)}"`
      : `data-action="drillFlowUntagged"`;
    nodeRects.push(`<g ${clickAttrs} style="cursor:pointer;">
      <rect x="${rightX}" y="${y0}" width="${nodeW}" height="${n.h}" fill="${color}" stroke="#000" stroke-width="1"/>
    </g>`);
    // one line per node (name — amount) so short nodes never collide with their neighbor's label
    labels.push(`<text ${clickAttrs} style="cursor:pointer;" x="${rightX+nodeW+10}" y="${(y0+y1)/2+4.5}" fill="#000000" font-size="13" font-family="Tahoma"><tspan font-weight="700">${escapeHtml(n.name)}</tspan><tspan fill="#3a3a3a" font-family="Consolas" font-size="11.5"> — ${fmtMoney(n.amount)}</tspan></text>`);
    cursorY += n.h + gap;
  }

  // preserveAspectRatio="xMidYMid meet" scales the WHOLE diagram down (or up,
  // when zoomed) uniformly to fit whatever box it's given — never distorts,
  // never clips, since the viewBox above already exactly matches the content.
  return `<svg viewBox="0 0 ${W+220} ${H}" preserveAspectRatio="xMidYMid meet" style="width:100%;height:100%;display:block;background:#d4d0c8;">
    ${ribbons.join('')}
    <rect x="${leftX}" y="${incomeY}" width="${nodeW}" height="${incomeH}" fill="#000080" stroke="#000" stroke-width="1"/>
    <text x="${leftX-8}" y="${incomeY-10}" fill="#000000" font-size="13" font-weight="700" font-family="Tahoma">Income</text>
    <text x="${leftX-8}" y="${incomeY+incomeH+18}" fill="#3a3a3a" font-size="11.5" font-family="Consolas">${fmtMoney(income)}</text>
    ${nodeRects.join('')}
    ${labels.join('')}
  </svg>`;
}

// Measures exactly how much vertical room is left below the page's topbar
// and above the stats-grid row, and sizes the OUTER viewport to fill
// precisely that — no scrolling at zoom=1. The INNER zoom-wrap is sized to
// viewport-height × flowZoom; growing it beyond the (scroll-enabled) outer
// viewport is what makes "zoom in" work — the meet-scaled SVG renders
// larger to fill the bigger inner box, and you scroll to see the rest.
function sizeSankeyToFit(){
  if(route.view !== 'flow') return;
  const main = document.querySelector('.main');
  const wrap = document.getElementById('sankey-fit-wrap');
  const zoomWrap = document.getElementById('sankey-zoom-wrap');
  const statsGrid = document.getElementById('flow-stats-grid');
  if(!main || !wrap || !zoomWrap) return;
  const mainRect = main.getBoundingClientRect();
  const wrapTop = wrap.getBoundingClientRect().top;
  const mainStyle = getComputedStyle(main);
  const mainPaddingBottom = parseFloat(mainStyle.paddingBottom) || 0;
  const statsGridSpace = statsGrid ? statsGrid.offsetHeight + 16 : 0; // +16 = its own margin-top
  const visibleBottom = mainRect.top + main.clientHeight;
  const available = visibleBottom - wrapTop - mainPaddingBottom;
  const viewportH = Math.max(220, available - statsGridSpace);
  wrap.style.height = viewportH + 'px';
  zoomWrap.style.width = (100 * flowZoom) + '%';
  zoomWrap.style.height = (viewportH * flowZoom) + 'px';
}

ACTIONS.flowZoomIn = ()=>{ flowZoom = Math.min(3, Math.round((flowZoom + 0.25) * 100) / 100); sizeSankeyToFit(); };
ACTIONS.flowZoomOut = ()=>{ flowZoom = Math.max(1, Math.round((flowZoom - 0.25) * 100) / 100); sizeSankeyToFit(); };
ACTIONS.flowZoomReset = ()=>{ flowZoom = 1; sizeSankeyToFit(); };

AFTER_RENDER_HOOKS.flow = function(){
  const sel = document.getElementById('flow-year-select');
  if(sel) sel.onchange = ()=>{ flowYear = Number(sel.value); flowZoom = 1; render(); };
  sizeSankeyToFit();
};
window.addEventListener('resize', sizeSankeyToFit);

/* =========================================================
   Yearly Flow drill-down — click a category (or Left over / Other /
   Untagged) to see the purposes behind it, click a purpose to see the
   actual transactions, and edit/tag/note/delete them right from there.
   ========================================================= */
function computeGroupBreakdown(groupId, year, byField){
  const g = state.tagGroups.find(x=>x.id===groupId);
  const buckets = {};
  for(const acc of state.accounts){
    for(const tx of liveTx(acc)){
      if(tx.tagGroupId !== groupId || !tx.debit) continue;
      if(Number(attributedMonthKey(tx.date).slice(0,4)) !== year) continue;
      const mvr = convertToMVR(tx.debit, acc.currency) || 0;
      const key = tx[byField] || '__none__';
      if(!buckets[key]){
        let name = byField==='purposeId' ? 'No purpose set' : 'Unknown place';
        if(tx[byField] && g){
          const list = byField==='purposeId' ? g.purposes : g.places;
          const found = (list||[]).find(x=>x.id===tx[byField]);
          if(found) name = found.name;
        }
        buckets[key] = { key, name, amount:0 };
      }
      buckets[key].amount += mvr;
    }
  }
  return Object.values(buckets).sort((a,b)=>b.amount-a.amount);
}
function collectGroupTransactions(groupId, year, byField, key){
  const rows = [];
  for(const acc of state.accounts){
    for(const tx of liveTx(acc)){
      if(tx.tagGroupId !== groupId || !tx.debit) continue;
      if(Number(attributedMonthKey(tx.date).slice(0,4)) !== year) continue;
      if((tx[byField] || '__none__') !== key) continue;
      rows.push({ tx, acc });
    }
  }
  return rows.sort((a,b)=> a.tx.date < b.tx.date ? 1 : -1);
}
function collectUntaggedTransactions(year){
  const rows = [];
  for(const acc of state.accounts){
    for(const tx of liveTx(acc)){
      if(tx.tagGroupId || !tx.debit) continue;
      if(Number(attributedMonthKey(tx.date).slice(0,4)) !== year) continue;
      rows.push({ tx, acc });
    }
  }
  return rows.sort((a,b)=> a.tx.date < b.tx.date ? 1 : -1);
}

function openFlowCategoryModal(groupId, groupName){
  const breakdown = computeGroupBreakdown(groupId, flowYear, 'purposeId');
  openModal(`
    <div class="modal-head"><div class="modal-title">${escapeHtml(groupName)} — ${flowYear}</div><span class="x-close" data-action="closeModal">✕</span></div>
    <div class="faint" style="font-size:12px;margin-bottom:12px;">What this ${fmtMoney(breakdown.reduce((s,b)=>s+b.amount,0))} actually went to.</div>
    ${breakdown.length ? breakdown.map(b=>`
      <div class="settings-item" style="margin-bottom:6px;cursor:pointer;" data-action="drillFlowPurpose" data-group="${groupId}" data-key="${escapeHtml(b.key)}" data-name="${escapeHtml(b.name)}" data-title="${escapeHtml(groupName)}">
        <div style="font-size:13px;">${escapeHtml(b.name)}</div>
        <div class="num" style="font-size:13px;">${fmtMoney(b.amount)}</div>
      </div>`).join('') : `<div class="faint">No transactions found for ${flowYear}.</div>`}
  `, {wide:true});
}

function openFlowOtherModal(){
  const { categories: rawCategories } = computeYearFlow(flowYear);
  const consolidated = consolidateCategories(rawCategories, 7);
  const visibleNames = new Set(consolidated.filter(c=>!c.other).map(c=>c.name));
  const folded = rawCategories.filter(c=>!visibleNames.has(c.name)).sort((a,b)=>b.amount-a.amount);
  openModal(`
    <div class="modal-head"><div class="modal-title">Other — ${flowYear}</div><span class="x-close" data-action="closeModal">✕</span></div>
    <div class="faint" style="font-size:12px;margin-bottom:12px;">Smaller categories folded together on the diagram — click one to see what's in it.</div>
    ${folded.length ? folded.map(c=>{
      const attrs = c.groupId ? `data-action="drillFlowCategory" data-group="${c.groupId}" data-name="${escapeHtml(c.name)}"` : `data-action="drillFlowUntagged"`;
      return `<div class="settings-item" style="margin-bottom:6px;cursor:pointer;" ${attrs}>
        <div style="font-size:13px;">${escapeHtml(c.name)}</div>
        <div class="num" style="font-size:13px;">${fmtMoney(c.amount)}</div>
      </div>`;
    }).join('') : `<div class="faint">Nothing found.</div>`}
  `, {wide:true});
}

function openFlowLeftoverModal(){
  // Left over = income minus tracked spending. The only CONCRETE transactions
  // inside it are internal transfers (excluded from the category breakdown
  // by design) — the rest is genuinely just unspent balance, with no
  // transaction behind it to show.
  const itGroup = state.tagGroups.find(g => g.name === 'Internal Transfer');
  const breakdown = itGroup ? computeGroupBreakdown(itGroup.id, flowYear, 'placeId') : [];
  openModal(`
    <div class="modal-head"><div class="modal-title">Left over — ${flowYear}</div><span class="x-close" data-action="closeModal">✕</span></div>
    <div class="faint" style="font-size:12px;margin-bottom:12px;">${breakdown.length ? 'Internal transfers made up part of this — the rest is simply unspent, still sitting in your accounts.' : 'This is simply unspent — still sitting in your accounts, nothing to drill into.'}</div>
    ${breakdown.length ? breakdown.map(b=>`
      <div class="settings-item" style="margin-bottom:6px;cursor:pointer;" data-action="drillFlowPurpose" data-group="${itGroup.id}" data-key="${escapeHtml(b.key)}" data-name="${escapeHtml(b.name)}" data-title="Internal Transfer" data-byfield="placeId">
        <div style="font-size:13px;">${escapeHtml(b.name)}</div>
        <div class="num" style="font-size:13px;">${fmtMoney(b.amount)}</div>
      </div>`).join('') : ''}
  `, {wide:true});
}

function openFlowTransactionListModal(title, rows){
  openModal(`
    <div class="modal-head"><div class="modal-title">${escapeHtml(title)}</div><span class="x-close" data-action="closeModal">✕</span></div>
    ${rows.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Date</th><th>Description</th><th>Account</th><th>Amount</th><th></th></tr></thead>
      <tbody>${rows.map(({tx,acc})=>`
        <tr>
          <td class="num" style="white-space:nowrap;color:var(--text-dim);">${fmtDate(tx.date)}</td>
          <td>${escapeHtml(txDisplayDescription(tx))}${tx.notes?`<div class="faint" style="font-size:10.5px;margin-top:2px;" title="${escapeHtml(tx.notes)}">🗒️ ${escapeHtml(tx.notes.length>36?tx.notes.slice(0,36)+'…':tx.notes)}</div>`:''}</td>
          <td class="faint" style="font-size:12px;">${escapeHtml(acc.name)}</td>
          <td class="amt debit">−${fmtMoney(tx.debit)}</td>
          <td style="white-space:nowrap;">
            ${!tx.matched?`<span class="x-close" data-action="editTx" data-id="${acc.id}" data-tx="${tx.id}" title="Edit" style="margin-right:6px;">✎</span>`:''}
            <span class="x-close" data-action="editNote" data-id="${acc.id}" data-tx="${tx.id}" title="${tx.notes?'Edit note':'Add note'}" style="margin-right:6px;">🗒️</span>
            <span class="x-close" data-action="tagTx" data-id="${acc.id}" data-tx="${tx.id}" title="Tag">🏷️</span>
          </td>
        </tr>`).join('')}</tbody>
    </table></div>` : `<div class="faint">No transactions found.</div>`}
  `, {wide:true});
}

ACTIONS.drillFlowCategory = (t)=> openFlowCategoryModal(t.dataset.group, t.dataset.name);
ACTIONS.drillFlowOther = ()=> openFlowOtherModal();
ACTIONS.drillFlowLeftover = ()=> openFlowLeftoverModal();
ACTIONS.drillFlowUntagged = ()=> openFlowTransactionListModal(`Untagged — ${flowYear}`, collectUntaggedTransactions(flowYear));
ACTIONS.drillFlowPurpose = (t)=>{
  const byField = t.dataset.byfield || 'purposeId';
  const rows = collectGroupTransactions(t.dataset.group, flowYear, byField, t.dataset.key);
  openFlowTransactionListModal(`${t.dataset.title} — ${t.dataset.name}`, rows);
};
/* =========================================================
   Part 10: Settings
   ========================================================= */
// Settings page collapse state — purely a UI convenience, not saved with your
// data (like tagModalState / flowZoom elsewhere). Everything starts
// collapsed: the page used to dump every section open at once, which made it
// hard to find anything. Each top-level section opens on its own ("sections"),
// and — mirroring the Tag transaction modal's own Place/Purpose picker —
// each tag group inside "Tags" opens independently too ("groups"), showing
// just its Places/Purposes editor once you expand that one group.
var settingsUiState = { sections:{}, groups:{} };
function settingsSectionHtml(key, title, bodyHtml, headerExtra){
  const open = !!settingsUiState.sections[key];
  return `
    <div class="card" style="margin-bottom:16px;">
      <div class="section-head" data-action="toggleSettingsSection" data-section="${key}" style="cursor:pointer;">
        <div class="section-title">${escapeHtml(title)}</div>
        <div style="display:flex;align-items:center;gap:10px;">
          ${headerExtra||''}
          <span class="tag-tree-arrow">${open?'▾':'▸'}</span>
        </div>
      </div>
      ${open ? `<div style="margin-top:14px;">${bodyHtml}</div>` : ''}
    </div>
  `;
}
ACTIONS.toggleSettingsSection = (t)=>{
  const key = t.dataset.section;
  settingsUiState.sections[key] = !settingsUiState.sections[key];
  render();
};
ACTIONS.toggleTagGroupSettings = (t)=>{
  const id = t.dataset.group;
  settingsUiState.groups[id] = !settingsUiState.groups[id];
  render();
};

function renderSettings(){
  const sinking = state.accounts.filter(a=>a.isSinking);
  const dataIssues = diagnoseLiabilityLinks();
  const transferCandidates = detectTransferCandidates();
  const body = `
    <div class="grid grid-2" style="align-items:start;">
      ${settingsSectionHtml('budget', 'Budget & currency', `
        <div class="field"><label>Monthly budget (MVR)</label>
          <input type="number" step="0.01" id="set-budget" value="${state.settings.monthlyBudget||''}" placeholder="0">
        </div>
        <div class="field"><label>1 USD = ? MVR</label>
          <input type="number" step="0.01" id="set-usd-rate" value="${state.settings.exchangeRates.USD}">
        </div>
        <div class="field"><label>1 EUR = ? MVR</label>
          <input type="text" value="not set up yet" disabled style="color:var(--text-faint);">
        </div>
        <div class="field"><label>Transaction codes counted as income</label>
          <input type="text" id="set-income-codes" value="${escapeHtml(state.settings.incomeCodes.join(', '))}">
          <div class="hint">Comma-separated, e.g. salary, bonus. You can still flag individual transactions on their statement row.</div>
        </div>
        <div class="field"><label>Financial month starts on day…</label>
          <input type="number" min="1" max="31" step="1" id="set-salary-cutoff" value="${state.settings.financialMonthStartDay||28}">
          <div class="hint">A transaction dated on/after this day — income or spending — counts toward next month. E.g. with 28, anything from Aug 28 onward is treated as September's.</div>
        </div>
        <button class="btn primary sm" id="save-settings-btn">Save</button>
      `)}

      ${settingsSectionHtml('accountTypes', 'Account types', `
        <div class="settings-list" id="acct-types-list">
          ${state.settings.accountTypes.map(t=>`
            <div class="settings-item">
              <span>${escapeHtml(t)}</span>
              <span class="x-close" data-action="deleteAccountType" data-type="${escapeHtml(t)}">✕</span>
            </div>`).join('')}
        </div>
        <div class="row" style="margin-top:10px;">
          <input type="text" id="new-type-input" placeholder="New type name">
          <button class="btn sm" data-action="addAccountType">Add</button>
        </div>
      `)}
    </div>

    ${settingsSectionHtml('tags', 'Tags', `
      ${state.tagGroups.map(tagSettingsBlockHtml).join('')}
      <div class="row" style="margin-top:6px;">
        <input type="text" id="new-tag-group-input" placeholder="New tag group, e.g. Groceries">
        <button class="btn sm" data-action="addTagGroupSettings">Add group</button>
      </div>
    `, `<span class="faint" style="font-size:11.5px;">${state.tagGroups.length} group${state.tagGroups.length!==1?'s':''}</span>`)}

    ${settingsSectionHtml('cloudSync', 'Cloud sync — private GitHub repo', githubSettingsBodyHtml(), githubStatusBadgeHtml())}
    ${settingsSectionHtml('dataCheck', 'Data check', dataCheckBodyHtml(dataIssues), dataIssues.length ? `<span class="badge amber">${dataIssues.length}</span>` : `<span class="badge green">✓</span>`)}
    ${settingsSectionHtml('transfers', 'Possible internal transfers', transferCandidatesBodyHtml(transferCandidates), transferCandidates.length ? `<span class="badge amber">${transferCandidates.length}</span>` : '')}

    ${settingsSectionHtml('sinking', 'Sinking funds', `
      ${sinking.length ? sinking.map(a=>`
        <div class="settings-item" style="margin-bottom:8px;">
          <div><div style="font-weight:600;">${escapeHtml(a.name)}</div><div class="faint" style="font-size:11.5px;">${a.currency} · ${fmtMoney(unassignedBalance(a))}</div></div>
          <button class="btn sm" data-action="openAccount" data-id="${a.id}">Open</button>
        </div>`).join('') : `<div class="faint" style="font-size:12.5px;">None yet — these are hidden from the main Accounts screen on purpose.</div>`}
    `, `<button class="btn ghost sm" data-action="newAccountSinking">+ New sinking fund</button>`)}

    ${settingsSectionHtml('yourData', 'Your data', `
      <div style="display:flex;gap:10px;flex-wrap:wrap;">
        <button class="btn sm" data-action="exportData">⇩ Export backup (.json)</button>
        <label class="btn sm" style="cursor:pointer;">⇧ Import backup<input type="file" id="import-data-file" accept="application/json" style="display:none;"></label>
        <button class="btn danger sm" data-action="resetAllConfirm">Reset all data</button>
      </div>
      <div class="hint" style="margin-top:10px;">Everything is saved automatically as you go. Export a backup occasionally for safekeeping.</div>
    `)}
  `;
  return renderPage('Settings','Account types, tags, exchange rates, and your data.', '', body);
}

function tagSettingsBlockHtml(g){
  const open = !!settingsUiState.groups[g.id];
  return `
    <div class="tag-group-block">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <span class="tag-tree-arrow" data-action="toggleTagGroupSettings" data-group="${g.id}" style="cursor:pointer;flex:none;">${open?'▾':'▸'}</span>
        <input type="text" class="tag-group-name" data-group="${g.id}" value="${escapeHtml(g.name)}" style="font-weight:700;width:auto;flex:1;min-width:120px;">
        <label class="checkline"><input type="checkbox" class="tag-group-savings" data-group="${g.id}" ${g.savings?'checked':''}> Savings category</label>
        <label class="checkline"><input type="checkbox" class="tag-group-exclude" data-group="${g.id}" ${g.excludeFromSpending?'checked':''}> Exclude from spending</label>
        <span class="faint" style="font-size:11px;">${(g.places||[]).length} place${(g.places||[]).length!==1?'s':''}</span>
        <span class="x-close" data-action="deleteTagGroup" data-group="${g.id}">✕ delete group</span>
      </div>
      ${open ? `
      <div class="tag-picker-cols" style="margin-top:10px;">
        <div class="tag-picker-col">
          <div class="tag-picker-label">Places <span class="faint">— where you go, however many</span></div>
          ${(g.places||[]).map(p=>`
            <div class="tag-entry-row">
              <input type="text" class="tag-place-name" data-group="${g.id}" data-place="${p.id}" value="${escapeHtml(p.name)}" style="width:130px;flex:none;">
              <input type="text" class="tag-place-matches" data-group="${g.id}" data-place="${p.id}" value="${escapeHtml((p.matches||[]).join(', '))}" placeholder="match keywords, comma-separated" style="flex:1;">
              ${(p.matches||[]).length ? `<button type="button" class="btn sm ghost" data-action="applyPlaceRetroactively" data-group="${g.id}" data-place="${p.id}" title="Tag any existing transactions that already match">Apply</button>` : ''}
              ${state.liabilities.length ? `<select class="tag-place-liability" data-group="${g.id}" data-place="${p.id}" style="width:130px;flex:none;" title="Tagging a transaction with this place also logs it as a payment against the liability picked here">
                <option value="">No liability link</option>
                ${state.liabilities.map(l=>`<option value="${l.id}" ${p.linkedLiabilityId===l.id?'selected':''}>${escapeHtml(l.name)}</option>`).join('')}
              </select>` : ''}
              <span class="x-close" data-action="deleteTagPlace" data-group="${g.id}" data-place="${p.id}">✕</span>
            </div>`).join('') || '<div class="faint" style="font-size:11.5px;margin-bottom:6px;">No places yet.</div>'}
          <div class="row" style="margin-top:6px;">
            <input type="text" class="new-tag-place-input" data-group="${g.id}" placeholder="+ add places, comma-separated: Nisal Mart, Keeza Zone, ...">
            <button class="btn sm" data-action="addTagPlace" data-group="${g.id}">Add</button>
          </div>
        </div>
        <div class="tag-picker-col">
          <div class="tag-picker-label">Purposes <span class="faint">— why, reused across any place</span></div>
          ${(g.purposes||[]).map(p=>`
            <div class="tag-entry-row">
              <input type="text" class="tag-purpose-name" data-group="${g.id}" data-purpose="${p.id}" value="${escapeHtml(p.name)}" style="flex:1;">
              <span class="x-close" data-action="deleteTagPurpose" data-group="${g.id}" data-purpose="${p.id}">✕</span>
            </div>`).join('') || '<div class="faint" style="font-size:11.5px;margin-bottom:6px;">No purposes yet.</div>'}
          <div class="row" style="margin-top:6px;">
            <input type="text" class="new-tag-purpose-input" data-group="${g.id}" placeholder="+ add purposes, comma-separated: Groceries, Electronics, ...">
            <button class="btn sm" data-action="addTagPurpose" data-group="${g.id}">Add</button>
          </div>
        </div>
      </div>
      ` : ''}
    </div>
  `;
}

function githubStatusBadgeHtml(){
  const cfg = loadGithubConfig() || {};
  if(githubLastSync) return githubLastSync.ok ? `<span class="badge green">synced</span>` : `<span class="badge red">sync failed</span>`;
  return cfg.token ? `<span class="badge amber">not synced yet</span>` : `<span class="faint" style="font-size:11px;">not connected</span>`;
}
function githubSettingsBodyHtml(){
  const cfg = loadGithubConfig() || {};
  let status;
  if(githubLastSync) status = githubLastSync.ok
    ? `Last synced ${new Date(githubLastSync.time).toLocaleString()}`
    : `Last attempt failed — ${escapeHtml(githubLastSync.message||'unknown error')}`;
  else status = cfg.token ? 'Saved, not yet synced this session' : 'Not connected';

  return `
      <div class="hint" style="margin-bottom:12px;line-height:1.5;">
        Optionally push your data to a private repo you own, so it isn't stuck on one device.
        The token below is saved only in <b>this browser's</b> local storage — it is never written into
        the files you publish to GitHub Pages. Use a <b>fine-grained</b> personal access token scoped to just
        this one repository, with "Contents: Read and write" permission, and an expiry date.
      </div>
      <div class="row">
        <div class="field"><label>GitHub username</label><input type="text" id="gh-owner" value="${escapeHtml(cfg.owner||'')}" placeholder="e.g. shaiman"></div>
        <div class="field"><label>Repository (private)</label><input type="text" id="gh-repo" value="${escapeHtml(cfg.repo||'')}" placeholder="e.g. orbita-data"></div>
      </div>
      <div class="row">
        <div class="field"><label>File path in repo</label><input type="text" id="gh-path" value="${escapeHtml(cfg.path||'orbita-data.json')}"></div>
        <div class="field"><label>Personal access token</label><input type="password" id="gh-token" value="${escapeHtml(cfg.token||'')}" placeholder="github_pat_…"></div>
      </div>
      <label class="checkline" style="margin-bottom:12px;"><input type="checkbox" id="gh-autosync" ${cfg.autoSync?'checked':''}> Sync automatically after every change</label>
      <div class="sync-status"><span class="sync-dot ${githubLastSync?(githubLastSync.ok?'on':'err'):''}"></span>${escapeHtml(status)}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">
        <button class="btn sm" data-action="ghSaveConfig">Save</button>
        <button class="btn sm" data-action="ghTest">Test connection</button>
        <button class="btn primary sm" data-action="ghSyncNow">Sync now</button>
        ${cfg.token?`<button class="btn danger sm" data-action="ghDisconnect">Disconnect</button>`:''}
      </div>
  `;
}

ACTIONS.ghSaveConfig = ()=>{
  const cfg = {
    owner: document.getElementById('gh-owner').value.trim(),
    repo: document.getElementById('gh-repo').value.trim(),
    path: document.getElementById('gh-path').value.trim() || 'orbita-data.json',
    token: document.getElementById('gh-token').value.trim(),
    autoSync: document.getElementById('gh-autosync').checked,
  };
  if(!cfg.owner || !cfg.repo || !cfg.token){ toast('Fill in username, repo, and token first','error'); return; }
  saveGithubConfig(cfg);
  toast('GitHub settings saved to this browser','success');
  render();
};
ACTIONS.ghTest = async ()=>{
  const cfg = loadGithubConfig();
  if(!cfg){ toast('Save your GitHub settings first','error'); return; }
  try{
    const r = await githubTestConnection(cfg);
    githubLastSync = { ok:true, time:new Date().toISOString() };
    toast(r.exists ? 'Connected — found an existing data file' : 'Connected — no data file yet, one will be created on first sync', 'success');
  }catch(e){
    githubLastSync = { ok:false, time:new Date().toISOString(), message:e.message };
    toast('Connection failed: '+e.message, 'error');
  }
  render();
};
ACTIONS.ghSyncNow = async ()=>{
  const cfg = loadGithubConfig();
  if(!cfg){ toast('Save your GitHub settings first','error'); return; }
  try{
    await githubSaveState(cfg);
    githubLastSync = { ok:true, time:new Date().toISOString() };
    toast('Synced to GitHub','success');
  }catch(e){
    githubLastSync = { ok:false, time:new Date().toISOString(), message:e.message };
    toast('Sync failed: '+e.message, 'error');
  }
  render();
};
ACTIONS.ghDisconnect = ()=>{
  confirmDialog('Disconnect GitHub sync?','Your data stays in this browser either way — this only removes the saved token.',()=>{
    clearGithubConfig(); githubLastSync=null; toast('Disconnected','success'); render();
  }, 'Disconnect', true);
};

/* ---------------- wiring ---------------- */
AFTER_RENDER_HOOKS.settings = function(){
  const btn = document.getElementById('save-settings-btn');
  if(btn) btn.onclick = ()=>{
    state.settings.monthlyBudget = parseAmount(document.getElementById('set-budget').value);
    state.settings.exchangeRates.USD = parseAmount(document.getElementById('set-usd-rate').value) || state.settings.exchangeRates.USD;
    state.settings.incomeCodes = document.getElementById('set-income-codes').value.split(',').map(s=>s.trim()).filter(Boolean);
    state.settings.financialMonthStartDay = Math.min(31, Math.max(1, Math.round(parseAmount(document.getElementById('set-salary-cutoff').value)) || 28));
    scheduleSave(); toast('Settings saved','success'); render();
  };
  document.querySelectorAll('.tag-group-name').forEach(inp=>inp.addEventListener('change',()=>{
    const g = state.tagGroups.find(x=>x.id===inp.dataset.group); g.name = inp.value.trim()||g.name; scheduleSave();
  }));
  document.querySelectorAll('.tag-group-savings').forEach(inp=>inp.addEventListener('change',()=>{
    const g = state.tagGroups.find(x=>x.id===inp.dataset.group); g.savings = inp.checked; scheduleSave();
  }));
  document.querySelectorAll('.tag-group-exclude').forEach(inp=>inp.addEventListener('change',()=>{
    const g = state.tagGroups.find(x=>x.id===inp.dataset.group); g.excludeFromSpending = inp.checked; scheduleSave();
  }));
  document.querySelectorAll('.tag-place-name').forEach(inp=>inp.addEventListener('change',()=>{
    const g = state.tagGroups.find(x=>x.id===inp.dataset.group); const p = g.places.find(x=>x.id===inp.dataset.place);
    p.name = inp.value.trim()||p.name; scheduleSave();
  }));
  document.querySelectorAll('.tag-place-matches').forEach(inp=>inp.addEventListener('change',()=>{
    const g = state.tagGroups.find(x=>x.id===inp.dataset.group); const p = g.places.find(x=>x.id===inp.dataset.place);
    p.matches = inp.value.split(',').map(s=>s.trim().toUpperCase()).filter(Boolean);
    // saving new match keywords sweeps and tags matching transactions right
    // away — no separate "Apply" click needed (that button still works too,
    // for re-running the sweep later without changing the keywords)
    const count = applyPlaceToMatchingTransactions(g.id, p.id, null);
    scheduleSave();
    if(count>0) toast(`Tagged ${count} matching transaction${count>1?'s':''} automatically`, 'success');
  }));
  document.querySelectorAll('.tag-place-liability').forEach(sel=>sel.addEventListener('change',()=>{
    const g = state.tagGroups.find(x=>x.id===sel.dataset.group); const p = g.places.find(x=>x.id===sel.dataset.place);
    p.linkedLiabilityId = sel.value || null;
    const linked = p.linkedLiabilityId ? linkExistingTaggedTxToLiability(g.id, p.id) : 0;
    scheduleSave();
    toast(p.linkedLiabilityId
      ? (linked>0 ? `Linked — logged ${linked} already-tagged transaction${linked>1?'s':''} as payments` : `"${p.name}" will log payments to this liability automatically from now on`)
      : 'Liability link removed', 'success');
  }));
  document.querySelectorAll('.tag-purpose-name').forEach(inp=>inp.addEventListener('change',()=>{
    const g = state.tagGroups.find(x=>x.id===inp.dataset.group); const p = g.purposes.find(x=>x.id===inp.dataset.purpose);
    p.name = inp.value.trim()||p.name; scheduleSave();
  }));
  const importFile = document.getElementById('import-data-file');
  if(importFile) importFile.addEventListener('change', handleImportBackup);
};

ACTIONS.addAccountType = ()=>{
  const inp = document.getElementById('new-type-input'); const v = inp.value.trim();
  if(!v || state.settings.accountTypes.includes(v)) return;
  state.settings.accountTypes.push(v); scheduleSave(); render();
};
ACTIONS.deleteAccountType = (t)=>{
  const type = t.dataset.type;
  if(state.accounts.some(a=>a.type===type)){ toast('Some accounts still use this type','error'); return; }
  state.settings.accountTypes = state.settings.accountTypes.filter(x=>x!==type); scheduleSave(); render();
};
ACTIONS.addTagGroupSettings = ()=>{
  const inp = document.getElementById('new-tag-group-input'); const v = inp.value.trim();
  if(!v) return;
  const g = { id: uid('tg'), name:v, savings:false, places:[], purposes:[] };
  state.tagGroups.push(g);
  settingsUiState.groups[g.id] = true; // open it right away — you're about to add places to it
  scheduleSave(); render();
};
ACTIONS.deleteTagGroup = (t)=>{
  const id = t.dataset.group;
  confirmDialog('Delete this tag group?','Its places and purposes go with it, and any tagged transactions will become untagged.',()=>{
    state.tagGroups = state.tagGroups.filter(g=>g.id!==id);
    state.accounts.forEach(a=>a.transactions.forEach(tx=>{ if(tx.tagGroupId===id){ tx.tagGroupId=null; tx.placeId=null; tx.purposeId=null; } }));
    scheduleSave(); render();
  }, 'Delete', true);
};
ACTIONS.addTagPlace = (t)=>{
  const wrap = t.closest('.tag-group-block');
  const inp = wrap.querySelector('.new-tag-place-input'); const raw = inp.value.trim();
  if(!raw) return;
  const g = state.tagGroups.find(x=>x.id===t.dataset.group);
  g.places = g.places || [];
  // supports comma-separated bulk add — paste "Nisal Mart, Keeza Zone, SMD Alihava Baazaar"
  // to add all of them at once; they all draw from the SAME shared list of purposes below
  const names = raw.split(',').map(s=>s.trim()).filter(Boolean);
  const existing = new Set(g.places.map(p=>p.name.toLowerCase()));
  let added = 0;
  for(const name of names){
    if(existing.has(name.toLowerCase())) continue;
    g.places.push({ id: uid('te'), name, matches:[] });
    existing.add(name.toLowerCase());
    added++;
  }
  scheduleSave(); render();
  if(names.length>1) toast(`Added ${added} place${added!==1?'s':''}${added<names.length?` (${names.length-added} already existed)`:''}`, 'success');
};
ACTIONS.deleteTagPlace = (t)=>{
  const g = state.tagGroups.find(x=>x.id===t.dataset.group);
  confirmDialog('Delete this place?','Any transactions tagged with it will lose that tag (their purpose, if set separately, stays).',()=>{
    g.places = g.places.filter(p=>p.id!==t.dataset.place);
    state.accounts.forEach(a=>a.transactions.forEach(tx=>{
      if(tx.placeId===t.dataset.place){ unlinkTxFromLiabilityIfPlaceTagged(tx); tx.placeId=null; }
    }));
    scheduleSave(); render();
  }, 'Delete', true);
};
ACTIONS.applyPlaceRetroactively = (t)=>{
  const count = applyPlaceToMatchingTransactions(t.dataset.group, t.dataset.place, null);
  scheduleSave(); render();
  toast(count>0 ? `Tagged ${count} matching transaction${count>1?'s':''}` : 'No untagged transactions matched', count>0?'success':'error');
};
ACTIONS.addTagPurpose = (t)=>{
  const wrap = t.closest('.tag-group-block');
  const inp = wrap.querySelector('.new-tag-purpose-input'); const raw = inp.value.trim();
  if(!raw) return;
  const g = state.tagGroups.find(x=>x.id===t.dataset.group);
  g.purposes = g.purposes || [];
  const names = raw.split(',').map(s=>s.trim()).filter(Boolean);
  const existing = new Set(g.purposes.map(p=>p.name.toLowerCase()));
  let added = 0;
  for(const name of names){
    if(existing.has(name.toLowerCase())) continue;
    g.purposes.push({ id: uid('purp'), name });
    existing.add(name.toLowerCase());
    added++;
  }
  scheduleSave(); render();
  if(names.length>1) toast(`Added ${added} purpose${added!==1?'s':''}${added<names.length?` (${names.length-added} already existed)`:''}`, 'success');
};
ACTIONS.deleteTagPurpose = (t)=>{
  const g = state.tagGroups.find(x=>x.id===t.dataset.group);
  confirmDialog('Delete this purpose?','Any transactions tagged with it will lose that tag (their place, if set separately, stays).',()=>{
    g.purposes = g.purposes.filter(p=>p.id!==t.dataset.purpose);
    state.accounts.forEach(a=>a.transactions.forEach(tx=>{ if(tx.purposeId===t.dataset.purpose) tx.purposeId=null; }));
    scheduleSave(); render();
  }, 'Delete', true);
};
ACTIONS.newAccountSinking = ()=>{
  openNewAccountModal();
  setTimeout(()=>{ const cb = document.querySelector('#new-acct-form [name=isSinking]'); if(cb) cb.checked = true; }, 10);
};

function exportData(){
  const blob = new Blob([JSON.stringify(state, null, 2)], { type:'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `orbita-backup-${todayIso()}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url), 2000);
  toast('Backup downloaded','success');
}
function handleImportBackup(e){
  const file = e.target.files[0]; if(!file) return;
  const reader = new FileReader();
  reader.onload = ()=>{
    try{
      const parsed = JSON.parse(reader.result);
      confirmDialog('Replace all data?','This will overwrite everything currently in Orbita with the contents of this backup file.',()=>{
        state = Object.assign(defaultState(), parsed);
        scheduleSave(); render(); toast('Backup restored','success');
      }, 'Restore backup', true);
    }catch(err){ toast('That file could not be read','error'); }
  };
  reader.readAsText(file);
}
ACTIONS.exportData = exportData;
ACTIONS.resetAllConfirm = ()=>{
  confirmDialog('Reset everything?','This deletes all accounts, transactions, liabilities and tags. This cannot be undone — export a backup first if you want one.',()=>{
    state = defaultState(); scheduleSave(); go('dashboard'); toast('Orbita has been reset','success');
  }, 'Reset everything', true);
};

function dataCheckBodyHtml(issues){
  if(!issues.length) return `<div class="hint" style="margin:0;">✓ Every logged liability payment correctly links to a real transaction. No repairs needed.</div>`;
  return `
      <div class="hint" style="margin-bottom:12px;">Found ${issues.length} liability payment${issues.length>1?'s':''} whose linked transaction doesn't actually exist in the account — which is exactly why a logged payment can show up on the liability page but never reduce the account balance. Fixing this creates the missing transaction now.</div>
      ${issues.map((iss,idx)=>`
        <div class="settings-item" style="margin-bottom:8px;">
          <div>
            <div style="font-size:13px;">${escapeHtml(iss.liabName)} — ${fmtMoney(iss.payment.amount)} on ${fmtDate(iss.payment.date)}</div>
            <div class="faint" style="font-size:11px;">${iss.type==='missing-account' ? 'linked account no longer exists' : 'missing from '+escapeHtml(iss.accName)}</div>
          </div>
          <button class="btn sm" data-action="repairLiabilityPayment" data-idx="${idx}">Fix now</button>
        </div>`).join('')}
  `;
}
ACTIONS.repairLiabilityPayment = (t)=>{
  const issues = diagnoseLiabilityLinks();
  const iss = issues[Number(t.dataset.idx)];
  if(!iss) return;
  const l = state.liabilities.find(x=>x.id===iss.liabId);
  const acc = getAccount(iss.payment.accountId);
  if(!acc){ toast('That account no longer exists — edit the liability to pick a different one first', 'error'); return; }
  const tx = {
    id: uid('tx'), date: iss.payment.date, code:'Loan Payment', uniqueId:null,
    description: `${l.name} repayment`, altDescription:'', descriptionOverride:null,
    debit: iss.payment.amount, credit:0, balance:null,
    tagGroupId:null, placeId:null, purposeId:null, envelopeId:null,
    source:'manual', matched:false, isIncome:false, _seq: Date.now(),
  };
  acc.transactions.push(tx);
  iss.payment.txId = tx.id;
  scheduleSave(); render();
  toast(`Fixed — ${fmtMoney(iss.payment.amount)} now debited from ${acc.name}`, 'success');
};

/* =========================================================
   Possible internal transfers — pairs across your own accounts
   that look like the same real-bank transfer (same amount, opposite
   direction, close dates), surfaced for you to confirm or dismiss.
   Never auto-applied.
   ========================================================= */
function transferCandidatesBodyHtml(candidates){
  if(!candidates.length) return `<div class="hint" style="margin:0;">No unreviewed matches right now. When you move money between your own accounts through your real bank, both sides usually import as ordinary-looking rows — matching pairs (same amount, opposite direction, close dates, different accounts) will show up here to confirm.</div>`;
  return `
      <div class="hint" style="margin-bottom:12px;">Found ${candidates.length} pair${candidates.length>1?'s':''} that look like transfers between your own accounts. Confirming tags both sides as an internal transfer — not spending, not income — the same as using "Transfer funds" directly.</div>
      ${candidates.map(c=>`
        <div class="settings-item" style="margin-bottom:8px;">
          <div>
            <div style="font-size:13px;">${fmtDate(c.txA.date)} — ${fmtMoney(c.amount)} MVR · ${escapeHtml(c.accA.name)} (${c.txA.debit>0?'−debit':'+credit'}) ↔ ${escapeHtml(c.accB.name)} (${c.txB.debit>0?'−debit':'+credit'})</div>
            <div class="faint" style="font-size:11px;">"${escapeHtml(txDisplayDescription(c.txA))}" / "${escapeHtml(txDisplayDescription(c.txB))}"</div>
          </div>
          <div style="display:flex;gap:6px;flex:none;">
            <button class="btn ghost sm" data-action="dismissTransferCandidate" data-acca="${c.accA.id}" data-txa="${c.txA.id}" data-accb="${c.accB.id}" data-txb="${c.txB.id}">Not a transfer</button>
            <button class="btn primary sm" data-action="confirmTransferCandidate" data-acca="${c.accA.id}" data-txa="${c.txA.id}" data-accb="${c.accB.id}" data-txb="${c.txB.id}">Confirm transfer</button>
          </div>
        </div>`).join('')}
  `;
}
ACTIONS.confirmTransferCandidate = (t)=>{
  const txA = findTxInAccount(t.dataset.acca, t.dataset.txa);
  const txB = findTxInAccount(t.dataset.accb, t.dataset.txb);
  if(!txA || !txB) return;
  const { group, place } = findOrCreateInternalTransferEntry('Account Transfer', []);
  const transferGroupId = uid('xfer');
  txA.tagGroupId = group.id; txA.placeId = place.id; txA.purposeId = null; txA.isIncome = false; txA.transferGroupId = transferGroupId;
  txB.tagGroupId = group.id; txB.placeId = place.id; txB.purposeId = null; txB.isIncome = false; txB.transferGroupId = transferGroupId;
  scheduleSave(); render();
  toast('Marked as an internal transfer on both sides', 'success');
};
ACTIONS.dismissTransferCandidate = (t)=>{
  const txA = findTxInAccount(t.dataset.acca, t.dataset.txa);
  const txB = findTxInAccount(t.dataset.accb, t.dataset.txb);
  if(txA) txA.transferDismissed = true;
  if(txB) txB.transferDismissed = true;
  scheduleSave(); render();
};
/* =========================================================
   Data page — "Places" broken down by month and by year, each
   collapsed until you open it, same as the Settings page.
   ========================================================= */
var dataPlacesMonth = currentMonthKey();
var dataPlacesYear = new Date().getFullYear();

function dataPlacesListHtml(places, emptyMsg){
  if(!places.length) return `<div class="faint" style="font-size:12.5px;">${emptyMsg}</div>`;
  // Plain two-column list — no bar graphic. inline-grid sizes each column to
  // its own content (like a table) instead of stretching the row edge to
  // edge, so the amount sits a short, consistent space after the name
  // rather than pinned way off at the far side of the window.
  return `
    <div class="data-places-list" style="display:inline-grid;grid-template-columns:auto auto;row-gap:8px;column-gap:28px;">
      ${places.map(([label,val])=>`
        <div class="data-place-name" style="font-size:12.5px;color:var(--text-dim);max-width:360px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(label)}">${escapeHtml(label)}</div>
        <div class="data-place-amt" style="font-family:var(--font-mono);font-size:12.5px;color:var(--text);text-align:right;">${fmtMoney(val)}</div>
      `).join('')}
    </div>
  `;
}

function dataPlacesMonthBodyHtml(){
  const mk = dataPlacesMonth;
  const places = computePlacesForMonth(mk);
  return `
    <div style="display:flex;justify-content:flex-end;margin-bottom:12px;">
      <button class="btn icon ghost" data-action="dataPlacesPrevMonth" title="Previous month">‹</button>
      <div class="badge grad" style="min-width:110px;justify-content:center;margin:0 6px;">${monthLabel(mk)}</div>
      <button class="btn icon ghost" data-action="dataPlacesNextMonth" title="Next month" ${mk>=maxDashboardMonth()?'disabled':''}>›</button>
    </div>
    ${dataPlacesListHtml(places, `No spending in ${monthLabel(mk)}.`)}
  `;
}
function dataPlacesYearBodyHtml(){
  const year = dataPlacesYear;
  const places = computePlacesForYear(year);
  const years = yearsWithData(); // sorted newest-first
  const idx = years.indexOf(year);
  const canGoOlder = idx === -1 || idx < years.length-1;
  const canGoNewer = idx > 0;
  return `
    <div style="display:flex;justify-content:flex-end;margin-bottom:12px;">
      <button class="btn icon ghost" data-action="dataPlacesPrevYear" title="Previous year" ${canGoOlder?'':'disabled'}>‹</button>
      <div class="badge grad" style="min-width:80px;justify-content:center;margin:0 6px;">${year}</div>
      <button class="btn icon ghost" data-action="dataPlacesNextYear" title="Next year" ${canGoNewer?'':'disabled'}>›</button>
    </div>
    ${dataPlacesListHtml(places, `No spending in ${year}.`)}
  `;
}

function renderDataPage(){
  const body = `
    ${settingsSectionHtml('dataPlacesMonth', 'Places — by month', dataPlacesMonthBodyHtml())}
    ${settingsSectionHtml('dataPlacesYear', 'Places — by year', dataPlacesYearBodyHtml())}
  `;
  return renderPage('Data', 'Dig into where your money actually went — nothing expanded until you open it.', '', body);
}

ACTIONS.dataPlacesPrevMonth = ()=>{ dataPlacesMonth = monthDelta(dataPlacesMonth,-1); render(); };
ACTIONS.dataPlacesNextMonth = ()=>{ if(dataPlacesMonth<maxDashboardMonth()){ dataPlacesMonth = monthDelta(dataPlacesMonth,1); render(); } };
ACTIONS.dataPlacesPrevYear = ()=>{
  const years = yearsWithData(); // sorted newest-first, so "previous" (older) moves to a later index
  const idx = years.indexOf(dataPlacesYear);
  if(idx === -1){ if(years.length) dataPlacesYear = years[0]; }
  else if(idx < years.length-1) dataPlacesYear = years[idx+1];
  render();
};
ACTIONS.dataPlacesNextYear = ()=>{
  const years = yearsWithData();
  const idx = years.indexOf(dataPlacesYear);
  if(idx > 0) dataPlacesYear = years[idx-1];
  render();
};

/* =========================================================
   Part 11: Win98 window chrome
   ========================================================= */
function startClock(){
  const el = document.getElementById('taskbar-clock');
  function tick(){
    const d = new Date();
    let h = d.getHours(); const ampm = h>=12?'PM':'AM'; h = h%12 || 12;
    el.textContent = `${h}:${String(d.getMinutes()).padStart(2,'0')} ${ampm}`;
  }
  tick();
  setInterval(tick, 15000);
}

function updateTaskbarLabel(){
  const label = document.getElementById('taskbar-view-label');
  if(!label) return;
  const nav = NAV_ITEMS.find(n => n.key === route.view);
  label.textContent = nav ? nav.label : 'Orbita';
}

function updateStatusBar(){
  const ctxEl = document.getElementById('sbContext');
  if(!ctxEl) return;
  const nav = NAV_ITEMS.find(n => n.key === route.view);
  ctxEl.textContent = 'Orbita — ' + (nav ? nav.label : '');

  const ledEl = document.getElementById('sbLed');
  const syncEl = document.getElementById('sbSyncText');
  const cfg = loadGithubConfig();
  if(githubSyncInFlight){
    ledEl.className = 'led load'; syncEl.textContent = 'Syncing…';
  } else if(!cfg || !cfg.token){
    ledEl.className = 'led'; syncEl.textContent = 'Local only';
  } else if(githubLastSync && githubLastSync.ok){
    ledEl.className = 'led ok'; syncEl.textContent = 'Synced ' + new Date(githubLastSync.time).toLocaleTimeString();
  } else if(githubLastSync && !githubLastSync.ok){
    ledEl.className = 'led err'; syncEl.textContent = 'Sync error';
  } else {
    ledEl.className = 'led stale'; syncEl.textContent = 'Not yet synced';
  }

  const balEl = document.getElementById('sbBalance');
  balEl.textContent = fmtMoney(netWorthMVR()) + ' MVR';
}

// wrap the existing render() so every navigation keeps the taskbar label + status bar in sync
var _baseRender = render;
render = function(){ _baseRender(); updateTaskbarLabel(); updateStatusBar(); };

ACTIONS.toggleStartMenu = ()=>{
  document.getElementById('start-menu').classList.toggle('hidden');
  document.getElementById('start-btn').classList.toggle('pressed');
};
ACTIONS.startNav = (t)=>{
  document.getElementById('start-menu').classList.add('hidden');
  document.getElementById('start-btn').classList.remove('pressed');
  go(t.dataset.view);
};
ACTIONS.menuNoop = ()=>{};
ACTIONS.menuHelp = ()=>{
  openModal(`
    <div class="modal-head"><div class="modal-title">About Orbita</div><span class="x-close" data-action="closeModal">✕</span></div>
    <div style="padding:14px 0 20px;font-size:12.5px;line-height:1.6;">
      Orbita — personal finance, 98-style.<br><br>
      Data saves to this browser automatically, and optionally to a private GitHub
      repository you connect from Settings.
    </div>
  `);
};

ACTIONS.winMinimize = ()=>{
  document.getElementById('win-window').classList.add('minimized');
  document.querySelector('.taskbar-task').classList.remove('active');
};
ACTIONS.restoreWindow = ()=>{
  document.getElementById('win-window').classList.remove('minimized');
  document.querySelector('.taskbar-task').classList.add('active');
  document.getElementById('start-menu').classList.add('hidden');
};
ACTIONS.winMaximize = ()=>{
  document.getElementById('win-window').classList.toggle('maximized');
};
ACTIONS.winClose = ()=>{
  confirmDialog('Log off Shaiman?', 'Orbita will close. Your data is already saved — you\u2019ll just need your password again next time.', logOff, 'Log Off');
};
ACTIONS.logOff = ()=>{
  document.getElementById('start-menu').classList.add('hidden');
  confirmDialog('Log off Shaiman?', 'You can log back in any time — nothing is lost.', logOff, 'Log Off');
};
function logOff(){
  clearAuthed(); // from auth.js
  location.href = 'index.html';
}
ACTIONS.shutDown = ()=>{
  document.getElementById('start-menu').classList.add('hidden');
  confirmDialog('Shut down Orbita?', 'This just closes the app view — your data stays saved on this device.', ()=>{
    document.getElementById('desktop').classList.add('hidden');
    document.getElementById('shutdown-screen').classList.remove('hidden');
  }, 'Shut Down');
};
ACTIONS.restartOrbita = ()=> location.reload();

ACTIONS.openRecycleBin = ()=>{
  document.getElementById('start-menu').classList.add('hidden');
  go('accounts');
  showClosedAccounts = true;
  render();
  toast('Showing closed accounts', 'success');
};

/* =========================================================
   Final boot trigger — runs after every module above has
   executed its top-level var/const initializers.
   ========================================================= */
boot();
