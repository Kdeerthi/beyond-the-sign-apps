'use client';
import { useEffect, useRef, useState } from 'react';
import fixWebmDuration from 'fix-webm-duration';
import { Frame, SessionPicker, Status, api, sessionQuery, type Entry, type Me } from '@bts/shared/ui';
import { collectionKey, conditions, correctionSchema, phases, type Collection, type Corrections, type Session, verified } from '@bts/shared/study';
import { loadModel } from '@bts/shared/model';
import { DisposalTracker, type Detection, type Event } from '@bts/shared/tracker';
import { recordings, removeRecording, storeRecording, type SavedRecording } from '@bts/shared/recordings';

type DetectionFrame={time:number;boxes:Detection[]};
type Outcome={collection:Collection;camera:string;events:Event[];modelHash:string;duration:number;usable:boolean;frames?:DetectionFrame[];corrections?:Corrections};
type Capture='clip'|'live';
const correctionFields=[
  ['missedPet','Missed PET'],['missedAl','Missed aluminum'],['falsePet','False positive PET'],['falseAl','False positive aluminum'],
  ['petToAl','PET label → aluminum'],['alToPet','Aluminum label → PET'],
] as const;
const empty={missedPet:0,missedAl:0,falsePet:0,falseAl:0,petToAl:0,alToPet:0};
export default function Page(){return <Frame title="Trash Capture">{user=><Trash user={user}/>}</Frame>;}
function Trash({user}:{user:Me}){
  const [session,setSession]=useState<Session>(),[records,setRecords]=useState<Entry[]>([]);
  const [condition,setCondition]=useState<Collection['condition']>('No Sign'),[phase,setPhase]=useState<Collection['phase']>('Before');
  const [devices,setDevices]=useState<MediaDeviceInfo[]>([]),[camera,setCamera]=useState(''),[cameraReady,setCameraReady]=useState(false);
  const [fieldReady,setFieldReady]=useState(false),[inputLabels,setInputLabels]=useState(''),[inputSize,setInputSize]=useState(640),[score,setScore]=useState(.35);
  const [line,setLine]=useState(.55),[direction,setDirection]=useState<'up'|'down'>('down');
  const [modelFile,setModelFile]=useState<File>(),[modelHash,setModelHash]=useState(''),[running,setRunning]=useState(false),[busy,setBusy]=useState(false);
  const [items,setItems]=useState<Event[]>([]),[message,setMessage]=useState(''),[recent,setRecent]=useState<Array<SavedRecording<Outcome>>>([]);
  const [openClip,setOpenClip]=useState<SavedRecording<Outcome>>(),[clipUrl,setClipUrl]=useState(''),[overlay,setOverlay]=useState(true),[edits,setEdits]=useState<Record<string,number>>(empty);
  // Bench clips are stored on this laptop for replay. A live count keeps only its event list in memory and never creates a recorder.
  const [capture,setCapture]=useState<Capture>(user.videoAllowed&&user.mode==='test'?'clip':'live');
  const [liveCount,setLiveCount]=useState<Outcome>(),[liveSaved,setLiveSaved]=useState(false),[rate,setRate]=useState(0);
  const preview=useRef<HTMLVideoElement>(null),canvas=useRef<HTMLCanvasElement>(null),playback=useRef<HTMLVideoElement>(null),playbackCanvas=useRef<HTMLCanvasElement>(null);
  const stream=useRef<MediaStream|null>(null),model=useRef<Awaited<ReturnType<typeof loadModel>>|null>(null), recorder=useRef<MediaRecorder|null>(null);
  const stopped=useRef(true), timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined), mounted=useRef(true), endLive=useRef<(()=>void)|null>(null);
  const config=records.find(r=>r.kind==='plan')?.payload.stations;
  const selectedStation=config?.[condition];
  const collection=session&&selectedStation?{...session,condition,phase,station:selectedStation} as Collection:null;
  const syncRecord=collection&&records.find(r=>r.kind==='trash'&&r.record_key===collectionKey(collection));
  const showError=(e:unknown)=>setMessage((e as Error).message);
  const reloadClips=()=>recordings<Outcome>(user.email).then(setRecent).catch(showError);
  useEffect(()=>{mounted.current=true;void reloadClips();return()=>{
    mounted.current=false;stopped.current=true;clearTimeout(timer.current);endLive.current=null;
    if(recorder.current?.state==='recording')recorder.current.stop();
    stream.current?.getTracks().forEach(t=>t.stop());
  };},[user.email]);
  useEffect(()=>{
    if(!openClip){setClipUrl('');return;}
    const url=URL.createObjectURL(openClip.blob);setClipUrl(url);
    return()=>URL.revokeObjectURL(url);
  },[openClip]);
  const unsavedLive=!!liveCount&&!liveSaved;
  useEffect(()=>{
    if(!running&&!unsavedLive)return;
    const warn=(e:BeforeUnloadEvent)=>e.preventDefault();
    window.addEventListener('beforeunload',warn);return()=>window.removeEventListener('beforeunload',warn);
  },[running,unsavedLive]);
  async function selectSession(s:Session){
    setBusy(true);
    try{const r=await api<{records:Entry[]}>('session?'+sessionQuery(s));setSession(s);setRecords(r.records);
      setMessage(r.records.some(e=>e.kind==='plan')?'':'Assign this date’s stations in Recycling Audit before recording.');
    }catch(e){showError(e);}finally{setBusy(false);}
  }
  async function connect(deviceId?:string) {
    setBusy(true);setFieldReady(false);setCameraReady(false);
    stream.current?.getTracks().forEach(t=>t.stop());stream.current=null;
    try{
      const selected=await navigator.mediaDevices.getUserMedia({audio:false,video:{deviceId:deviceId?{exact:deviceId}:undefined,width:{ideal:1280},height:{ideal:720}}});
      stream.current=selected;
      const actual=selected.getVideoTracks()[0].getSettings().deviceId;
      setDevices((await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='videoinput'));
      setCamera(actual??deviceId??'');preview.current!.srcObject=selected;
      await preview.current!.play();setCameraReady(true);setMessage('');
    }catch(e){stream.current?.getTracks().forEach(t=>t.stop());showError(e);}finally{setBusy(false);}
  }
  async function prepare(){
    if(!modelFile)return;
    setBusy(true);setModelHash('');setMessage('Loading and probing the model…');
    try{
      await model.current?.release();model.current=null;
      const labels=inputLabels.toUpperCase().split(',').map(s=>s.trim()).map(s=>s==='PET'||s==='AL'?s:'Other');
      model.current=await loadModel(modelFile,labels,inputSize,score);
      setModelHash(model.current.hash);setMessage('The ONNX file ran successfully. Verify detections with known test items.');
    }catch(e){showError(e);}finally{setBusy(false);}
  }
  function draw(board:HTMLCanvasElement|null,video:HTMLVideoElement|null,boxes:Detection[],countingLine?:number){
    if(!board||!video?.videoWidth)return;
    if(board.width!==video.videoWidth)board.width=video.videoWidth;
    if(board.height!==video.videoHeight)board.height=video.videoHeight;
    const ctx=board.getContext('2d');if(!ctx)return;
    ctx.clearRect(0,0,board.width,board.height);
    if(countingLine!==undefined){
      ctx.strokeStyle='#f5de6a';ctx.lineWidth=3;ctx.beginPath();ctx.moveTo(0,countingLine*board.height);ctx.lineTo(board.width,countingLine*board.height);ctx.stroke();
    }
    ctx.font='bold 17px sans-serif';
    for(const b of boxes){
      ctx.strokeStyle=b.label==='PET'?'#75e7a1':b.label==='AL'?'#8fddff':'#f5de6a';ctx.fillStyle=ctx.strokeStyle;
      ctx.strokeRect(b.x*board.width,b.y*board.height,b.width*board.width,b.height*board.height);
      ctx.fillText(b.label,b.x*board.width,Math.max(18,b.y*board.height-5));
    }
  }
  function drawPlayback(){
    const video=playback.current, frames=openClip?.details.frames;
    if(!video||!overlay||!frames?.length){draw(playbackCanvas.current,video,[]);return;}
    let low=0, high=frames.length;
    while(low<high){const mid=Math.floor((low+high)/2);if(frames[mid].time<=video.currentTime)low=mid+1;else high=mid;}
    const frame=frames[low-1];
    draw(playbackCanvas.current,video,frame&&video.currentTime-frame.time<.5?frame.boxes:[]);
  }
  useEffect(()=>{if(!running)draw(canvas.current,preview.current,[],line);},[running,line,cameraReady]);
  useEffect(drawPlayback,[overlay,clipUrl]);
  function start(){
    const live=capture==='live';
    if(!collection||!model.current||!stream.current||!fieldReady||!(live?user.countingAllowed:user.videoAllowed))return;
    if(unsavedLive&&!window.confirm('The last live count has not been saved. Discard it and start again?'))return;
    const detector=model.current, source=stream.current, track=source.getVideoTracks()[0], cameraName=track.label;
    const tracker=new DisposalTracker(line,direction), frames:DetectionFrame[]=[];
    let failed=false, reason='The camera disconnected.', analysed=0, started=0;
    const infer=async()=>{
      if(stopped.current||!preview.current)return;
      try{
        const time=(performance.now()-started)/1000, boxes=await detector.detect(preview.current);
        if(stopped.current)return;
        tracker.update(boxes,time);
        draw(canvas.current,preview.current,boxes,line);
        if(!live)frames.push({time,boxes});
        analysed++;setRate(analysed/Math.max(.001,(performance.now()-started)/1000));
        setItems([...tracker.events]);
        timer.current=setTimeout(infer,75);
      }catch(e){failed=true;reason=(e as Error).message;showError(e);stop();}
    };
    const begin=()=>{started=performance.now();stopped.current=false;setItems([]);setRate(0);setOpenClip(undefined);setLiveCount(undefined);setLiveSaved(false);setEdits(empty);setRunning(true);setMessage('');};
    if(live){
      // No MediaRecorder, no frame log and nothing written to browser storage: only disposal events leave this function.
      const unplugged=()=>{failed=true;stop();};
      track.addEventListener('ended',unplugged);
      recorder.current=null;begin();
      endLive.current=()=>{
        track.removeEventListener('ended',unplugged);setRunning(false);
        setLiveCount({collection,camera:cameraName,events:[...tracker.events],modelHash:detector.hash,duration:performance.now()-started,usable:!failed});
        setMessage(failed?'The live count stopped early and is ineligible for submission. '+reason
          :'Live count finished. No video was saved. Enter corrections from direct observation, then Confirm & Save.');
      };
      void infer();return;
    }
    if(!navigator.storage?.estimate){setMessage('Browser recording storage is unavailable.');return;}
    const id=crypto.randomUUID(), chunks:Blob[]=[];
    const format=['video/webm;codecs=vp8','video/mp4'].find(m=>MediaRecorder.isTypeSupported(m));
    let media:MediaRecorder;
    try{media=new MediaRecorder(source,format?{mimeType:format,videoBitsPerSecond:1200000}:{videoBitsPerSecond:1200000});}
    catch(e){showError(e);return;}
    recorder.current=media;begin();
    media.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
    media.onerror=()=>{failed=true;setMessage('Recording failed. Start a new session after checking the camera and browser.');stop();};
    media.onstop=async()=>{
      stopped.current=true;setRunning(false);clearTimeout(timer.current);
      const duration=performance.now()-started;
      setBusy(true);
      let opened=false;
      try{
        if(!chunks.length)throw new Error('No video data was recorded.');
        let blob=new Blob(chunks,{type:media.mimeType});
        if(blob.type.includes('webm'))blob=await fixWebmDuration(blob,duration,{logger:false});
        const entry={id,owner:user.email,expires:Date.now()+7*86400000,blob,
          details:{collection,camera:cameraName,events:[...tracker.events],modelHash:detector.hash,duration,frames,
            usable:!failed}};
        // Open the clip before writing it, so a full disk still leaves it replayable in this tab.
        if(mounted.current){chooseClip(entry);opened=true;}
        await storeRecording(entry);
        if(mounted.current){await reloadClips();setMessage(failed?'Playback saved for diagnosis. Recording is ineligible for submission.':'Recording saved on this MacBook. Review the event list and enter corrections.');}
      }catch(e){if(mounted.current)setMessage(opened?'This clip could not be saved to browser storage ('+(e as Error).message+'). It stays open for replay only until you start another clip or leave this page.':(e as Error).message);}
      finally{if(mounted.current)setBusy(false);}
    };
    media.start(1000);
    void infer();
  }
  function stop(){
    stopped.current=true;clearTimeout(timer.current);
    if(recorder.current?.state==='recording')recorder.current.stop();
    const finish=endLive.current;endLive.current=null;finish?.();
  }
  function chooseClip(clip?:SavedRecording<Outcome>){setOpenClip(clip);setEdits((clip?clip.details:liveCount)?.corrections??empty);}
  const review=openClip?.details??liveCount;
  const activeEvents=review?.events??items;
  const counts={aiPet:activeEvents.filter(e=>e.material==='PET').length,aiAl:activeEvents.filter(e=>e.material==='AL').length};
  const corrected=correctionSchema.safeParse({...counts,...edits});
  const final=corrected.success?verified(corrected.data):null;
  async function confirm(){
    if(!review||!corrected.success)return;
    setBusy(true);
    try{
      const details=review,c=details.collection;
      const r=await api<{synced:boolean}>('session',{...c,action:'trash',collection:c,camera:details.camera,corrections:corrected.data,
        events:details.events,modelHash:details.modelHash,...(openClip?{capture:'clip',recordingRef:openClip.id}:{capture:'live'})});
      if(openClip){const saved={...openClip,details:{...details,corrections:corrected.data}};await storeRecording(saved);setOpenClip(saved);await reloadClips();}
      else{setLiveCount({...details,corrections:corrected.data});setLiveSaved(true);}
      if(session)await selectSession(session);
      setMessage(r.synced?'Verified counts saved and synced to Google Sheets.':'Verified counts saved. Google Sheets sync is pending.');
    }catch(e){showError(e);}finally{setBusy(false);}
  }
  const safeToStart=!!collection&&!!modelHash&&cameraReady&&fieldReady&&(capture==='live'?user.countingAllowed:user.videoAllowed)&&!running&&!busy;
  return <><SessionPicker onSelect={selectSession} busy={busy||running}/><Status message={message}/>
    {session&&<section className="panel"><h2>{session.site} · {session.date}</h2><div className="fields">
      <label>Sign condition<select value={condition} onChange={e=>setCondition(e.target.value as typeof condition)} disabled={running}>{conditions.map(x=><option key={x}>{x}</option>)}</select></label>
      <label>Phase<select value={phase} onChange={e=>setPhase(e.target.value as typeof phase)} disabled={running}>{phases.map(x=><option key={x}>{x}</option>)}</select></label>
      <label>Physical station<input readOnly value={selectedStation??'Assignment pending'}/></label></div>
      {syncRecord&&<p>Verified counts saved · Google Sheets {syncRecord.version===syncRecord.synced_version?'synced':'pending'}</p>}
      {!!syncRecord&&syncRecord.version!==syncRecord.synced_version&&<button className="secondary" disabled={busy||running} onClick={async()=>{
        try{const r=await api<{synced:boolean}>('session',{...session,action:'sync'});await selectSession(session);setMessage(r.synced?'Google Sheets synced.':'Google Sheets sync remains pending.');}catch(e){showError(e);}
      }}>Retry Google sync</button>}
    </section>}
    <section className="panel"><h2>Camera and model</h2>
      {!user.countingAllowed?<p className="warn">Collection is disabled for this environment.</p>
        :!user.videoAllowed&&<p className="warn">Video recording is disabled for this environment. Only live counting, which saves no video, is available.</p>}
      <label>Capture mode<select value={capture} disabled={running||busy} onChange={e=>setCapture(e.target.value as Capture)}>
        <option value="clip" disabled={!user.videoAllowed}>Bench test clip · saves video on this laptop for replay</option>
        <option value="live">Live count · saves no video</option></select></label>
      <p className="small">{capture==='live'?'Live count analyses the camera feed in this browser and keeps only the count events. No video or image is recorded, stored or uploaded.'
        :'Bench clips are for clean test bottles and cans only. Each clip stays in this browser for 7 days and is never uploaded.'} Audio is never captured.</p>
      <div className="actions"><button className="secondary" disabled={busy||running||!user.countingAllowed} onClick={()=>connect()}>Allow Camera Access</button></div>
      {devices.length>0&&<label>Connected camera<select value={camera} disabled={busy||running} onChange={e=>connect(e.target.value)}>{devices.map((d,i)=><option key={d.deviceId} value={d.deviceId}>{d.label||'Camera '+(i+1)}</option>)}</select></label>}
      <div className="preview"><video ref={preview} muted playsInline/><canvas ref={canvas}/></div>
      <label className="check"><input type="checkbox" checked={fieldReady} disabled={!cameraReady||running} onChange={e=>setFieldReady(e.target.checked)}/>Selected camera shows only the inside of the correct bin. No people or identifying details are visible.</label>
      <div className="fields">
        <label>Trained model (ONNX)<input type="file" accept=".onnx" disabled={running||busy} onChange={e=>{setModelFile(e.target.files?.[0]);setModelHash('');}}/></label>
        <label>Model classes in training order<input placeholder="Example: PET, AL, Other" value={inputLabels} disabled={running||busy} onChange={e=>{setInputLabels(e.target.value);setModelHash('');}}/></label>
        <label>Model input size<select disabled={running||busy} value={inputSize} onChange={e=>{setInputSize(Number(e.target.value));setModelHash('');}}>{[320,416,512,640,768,960,1280].map(s=><option key={s}>{s}</option>)}</select></label>
        <label>Detection confidence<input type="number" min=".05" max=".95" step=".05" value={score} disabled={running||busy} onChange={e=>{setScore(Number(e.target.value));setModelHash('');}}/></label>
        <label>Counting line · {Math.round(line*100)}% from top<input type="range" min=".1" max=".9" step=".01" value={line} disabled={running} onChange={e=>setLine(Number(e.target.value))}/></label>
        <label>Disposal direction<select value={direction} disabled={running} onChange={e=>setDirection(e.target.value as typeof direction)}><option value="down">Down</option><option value="up">Up</option></select></label>
      </div>
      <div className="actions"><button className="secondary" disabled={!modelFile||!inputLabels.trim()||score<.05||score>.95||running||busy} onClick={prepare}>{modelHash?'Recheck model':'Load and check model'}</button>
      {running?<button onClick={stop}>{capture==='live'?'Stop live count':'Stop and save clip'}</button>
        :<button disabled={!safeToStart} onClick={start}>{capture==='live'?'Start live count':'Start test clip'}</button>}</div>
    </section>
    <section className="panel"><h2>{openClip?'Recording review':liveCount?'Live count review':'Live counts'}</h2>
      <p className="metrics">AI PET {counts.aiPet} · AI aluminum {counts.aiAl}</p>
      {running&&<p className="small">{capture==='live'?'Counting live · no video is being saved':'Recording test clip'} · {rate.toFixed(1)} frames analysed per second</p>}
      {recent.length>0&&<label>Local recordings<select value={openClip?.id??''} disabled={running||busy} onChange={e=>chooseClip(recent.find(x=>x.id===e.target.value))}>
        <option value="">Select a recording</option>{recent.map(r=><option key={r.id} value={r.id}>{r.details.collection.date} · {r.details.collection.station} · {r.details.collection.condition} · {r.details.collection.phase} · {Math.round(r.details.duration/1000)} s</option>)}</select></label>}
      {openClip&&<><p>{openClip.details.collection.site} · {openClip.details.collection.phase} · {openClip.details.collection.condition} · {openClip.details.camera}</p>
      {clipUrl&&<div className="preview"><video ref={playback} src={clipUrl} controls playsInline
        onTimeUpdate={drawPlayback} onSeeked={drawPlayback} onLoadedMetadata={drawPlayback}/><canvas ref={playbackCanvas}/></div>}
      <label className="check"><input type="checkbox" checked={overlay} onChange={e=>setOverlay(e.target.checked)}/>Show recorded AI detections during playback</label>
      <label>Playback speed<select defaultValue="1" onChange={e=>{if(playback.current)playback.current.playbackRate=Number(e.target.value);}}>
        {[.25,.5,1,1.5,2].map(s=><option key={s} value={s}>{s}×</option>)}</select></label>
      </>}
      {!openClip&&liveCount&&<p>{liveCount.collection.site} · {liveCount.collection.phase} · {liveCount.collection.condition} · {liveCount.camera} · {Math.round(liveCount.duration/1000)} s · no video saved{liveSaved?' · saved':''}</p>}
      {review&&<><details><summary>AI disposal events</summary><div className="sectionTabs">{activeEvents.map(e=><button key={e.id} className="secondary" disabled={!openClip} onClick={()=>{if(playback.current)playback.current.currentTime=e.time;}}>{e.time.toFixed(1)} s · {e.material}</button>)}</div></details>
      <div className="fields">{correctionFields.map(([id,label])=><label key={id}>{label}<input type="number" min="0" step="1" value={edits[id]??0} disabled={busy}
        onChange={e=>setEdits({...edits,[id]:Number(e.target.value)})}/></label>)}</div>
      {final?<p className="metrics">Verified PET {final.pet} · Verified aluminum {final.al}</p>:<p className="warn">{corrected.error?.issues[0]?.message}</p>}
      <div className="actions"><button disabled={!final||busy||!review.usable} onClick={confirm}>Confirm &amp; Save</button>
      {openClip?<button className="secondary" disabled={busy} onClick={async()=>{if(window.confirm('Delete this local recording?')){await removeRecording(openClip.id);chooseClip(undefined);await reloadClips();}}}>Delete local recording</button>
        :<button className="secondary" disabled={busy} onClick={()=>{if(liveSaved||window.confirm('Discard this unsaved live count?')){setLiveCount(undefined);setLiveSaved(false);setEdits(empty);}}}>{liveSaved?'Clear':'Discard live count'}</button>}</div></>}
    </section>
  </>;
}
