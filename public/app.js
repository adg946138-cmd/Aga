const $ = id => document.getElementById(id);
let socket;
function showMessage(text, bad=false){ $('message').textContent=text; $('message').style.color=bad?'#b91c1c':'#166534'; }
function money(v){ return new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(v); }
function renderTransactions(items){
  $('count').textContent=items.length;
  const root=$('transactions'); root.replaceChildren();
  if(!items.length){const p=document.createElement('p');p.className='muted';p.textContent='अभी कोई नया पेमेंट नहीं मिला।';root.append(p);return;}
  for(const tx of items){
    const card=document.createElement('article');card.className='tx';
    const top=document.createElement('div');top.className='txTop';
    const amount=document.createElement('strong');amount.className='amount';amount.textContent=money(tx.amount);
    const status=document.createElement('b');status.textContent=tx.status;status.style.color='#15803d';top.append(amount,status);
    const details=document.createElement('small');details.textContent=`UPI Ref: ${tx.utr} · Sender: ${tx.sender}`;
    const bank=document.createElement('small');bank.textContent=`Email From: ${tx.bankEmailFrom}`;
    const balance=document.createElement('small');balance.textContent=tx.balance===null?'Balance: उपलब्ध नहीं':`Available Balance: ${money(tx.balance)}`;
    const date=document.createElement('small');date.textContent=new Date(tx.receivedAt).toLocaleString('en-IN');
    card.append(top,details,bank,balance,date);root.append(card);
  }
}
function setStatus(s){
  const pill=$('connection');pill.textContent=s.connected?'Gmail Connected':s.connecting?'Connecting…':'Disconnected';pill.className='pill '+(s.connected?'on':'off');
  $('statusText').textContent=s.connected?'Connected':s.connecting?'Connecting…':'Disconnected';
  if(s.lastError) showMessage(s.lastError,true);
  renderTransactions(s.transactions||[]);
}
async function api(url, options={}){
  const res=await fetch(url,{...options,headers:{'Content-Type':'application/json',...(options.headers||{})}});
  const data=await res.json().catch(()=>({}));if(!res.ok)throw new Error(data.error||'Request failed');return data;
}
function openApp(){ $('loginCard').hidden=true;$('appPanel').hidden=false; }
$('loginForm').addEventListener('submit',async e=>{
  e.preventDefault();try{await api('/api/login',{method:'POST',body:JSON.stringify({password:$('dashboardPassword').value})});$('dashboardPassword').value='';openApp();await loadStatus();connectSocket();}catch(err){alert(err.message);}
});
$('connectForm').addEventListener('submit',async e=>{
  e.preventDefault();$('connectBtn').disabled=true;
  try{const result=await api('/api/connect',{method:'POST',body:JSON.stringify({email:$('gmail').value,appPassword:$('appPassword').value})});$('appPassword').value='';showMessage(result.message);await loadStatus();}
  catch(err){showMessage(err.message,true);}finally{$('connectBtn').disabled=false;}
});
$('logoutBtn').addEventListener('click',async()=>{try{if(socket)socket.disconnect();await api('/api/logout',{method:'POST'});}catch(_){}location.reload();});
async function loadStatus(){try{setStatus(await api('/api/status'));}catch(_){}}
function connectSocket(){if(socket)socket.disconnect();socket=io();socket.on('status',setStatus);socket.on('transaction',tx=>{showMessage(`नया CREDITED पेमेंट मिला: ${money(tx.amount)} · UTR ${tx.utr}`);loadStatus();});socket.on('connect_error',()=>showMessage('Live connection unavailable; Dashboard refresh करके देखें।',true));}
// On refresh, session may already be authenticated.
(async()=>{try{await api('/api/status');openApp();await loadStatus();connectSocket();}catch(_){}})();
