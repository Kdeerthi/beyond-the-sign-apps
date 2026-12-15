'use client';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { sites, type Session } from './study';

export type Me={name:string;email:string;role:'admin'|'collector';mode:string;countingAllowed:boolean;videoAllowed:boolean};
export type Entry={kind:string;record_key:string;session_key:string;payload:Record<string,any>;version:number;synced_version:number};
export async function api<T>(path:string,payload?:unknown):Promise<T>{
  const response=await fetch('/api/'+path,payload===undefined?undefined:payload instanceof FormData?{method:'POST',body:payload}:
    {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  if(!response.ok)throw new Error((await response.json().catch(()=>({}))).error??'Request failed.');
  return response.status===204?undefined as T:await response.json() as T;
}
export const sessionQuery = (s:Session) => new URLSearchParams({date:s.date,site:s.site}).toString();
export function Frame({title,children}:{title:string;children:(user:Me)=>ReactNode}) {
  const [user,setUser]=useState<Me|null>(null), [ready,setReady]=useState(false), [error,setError]=useState(''), [dash,setDash]=useState(false);
  useEffect(()=>{api<Me>('me').then(setUser).catch(()=>{}).finally(()=>setReady(true));},[]);
  async function signIn(e:FormEvent<HTMLFormElement>){
    e.preventDefault();setError('');
    const data=new FormData(e.currentTarget);
    try{await api('login',{email:data.get('email'),key:data.get('key')});setUser(await api('me'));}
    catch(e){setError(String((e as Error).message));}
  }
  return <><header><div className="brand"><span aria-hidden="true">◒</span> Beyond the Sign</div><div className="headerActions">
    {user?.mode==='test'&&<strong className="tag">Test records only</strong>}
    {user?.role==='admin'&&<button className="secondary" onClick={()=>setDash(!dash)}>{dash?title:'Research dashboard'}</button>}
    {user&&<button className="secondary" onClick={async()=>{try{await api('logout',{});setUser(null);setDash(false);}catch(e){setError((e as Error).message);}}}>Sign out</button>}
  </div></header><main><h1>{dash?'Research dashboard':title}</h1>
  {error&&<p role="alert">{error}</p>}{!ready?<p>Loading…</p>:user?(dash?<Dashboard/>:children(user)):
    <form className="panel narrow" onSubmit={signIn}><h2>Researcher sign-in</h2>
     <label>Email<input type="email" name="email" autoComplete="username" required/></label>
     <label>Access key<input type="password" name="key" autoComplete="current-password" minLength={25} required/></label>
     <button>Sign in</button></form>}
  </main></>;
}
export function SessionPicker({onSelect,busy}:{onSelect:(session:Session)=>void;busy?:boolean}){
  return <form className="panel" onSubmit={e=>{e.preventDefault();const data=new FormData(e.currentTarget);
    onSelect({date:String(data.get('date')),site:String(data.get('site')) as Session['site']});}}>
    <h2>Study session</h2><div className="fields"><label>Date<input type="date" name="date" required/></label>
      <label>Location<select name="site" defaultValue={sites[0]}>{sites.map(s=><option key={s}>{s}</option>)}</select></label></div>
    <button disabled={busy}>Open session</button>
  </form>;
}
export function Status({message}:{message:string}) { return message?<p className="status" role="status">{message}</p>:null; }
function Dashboard(){
  const [rows,setRows]=useState<Entry[]>([]),[message,setMessage]=useState('Loading…');
  useEffect(()=>{api<{records:Entry[]}>('dashboard').then(r=>{setRows(r.records);setMessage(r.records.length?'':'No study records yet.');}).catch(e=>setMessage(e.message));},[]);
  const groups=new Map<string,Entry[]>();
  for(const row of rows){
    const group=groups.get(row.session_key)??[];
    group.push(row);
    groups.set(row.session_key,group);
  }
  const percent=(n:number|null|undefined)=>n==null?'—':(n*100).toFixed(1)+'%';
  return <><Status message={message}/>{[...groups].map(([key,entries])=>{
    const [date,site]=JSON.parse(key) as [string,string];
    const type=(name:string)=>entries.filter(e=>e.kind===name);
    const photoCount=type('photo').filter(e=>e.payload.link&&e.payload.type!=='Unclear').length;
    const ratings=type('rating').filter(e=>e.payload.rating).length;
    const assignment=type('assignment')[0]?.payload;
    return <section className="panel" key={key}><h2>{site} · {date}{type('plan')[0]?.payload.practice?' · Practice':''}</h2>
      <p>{photoCount}/8 photos · {ratings}/8 ratings · {assignment?.reviewer??assignment?.status??'Review unassigned'} · {entries.every(r=>r.synced_version>=r.version)?'Google Sheets synced':'Google Sheets pending'}</p>
      <div className="tableWrap"><table><thead><tr><th>Station</th><th>Condition</th><th>Phase</th><th>AI PET / AL</th><th>Verified PET / AL</th><th>Recycling PET / AL</th><th>Capture all</th><th>PET</th><th>AL</th></tr></thead>
      <tbody>{type('metrics').map(r=>{
        const a=type('audit').find(x=>x.record_key===r.record_key)?.payload.audit;
        const t=type('trash').find(x=>x.record_key===r.record_key)?.payload;
        const m=r.payload.metrics,c=r.payload.collection;
        return <tr key={r.record_key}><td>{c.station}</td><td>{c.condition}</td><td>{c.phase}</td>
        <td>{t?t.corrections.aiPet+' / '+t.corrections.aiAl:'—'}</td><td>{t?t.verified.pet+' / '+t.verified.al:'—'}</td>
        <td>{a?.measurements?a.measurements.petCount+' / '+a.measurements.alCount:a?.outcome??'—'}</td>
        <td>{percent(m?.captureCombined)}</td><td>{percent(m?.capturePet)}</td><td>{percent(m?.captureAl)}</td></tr>;
      })}</tbody></table></div>
      {type('audit').length>0&&<details><summary>Audit measurements</summary>{type('audit').map(r=><pre key={r.record_key}>{JSON.stringify(r.payload,null,2)}</pre>)}</details>}
    </section>;
  })}</>;
}
