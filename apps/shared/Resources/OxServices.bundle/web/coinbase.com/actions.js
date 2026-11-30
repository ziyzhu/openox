window.ox.install(({action})=>{
 const usable=e=>{if(!e||e.disabled||e.readOnly||e.type==='hidden'||e.closest('[hidden],[aria-hidden="true"],[inert]'))return false;const s=getComputedStyle(e);return s.display!=='none'&&s.visibility!=='hidden';};
 const chooser=()=>location.hostname==='login.coinbase.com'&&[...document.querySelectorAll('button')].some(b=>usable(b)&&b.textContent.includes('Sign in to another account'));
 const signInReady=()=>location.hostname==='login.coinbase.com'&&(chooser()||[...document.querySelectorAll('input[type="email"],input[type="password"],input[autocomplete="one-time-code"]')].some(usable));
 action('listSessions',{async invoke(){
 if(signInReady())return [];
 if(location.hostname!=='www.coinbase.com')throw Error('Coinbase authentication is not yet verified on the selected document');
 const r=await fetch('https://www.coinbase.com/api/v2/user',{credentials:'include'});
 if(r.status===401)return [];
 if(!r.ok)throw new Error('Coinbase account discovery HTTP '+r.status);
 const j=await r.json();const u=j.data;
 if(!u||typeof u.id!=='string'||!u.id||typeof u.email!=='string'||!u.email)throw new Error('Coinbase account identity response is unrecognized');
 return [{id:u.id,label:u.email,url:'https://www.coinbase.com/'}];
 }});
 action('login',{async invoke(input,context){
 const end=Date.now()+20000;
 while(Date.now()<end){
 if(chooser()&&input?.account?.serviceID==='web:coinbase.com'){const account=await context.secret(input.account);const username=String(account.username||'').trim().toLowerCase();if(!username)throw Error('Saved Coinbase account has no username');const matches=[...document.querySelectorAll('button')].filter(b=>usable(b)&&b.innerText.split(/\s+/).some(part=>part.toLowerCase()===username));if(matches.length!==1)throw Error('Selected saved Coinbase account is not uniquely present in the chooser; no account was selected');matches[0].click();return null;}
 if(signInReady())return null;
 await new Promise(r=>setTimeout(r,200));
 }
 throw new Error('Coinbase sign-in controls did not become usable');
 }});
 action('getProfile',{async invoke(){const r=await fetch('https://www.coinbase.com/api/v2/user',{credentials:'include'});if(!r.ok)throw new Error('Coinbase profile HTTP '+r.status);const {data:u}=await r.json();if(!u?.id||typeof u.email!=='string')throw new Error('Unrecognized Coinbase profile');return {id:u.id,name:u.name||'',email:u.email,timeZone:u.time_zone||'',nativeCurrency:u.native_currency||''};}});
 action('listAccounts',{async invoke(args){const q=new URLSearchParams({limit:String(args.limit??25)});if(args.cursor)q.set('starting_after',args.cursor);const r=await fetch('https://www.coinbase.com/api/v2/accounts?'+q,{credentials:'include'});if(!r.ok)throw new Error('Coinbase asset accounts HTTP '+r.status);const j=await r.json();if(!Array.isArray(j.data)||!j.pagination)throw new Error('Unrecognized Coinbase asset accounts response');const items=j.data.map(a=>{if(typeof a.id!=='string'||typeof a.balance?.amount!=='string'||typeof a.currency?.code!=='string')throw new Error('Unrecognized Coinbase asset balance');return {id:a.id,name:a.name||'',type:a.type||'',currency:a.currency.code,currencyName:a.currency.name||'',balance:a.balance.amount,primary:!!a.primary};});let nextCursor=null;if(j.pagination.next_uri){const u=new URL(j.pagination.next_uri,'https://www.coinbase.com');nextCursor=u.searchParams.get('starting_after');if(!nextCursor)throw new Error('Unrecognized Coinbase pagination');}return {items,nextCursor};}});

});