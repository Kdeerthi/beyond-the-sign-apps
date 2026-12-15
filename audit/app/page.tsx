'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Frame, SessionPicker, Status, api, sessionQuery, type Entry, type Me } from '@bts/shared/ui';
import { auditInput, collectionKey, conditions, liquids, phases, photoKey, photoTypes, weights, type Collection, type Session } from '@bts/shared/study';

type Shift={production:string;shift:string;time:string;names:string[];coverage:string};
const report=(e:unknown)=>(e as Error).message;
const field=(v:string|undefined)=>v?.trim()?Number(v):null;
export default function Page(){return <Frame title="Recycling Audit">{user=><Audit user={user}/>}</Frame>;}
function Audit({user}:{user:Me}){
  const [session,setSession]=useState<Session>(),[entries,setEntries]=useState<Entry[]>([]),[shifts,setShifts]=useState<Shift[]>([]);
  const [scheduleError,setScheduleError]=useState(''),[message,setMessage]=useState(''),[busy,setBusy]=useState(false);
  const [active,setActive]=useState(0);
  const read=async(s:Session)=>setEntries((await api<{records:Entry[]}>('session?'+sessionQuery(s))).records);
  async function open(s:Session){
    setBusy(true);setMessage('');setScheduleError('');setShifts([]);
    try{await read(s);setSession(s);setActive(0);
      await api<{shifts:Shift[]}>('schedule?'+sessionQuery(s)).then(r=>setShifts(r.shifts)).catch(e=>setScheduleError(report(e)));
    }catch(e){setMessage(report(e));}finally{setBusy(false);}
  }
  async function action(values:object){
    if(!session)return;
    setMessage('');setBusy(true);
    try{
      const r=await api<{synced?:boolean;reviewPublished?:boolean;reviewed?:number}>('session',{...session,...values});
      await read(session);
      setMessage([r.synced?'Saved and synced to the master sheet.':'Saved. Master sheet sync is pending.',
        r.reviewPublished===false?'Review publication is pending.':'',r.reviewed!==undefined?r.reviewed+' ratings imported.':''].filter(Boolean).join(' '));
    }catch(e){setMessage(report(e));}finally{setBusy(false);}
  }
  const plan=entries.find(r=>r.kind==='plan')?.payload.stations;
  const attendance=entries.find(r=>r.kind==='attendance')?.payload;
  const finished=entries.some(r=>r.kind==='final');
  const photoCount=entries.filter(r=>r.kind==='photo'&&r.payload.type!=='Unclear'&&r.payload.link).length;
  const outcomes=entries.filter(r=>r.kind==='audit'&&r.payload.audit.outcome==='measured').length;
  const assignment=entries.find(r=>r.kind==='assignment')?.payload;
  const names=[...new Set(shifts.flatMap(x=>x.names))];
  const steps=session&&plan?phases.flatMap(phase=>conditions.map(condition=>({...session,phase,condition,station:plan[condition]} as Collection))):[];
  return <><SessionPicker onSelect={open} busy={busy}/><Status message={message}/>
    {session&&<>
      <section className="panel" key={sessionQuery(session)}><h2>{session.site} · {session.date}</h2>
      <p>Collector {user.name}</p>
      <form onSubmit={e=>{e.preventDefault();void action({action:'plan',noSign:new FormData(e.currentTarget).get('noSign'),practice:new FormData(e.currentTarget).get('day')==='practice',day:Number(new FormData(e.currentTarget).get('day'))||undefined});}}>
        <label>No Sign station<select name="noSign" defaultValue={plan?.['No Sign']??'Station 1'} disabled={finished}><option>Station 1</option><option>Station 2</option></select></label>
        <label>Collection day<select name="day" defaultValue={plan?(entries.find(r=>r.kind==='plan')?.payload.day??'practice'):'practice'} disabled={finished}>
          <option value="practice">Practice audit</option>{Array.from({length:10},(_,i)=><option value={i+1} key={i}>{i+1}</option>)}</select></label>
        <button disabled={busy||finished}>Save station assignments</button>
      </form></section>
      <section className="panel" key={sessionQuery(session)+JSON.stringify(attendance?.actual??[])}><h2>Who is physically here today?</h2>
      <Status message={scheduleError||(!shifts.length?'No scheduled shifts found for this date and location.':'')}/>
      {shifts.map((s,i)=><p className="small" key={i}>{s.production} · {s.shift} · {s.time} · {s.coverage}</p>)}
      <form onSubmit={e=>{e.preventDefault();const data=new FormData(e.currentTarget);
        void action({action:'attendance',actual:[user.email,...data.getAll('present'),...String(data.get('substitute')).split(/[\n,]/).map(x=>x.trim()).filter(Boolean)],
          handlers:String(data.get('handlers')).split(/[\n,]/).map(x=>x.trim()).filter(Boolean)});}}>
        {names.map(name=><label className="check" key={name}><input type="checkbox" name="present" value={name} defaultChecked={attendance?.actual.includes(name)} disabled={finished}/>{name}</label>)}
        <label>Additional attendees or substitutions (emails separated by commas)<input name="substitute" disabled={finished}
          defaultValue={attendance?.actual.filter((n:string)=>!names.includes(n)&&n!==user.email).join(', ')}/></label>
        <label>Other data handlers (emails separated by commas)<input name="handlers" disabled={finished} defaultValue={attendance?.handlers.join(', ')}/></label>
        <button disabled={busy||finished||Boolean(scheduleError)}>Confirm actual attendance</button>
        {attendance&&<p>Confirmed · {attendance.actual.join(', ')}</p>}
      </form></section>
      {attendance&&steps.length>0&&<section className="panel"><h2>Collection steps</h2><div className="sectionTabs">
        {steps.map((c,i)=><button className={i===active?'':'secondary'} aria-pressed={i===active} key={collectionKey(c)} onClick={()=>setActive(i)}>{c.phase} · {c.condition}</button>)}</div>
        <CollectionForm key={collectionKey(steps[active])} collection={steps[active]} entries={entries}
          refresh={()=>read(session)} finished={finished} session={session}/>
      </section>}
      {attendance&&<section className="panel"><h2>Session review</h2><p>{photoCount}/8 photos · {outcomes}/4 measured collections</p>
        {steps.map(c=><details key={collectionKey(c)}><summary>{c.phase} · {c.condition} · {c.station}</summary>
          {photoTypes.map(t=>{const p=entries.find(r=>r.kind==='photo'&&r.record_key===photoKey(c,t))?.payload;
            return <p key={t}>{p?.link?<a href={p.galleryRow?'/api/picture?id='+p.photoId:p.link} target="_blank" rel="noreferrer">{t} photo</a>:t+' photo pending'}</p>;})}
          <pre>{JSON.stringify(entries.find(r=>r.kind==='audit'&&r.record_key===collectionKey(c))?.payload.audit??'Measurements pending',null,2)}</pre></details>)}
        {assignment&&<p>Review status · {assignment.status}{assignment.reviewer?' · '+assignment.reviewer:''}</p>}
        <div className="actions">{!finished&&<button disabled={busy||outcomes!==4||photoCount!==8} onClick={()=>action({action:'final'})}>{entries.find(r=>r.kind==='plan')?.payload.practice?'Finalize practice audit':'Finalize audit and assign review'}</button>}
          <button className="secondary" disabled={busy} onClick={()=>action({action:'sync'})}>Retry Google sync{user.role==='admin'?' / import ratings':''}</button>
          {finished&&user.role==='admin'&&!assignment?.reviewer&&!entries.find(r=>r.kind==='plan')?.payload.practice&&<button className="secondary" disabled={busy} onClick={()=>action({action:'review'})}>Retry reviewer assignment</button>}</div>
      </section>}
    </>}
  </>;
}
function CollectionForm({collection:c,entries,refresh,finished,session}:{collection:Collection;entries:Entry[];refresh:()=>Promise<void>;finished:boolean;session:Session}){
  const ck=collectionKey(c);
  const draft=entries.find(r=>r.kind==='draft'&&r.record_key===ck);
  const saved=entries.find(r=>r.kind==='audit'&&r.record_key===ck)?.payload.audit;
  const [values,setValues]=useState<Record<string,string>>(draft?.payload.draft??{});
  const latest=useRef(values),version=useRef(draft?.version??0),queue=useRef(Promise.resolve()),timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const [message,setMessage]=useState(''), [busy,setBusy]=useState(false),[pending,setPending]=useState<{data:FormData;type:string}>(),[privacy,setPrivacy]=useState(false),[spread,setSpread]=useState(false),[unsafe,setUnsafe]=useState(saved?.outcome==='unsafe'||draft?.payload.draft?.unsafe==='true');
  const write=()=>{
    queue.current=queue.current.then(async()=>{
      const r=await api<{record:Entry}>('session',{...session,action:'draft',collection:c,draft:latest.current,version:version.current});
      version.current=r.record.version;setMessage('Draft autosaved.');
    }).catch(e=>setMessage(report(e)));
    return queue.current;
  };
  useEffect(()=>()=>{if(timer.current){clearTimeout(timer.current);void write();}},[]); // Flush pending edits when switching collections.
  function change(name:string,value:string){
    latest.current={...latest.current,[name]:value};setValues(latest.current);
    clearTimeout(timer.current);timer.current=setTimeout(()=>{timer.current=undefined;void write();},600);
  }
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();setBusy(true);clearTimeout(timer.current);timer.current=undefined;
    try{
      const all=latest.current;
      const data=unsafe?{outcome:'unsafe',incident:all.incident}:{
        outcome:'measured',measurements:{...Object.fromEntries([...weights.map(w=>w[0]),'petCount','alCount','sortMinutes'].map(k=>[k,field(all[k])])),
          ...Object.fromEntries(liquids.map(([id])=>[id,{tare:field(all[id+'Tare']),gross:field(all[id+'Gross']),brix:field(all[id+'Brix'])}])),
          adultSupervisor:all.adultSupervisor,sorters:all.sorters,paperRecord:all.paperRecord,notes:all.notes??'',likelyCause:all.likelyCause,mainType:all.mainType,collectorSeverity:all.collectorSeverity,unclear:all.unclear??''},
      };
      const validated=auditInput.safeParse(data);
      if(!validated.success){setMessage(validated.error.issues[0].path.join(' · ')+' · '+validated.error.issues[0].message);return;}
      await write();
      const r=await api<{synced:boolean}>('session',{...session,action:'audit',collection:c,audit:validated.data});
      await refresh();setMessage(r.synced?'Audit saved and synced.':'Audit saved. Master sheet sync pending.');
    }catch(e){setMessage(report(e));}finally{setBusy(false);}
  }
  const photo=(type:string)=>entries.find(r=>r.kind==='photo'&&r.record_key===photoKey(c,type))?.payload;
  const bin=photo('Bin'), tarp=photo('Tarp');
  const number=(id:string,label:string,integer=false)=><label key={id}>{label}<input inputMode={integer?'numeric':'decimal'} type="number" min="0" step={integer?'1':'any'}
    value={values[id]??''} onChange={e=>change(id,e.target.value)}/></label>;
  const select=(id:string,label:string,options:string[])=><label>{label}<select value={values[id]??''} onChange={e=>change(id,e.target.value)}><option value="">Select</option>{options.map(o=><option key={o}>{o}</option>)}</select></label>;
  async function upload(type:string,file:File){
    setMessage('Uploading photo…');setBusy(true);
    try{
      const bitmap=await createImageBitmap(file);
      const scale=Math.min(1,1800/Math.max(bitmap.width,bitmap.height));
      const canvas=document.createElement('canvas');canvas.width=Math.round(bitmap.width*scale);canvas.height=Math.round(bitmap.height*scale);
      canvas.getContext('2d')!.drawImage(bitmap,0,0,canvas.width,canvas.height);bitmap.close();
      const compressed=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('Image conversion failed.')),'image/jpeg',.86));
      const d=new FormData();d.set('collection',JSON.stringify(c));d.set('type',type);d.set('uploadId',crypto.randomUUID());
      d.set('privacy',privacy?'confirmed':'');d.set('materialOnTarp',spread?'confirmed':'');d.set('photo',compressed,'photo.jpg');
      setPending({data:d,type});
      await sendPhoto(d);
    }catch(e){setMessage(report(e));}finally{setBusy(false);}
  }
  async function sendPhoto(data:FormData){
    const r=await api<{synced:boolean}>('photo',data);setPending(undefined);await refresh();
    setMessage(r.synced?'Photo saved and synced to the master sheet.':'Photo saved. Master record sync pending.');
  }
  const capture=(type:string,enabled:boolean,existing?:{link?:string;galleryRow?:number;photoId?:string})=>existing?.link?
    <a href={existing.galleryRow?'/api/picture?id='+existing.photoId:existing.link} target="_blank" rel="noreferrer">Open {type.toLowerCase()} photo</a>:
    <label>Capture {type.toLowerCase()} photo<input type="file" accept="image/*" capture="environment" disabled={!enabled||!privacy||busy||finished||pending?.type===type}
      onChange={e=>{const f=e.target.files?.[0];e.target.value='';if(f)void upload(type,f);}}/></label>;
  return <><h3>{c.station} · {c.phase} · {c.condition}</h3><Status message={message}/>
    {pending&&<button className="secondary" disabled={busy||finished} onClick={async()=>{setBusy(true);try{await sendPhoto(pending.data);}catch(e){setMessage(report(e));}finally{setBusy(false);}}}>Retry {pending.type.toLowerCase()} photo upload</button>}
    <p className="warn">An adult supervises. Wear puncture-resistant gloves, safety glasses and closed-toe shoes. Use tongs. Keep the trash bag closed.</p>
    <fieldset disabled={busy||finished} style={{border:0,padding:0,margin:0}}>
      <label className="check"><input type="checkbox" checked={unsafe} onChange={e=>{setUnsafe(e.target.checked);change('unsafe',String(e.target.checked));}}/>Unsafe bag or item found</label>
      {!unsafe&&<>
        <label className="check"><input type="checkbox" checked={privacy} onChange={e=>setPrivacy(e.target.checked)}/>Only contents are visible. People, signage and identifying information are out of frame.</label>
        <p>Open the recycling bin and photograph it from above before removing anything.</p>{capture('Bin',true,bin)}
        {bin?.link&&<>{number('W','Weigh recycling bag as found (g)')}
          <label className="check"><input type="checkbox" checked={spread} onChange={e=>setSpread(e.target.checked)}/>As-found bag weight recorded and material spread on the tarp.</label>
          {capture('Tarp',spread&&Boolean(values.W?.trim()),tarp)}
        </>}
      </>}
    </fieldset>
    <form onSubmit={submit}>
      <fieldset disabled={busy||finished} style={{border:0,padding:0,margin:0}}>
      {unsafe?<><p className="warn">Stop sorting. Close the bag, give it to site staff, and log what happened.</p>
        <label>Incident<textarea value={values.incident??''} onChange={e=>change('incident',e.target.value)} required/></label></>:
        tarp?.link&&<>
          <h3>Count and drain</h3><p>Sort only #1 PET bottles and aluminum cans into target groups. Use tongs for sorting. Record the drained material weights.</p>
          <div className="fields">{number('petCount','PET bottles (count)',true)}{number('alCount','Aluminum cans (count)',true)}{weights.slice(1,3).map(([id,label])=>number(id,label+' (g)'))}</div>
          <p>Weigh each empty lidded bucket to record its tare. Drain into the matching bucket, weigh the bucket and liquid together, then measure a few drops using the Brix refractometer. Leave Brix blank only when the bucket contains no liquid. The app subtracts the tare.</p>
          <p>Attribute bag liquid to PET or aluminum unless it clearly came from another container. Document uncertain attribution in the notes.</p>
          <div className="tiles">{liquids.map(([id,label])=><article key={id}><h3>{label}</h3>{number(id+'Tare','Empty bucket (g)')}{number(id+'Gross','Bucket plus liquid (g)')}{number(id+'Brix','Liquid reading (°Brix)')}
          <p>Net liquid · {field(values[id+'Tare'])!==null&&field(values[id+'Gross'])!==null?(Number(values[id+'Gross'])-Number(values[id+'Tare']))+' g':'—'}</p></article>)}</div>
          <h3>Weigh the remaining material</h3><div className="fields">{weights.slice(3).map(([id,label])=>number(id,label+' (g)'))}</div>
          <label>Unclear items, notes, and second classification decision<textarea value={values.unclear??''} onChange={e=>change('unclear',e.target.value)}/></label>
          <p>Set unclear items aside for independent classification using Appendix C3. Record disagreements as unsure.</p>{capture('Unclear',true)}
          <div className="fields">{select('likelyCause','Likely cause from bin photo',['Spilled drink','Food or food container','Recycling and trash bagged together','Wrong item placed in recycling','Unclear'])}
          {select('mainType','Main contamination type',['Liquid and food','Plastic bags and wrap','Other recyclables','Other trash','None','Unclear'])}
          {select('collectorSeverity','Collector visual severity',['none','a little','some','a lot','unclear'])}</div>
          <div className="fields">{(['adultSupervisor','sorters','paperRecord'] as const).map((id,i)=><label key={id}>{['Adult supervisor','Sorted by','Original paper C4 record reference'][i]}<input value={values[id]??''} onChange={e=>change(id,e.target.value)}/></label>)}{number('sortMinutes','Sorting time (minutes)')}</div>
          <label>Collection notes<textarea value={values.notes??''} onChange={e=>change('notes',e.target.value)}/></label>
          <p>Keep the paper C4 sheet as the original record. A second team member checks the entered measurements against it.</p>
          <p className="small">A little · under about ¼. Some · about ¼ to ½. A lot · over ½. Re-bag the recycling and return materials through the venue’s normal streams.</p>
        </>}
      {(unsafe||tarp?.link)&&<button>{unsafe?'Log unsafe collection':'Save measurements'}</button>}
      </fieldset>
    </form>
    {saved&&<p>Saved as {saved.outcome}.</p>}
  </>;
}
