import {galleryEnabled,readPhoto,writePhoto,photoUrl} from './gallery';
import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { Pool, neonConfig, type PoolClient } from '@neondatabase/serverless';
import sharp from 'sharp';
import { z } from 'zod';
import { allocateDriveId, checkMasterAccess, checkPhotoFolder, checkSignupAccess, grantReview, readRows, sheetBatch, uploadPhoto, writeRows } from './google';
import { auditInput, collectionKey, collectionSchema, conditions, correctionSchema, eligibleReviewers, metrics, phases, photoKey, photoSlots, photoTypes, ratingControls, ratings, sessionKey, sessionSchema, type Collection, type Session, verified } from './study';

type User = { name:string; email:string; role:'admin'|'collector'; keyHash:string };
type RecordRow = { row_no:string; kind:string; record_key:string; session_key:string; payload:Record<string, any>; version:number; synced_version:number; updated_at:Date; actor:string };
type Review = { id:string; photo_key:string; reviewer:string; review_row:string; published:boolean };
class RequestError extends Error { constructor(public status:number,message:string){super(message);} }
let pool:Pool;
function database() {
  if (!process.env.DATABASE_URL) throw new RequestError(503,'Research database is unconfigured.');
  // Local synthetic testing only: reach an isolated PostgreSQL through a plain WebSocket relay (see local-test/start.mjs).
  if (!pool && process.env.LOCAL_PG_PROXY) {
    if (process.env.NODE_ENV==='production' || process.env.STUDY_MODE!=='test') throw new RequestError(503,'The local database relay is for test mode on a development server only.');
    neonConfig.wsProxy=process.env.LOCAL_PG_PROXY;neonConfig.useSecureWebSocket=false;neonConfig.pipelineTLS=false;neonConfig.pipelineConnect=false;
  }
  return pool ??= new Pool({ connectionString:process.env.DATABASE_URL,max:4 });
}
function config<T>(key:string, fallback:T):T { return process.env[key] ? JSON.parse(process.env[key]) as T : fallback; }
const users = () => config<User[]>('RESEARCH_USERS_JSON',[]);
const json = (b:unknown,status=200) => Response.json(b,{status,headers:{'Cache-Control':'no-store'}});
const cookieName='bts_access';
function signingKey() {
  const secret=process.env.SESSION_SECRET;
  if (!secret || secret.length<32) throw new RequestError(503,'Research login is unconfigured.');
  return secret;
}
const signature = (s:string) => createHmac('sha256',signingKey()).update(s).digest();
function viewer(req:Request) {
  const cookie=req.headers.get('cookie')?.match(/(?:^|; )bts_access=([^;]+)/)?.[1];
  if (!cookie) return undefined;
  const [value,mac,extra]=cookie.split('.');
  if (!value||!mac||extra) return undefined;
  const check=Buffer.from(mac,'base64url');
  if (check.length!==32 || !timingSafeEqual(signature(value),check)) return undefined;
  try {
    const [email, expiration]=JSON.parse(Buffer.from(value,'base64url').toString());
    return expiration>Date.now()?users().find(u=>u.email===email):undefined;
  } catch { return undefined; }
}
async function login(req:Request) {
  const data=z.object({email:z.email().transform(s=>s.toLowerCase()),key:z.string().min(25).max(300)}).parse(await req.json());
  const user=users().find(u=>u.email===data.email);
  const expected=Buffer.from(user?.keyHash??'0'.repeat(64),'hex');
  const given=createHash('sha256').update(data.key).digest();
  if (!user || expected.length!==32 || !timingSafeEqual(given,expected)) throw new RequestError(401,'Email or access key is incorrect.');
  const value=Buffer.from(JSON.stringify([user.email,Date.now()+8*60*60*1000])).toString('base64url');
  return new Response(null,{status:204,headers:{'Set-Cookie':cookieName+'='+value+'.'+signature(value).toString('base64url')+
    '; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800'+(process.env.NODE_ENV==='production' && process.env.LOCAL_HTTP!=='1'?'; Secure':'')}});
}
async function withTransaction<T>(operation:(db:PoolClient)=>Promise<T>) {
  const db=await database().connect();
  try { await db.query('BEGIN'); const result=await operation(db); await db.query('COMMIT'); return result; }
  catch(e){await db.query('ROLLBACK');throw e;}
  finally{ db.release(); }
}
const lock = (db:PoolClient,key:string) => db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',[key]);
async function save(db:PoolClient, kind:string,key:string,skey:string,payload:unknown,user:string,expected?:number) {
  const current=await db.query<RecordRow>('SELECT * FROM bts_entry WHERE kind=$1 AND record_key=$2 FOR UPDATE',[kind,key]);
  const previous=current.rows[0];
  if (expected!==undefined && (previous?.version??0)!==expected) throw new RequestError(409,'This record changed in another tab. Reload the session before editing.');
  const result=await db.query<RecordRow>(`INSERT INTO bts_entry(kind,record_key,session_key,payload,actor)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT(kind,record_key) DO UPDATE SET payload=EXCLUDED.payload,actor=EXCLUDED.actor,
    version=bts_entry.version+1,updated_at=now() WHERE bts_entry.payload IS DISTINCT FROM EXCLUDED.payload RETURNING *`,
    [kind,key,skey,JSON.stringify(payload),user]);
  const row=result.rows[0]??previous;
  if(result.rowCount) await db.query('INSERT INTO bts_history(kind,record_key,version,actor,payload) VALUES($1,$2,$3,$4,$5)',[kind,key,row.version,user,JSON.stringify(payload)]);
  return row;
}
async function list(db:Pool|PoolClient,key:string) {
  return (await db.query<RecordRow>('SELECT * FROM bts_entry WHERE session_key=$1 ORDER BY row_no',[key])).rows;
}
function requireStudyEnabled() {
  if (!['test','field'].includes(process.env.STUDY_MODE??'')) throw new RequestError(503,'Collection is disabled pending setup.');
  if (process.env.STUDY_MODE==='field' && process.env.FIELD_AUTHORIZED!=='1') throw new RequestError(403,'Field collection requires updated study and venue authorization.');
}
function mapping(existing:RecordRow[], collection:Collection) {
  const assignment=existing.find(e=>e.kind==='plan')?.payload.stations;
  if (!assignment || assignment[collection.condition]!==collection.station) throw new RequestError(409,'Set the session station assignments in Recycling Audit first.');
}
async function schedule(s:Session) {
  if (s.site!=='Walton Arts Center') return [];
  const rows=await readRows('SIGNUP',"'Sheet1'!A3:I1000");
  return rows.flatMap(row=>{
    const d=String(row[1]??'').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    const iso=d?[d[3],d[1].padStart(2,'0'),d[2].padStart(2,'0')].join('-'):String(row[1]??'');
    if(iso!==s.date)return [];
    return [{production:String(row[0]),shift:String(row[2]),time:String(row[3]),names:row.slice(4,8).flatMap(n=>String(n).split(',').map(x=>x.trim()).filter(Boolean)),coverage:String(row[8]??'')}];
  });
}
function masterValues(r:RecordRow) {
  const p=r.payload, c=(p.collection??p.session??{}) as Partial<Collection>;
  return [r.record_key,c.date??'',c.site??'',c.station??'',c.condition??'',c.phase??'',r.kind,
    p.verified?.pet??'',p.verified?.al??'',p.corrections?.aiPet??'',p.corrections?.aiAl??'',
    p.audit?.measurements?.petCount??'',p.audit?.measurements?.alCount??'',p.link??'',p.rating??'',
    p.metrics?.captureCombined??'',p.metrics?.capturePet??'',p.metrics?.captureAl??'',
    JSON.stringify(r.kind==='trash'?{...p,events:undefined,eventCount:p.events.length}:p),r.updated_at.toISOString(),r.actor,
    p.type??'',p.photoId??'',p.fileId??'',p.audit?.measurements?.W??'',p.audit?.measurements?.PET??'',p.audit?.measurements?.AL??'',
    ...['LQP','LQA','LQO'].map(k=>p.audit?.measurements?.[k]?p.audit.measurements[k].gross-p.audit.measurements[k].tare:''),
    ...['FI','BG','OR','OT','TR'].map(k=>p.audit?.measurements?.[k]??''),
  ];
}
async function sync(key:string) {
  return withTransaction(async db=>{
    await lock(db,'sync:'+key);
    const pending=(await list(db,key)).filter(r=>r.kind!=='draft'&&(r.kind!=='photo'||r.payload.link)&&r.synced_version<r.version);
    let failures=0;
    if(pending.length){try{await checkMasterAccess();}catch{return false;}}
    for(const r of pending) {
      try {
        await writeRows('MASTER',"'BTS Records'!A"+r.row_no+':AI'+r.row_no,[masterValues(r)]);
        await db.query('UPDATE bts_entry SET synced_version=GREATEST(synced_version,$2) WHERE row_no=$1',[r.row_no,r.version]);
      } catch { failures++; break; }
    }
    return failures===0;
  });
}
function validatePeople(values:string[]) { return [...new Set(values.map(x=>x.trim()).filter(Boolean))]; }

async function assign(db:PoolClient,key:string,s:Session,rows:RecordRow[],user:User) {
  const prior=rows.find(r=>r.kind==='assignment');
  if(prior?.payload.reviewer) return prior;
  const attendance=rows.find(r=>r.kind==='attendance')?.payload;
  const finalized=rows.find(r=>r.kind==='final');
  if(finalized?.payload.practice)throw new RequestError(409,'Practice sessions do not receive research review assignments.');
  if(!attendance || !finalized) throw new RequestError(409,'Finalize the audit before assigning the reviewer.');
  const photos=rows.filter(r=>r.kind==='photo'&&r.payload.type!=='Unclear'&&r.payload.link);
  if(photos.length!==8) throw new RequestError(409,'A complete review requires all eight photos.');
  const roster=config<Record<string,string>>('REVIEWER_ROSTER_JSON',{});
  const usersByName=new Map(Object.entries(roster).map(([name,email])=>[name.trim().toLowerCase(),email]));
  let unresolved=false;
  const attendEmails=attendance.actual.map((x:string)=>{
    if (z.email().safeParse(x).success) return x;
    const email=usersByName.get(x.trim().toLowerCase());
    if (!email) unresolved=true;
    return email??'';
  });
  if(unresolved)return save(db,'assignment',key,key,{session:s,status:'Administrator action: verify attendee identities',reviewer:null},user.email);
  const authorized=z.array(z.email()).parse(config<string[]>('AUTHORIZED_REVIEWERS_JSON',[]));
  const excluded=rows.filter(r=>['trash','audit','photo','attendance','plan','final','draft','handler'].includes(r.kind))
    .flatMap(r=>[r.actor,...(r.payload.handlers??[])]);
  const historical=(await db.query<{actor:string}>(
    'SELECT DISTINCT h.actor FROM bts_history h JOIN bts_entry e USING(kind, record_key) WHERE e.session_key=$1 AND e.kind IN ($2,$3,$4,$5,$6,$7,$8)',
    [key,'audit','trash','photo','attendance','plan','draft','final'])).rows.map(r=>r.actor);
  const candidates=eligibleReviewers(authorized,attendEmails,excluded,historical,users().filter(u=>u.role==='admin').map(u=>u.email));
  if(!candidates.length) return save(db,'assignment',key,key,{session:s,status:'Administrator action',reviewer:null},user.email);
  const reviewer=candidates[randomInt(candidates.length)];
  for(let i=photos.length-1;i>0;i--){const j=randomInt(i+1);[photos[i],photos[j]]=[photos[j],photos[i]];}
  for(const p of photos) await db.query('INSERT INTO bts_review(id,session_key,photo_key,reviewer) VALUES($1,$2,$3,$4)',[randomUUID(),key,p.record_key,reviewer]);
  return save(db,'assignment',key,key,{session:s,status:'Assigned',reviewer,assignedAt:new Date().toISOString()},user.email);
}
async function publish(key:string) {
  return withTransaction(async db=>{
    await lock(db,'review:'+key);
    const reviews=(await db.query<Review>('SELECT * FROM bts_review WHERE session_key=$1 AND NOT published ORDER BY review_row',[key])).rows;
    const rows=await list(db,key);
    const sheetId=Number(process.env.PHOTO_REVIEW_GRID_ID);
    if(!Number.isInteger(sheetId)||!process.env.PHOTO_REVIEW_GRID_ID||process.env.REVIEW_PUBLICATION_ENABLED!=='1')
      return reviews.length===0;
    if(reviews.length)await checkSignupAccess();
    for(const review of reviews) {
      const p=rows.find(r=>r.kind==='photo'&&r.record_key===review.photo_key)?.payload;
      if(!p?.link) throw new RequestError(409,'A review photo is missing.');
      if(p.galleryRow) throw new RequestError(409,'Private master photos cannot be shared with blind reviewers.');
      await grantReview(p.fileId,review.reviewer);
      const n=Number(review.review_row);
      const existing=await readRows('SIGNUP',"'Photo Review'!A"+n+":F"+n);
      if(existing[0]?.[0] && existing[0][0]!==review.id) throw new RequestError(409,'Review worksheet row ownership conflict.');
      const sheetRange={sheetId,startRowIndex:n-1,endRowIndex:n,startColumnIndex:0,endColumnIndex:6};
      // UpdateCells and validation run together so readers never see a partially published row.
      if(!existing[0]?.[0]) await sheetBatch('SIGNUP',[
        {updateCells:{range:sheetRange,rows:[{values:[
          ...[review.id,p.link,review.reviewer,'',''].map(value=>({userEnteredValue:{stringValue:value}})),
          {userEnteredValue:{formulaValue:'=IF(D'+n+'="","Pending","Complete")'}},
        ]}],fields:'userEnteredValue'}},
        {setDataValidation:{range:{...sheetRange,startColumnIndex:3,endColumnIndex:4},rule:{condition:{type:'ONE_OF_LIST',values:ratings.map(userEnteredValue=>({userEnteredValue}))},strict:true,showCustomUi:true}}},
        {addProtectedRange:{protectedRange:{range:{...sheetRange,endColumnIndex:3},description:'Beyond the Sign row identity',editors:{users:config<string[]>('REVIEW_SHEET_ADMIN_JSON',[])}}}},
        {addProtectedRange:{protectedRange:{range:{...sheetRange,startColumnIndex:3,endColumnIndex:5},description:'Beyond the Sign assigned reviewer',editors:{users:[review.reviewer,...config<string[]>('REVIEW_SHEET_ADMIN_JSON',[])]}}}},
      ]);
      await db.query('UPDATE bts_review SET published=true WHERE id=$1',[review.id]);
    }
    return true;
  });
}
async function importRatings(key:string,user:User) {
  return withTransaction(async db=>{
    await lock(db,'review:'+key);
    const reviews=(await db.query<Review>('SELECT * FROM bts_review WHERE session_key=$1 AND published ORDER BY review_row',[key])).rows;
    const rows=await list(db,key);
    let completed=0;
    for(const review of reviews) {
      const values=(await readRows('SIGNUP',"'Photo Review'!A"+review.review_row+':E'+review.review_row))[0]??[];
      if(values[0]!==review.id||values[2]!==review.reviewer) throw new RequestError(409,'Review worksheet row identity changed.');
      const rating=ratingControls.safeParse(String(values[3]??''));
      const photo=rows.find(r=>r.kind==='photo'&&r.record_key===review.photo_key)?.payload;
      if(!photo || (!rating.success && !rows.some(r=>r.kind==='rating'&&r.record_key===review.id))) continue;
      if(rating.success) completed++;
      await save(db,'rating',review.id,key,{collection:photo.collection,photoId:photo.photoId,anonymousId:review.id,
        reviewer:review.reviewer,rating:rating.success?rating.data:null,notes:String(values[4]??'').slice(0,4000)},user.email);
    }
    return completed;
  });
}

const names=z.array(z.string().trim().min(1).max(160)).max(40);
const operations=z.discriminatedUnion('action',[
  z.object({action:z.literal('plan'),noSign:z.enum(['Station 1','Station 2']),practice:z.boolean(),day:z.number().int().min(1).max(10).optional()}),
  z.object({action:z.literal('attendance'),actual:names.min(1),handlers:z.array(z.email()).max(40)}),
  z.object({action:z.literal('draft'),collection:collectionSchema,draft:z.record(z.string(),z.string().max(4000)),version:z.number().int().nonnegative()}),
  z.object({action:z.literal('audit'),collection:collectionSchema,audit:auditInput}),
  z.object({action:z.literal('trash'),collection:collectionSchema,corrections:correctionSchema,camera:z.string().min(1).max(350),
    events:z.array(z.object({id:z.number().int(),time:z.number().nonnegative(),material:z.enum(['PET','AL'])})).max(60000),
    modelHash:z.string().regex(/^[a-f0-9]{64}$/), capture:z.enum(['clip','live']).default('clip'), recordingRef:z.uuid().optional()}),
  z.object({action:z.literal('final')}),
  z.object({action:z.literal('sync')}),
  z.object({action:z.literal('review')}),
]);
async function update(body:unknown,user:User) {
  const s=sessionSchema.parse(body), key=sessionKey(s), op=operations.parse(body);
  if(op.action==='review'&&user.role!=='admin') throw new RequestError(403,'Administrator access required.');
  const scheduled=op.action==='attendance'?await schedule(s):null;
  const output=await withTransaction(async db=>{
    await lock(db,key);
    const rows=await list(db,key);
    const finalized=rows.some(r=>r.kind==='final');
    if('collection' in op && sessionKey(op.collection)!==key) throw new RequestError(400,'Collection does not match the session.');
    if('collection' in op) mapping(rows,op.collection);
    if(finalized&&['plan','attendance','draft','audit'].includes(op.action)) throw new RequestError(409,'The recycling audit is finalized.');
    const put=(kind:string,recordKey:string,payload:unknown,expected?:number)=>save(db,kind,recordKey,key,payload,user.email,expected);
    switch(op.action) {
      case 'plan': {
        const prior=rows.find(r=>r.kind==='plan');
        if(!op.practice&&!op.day)throw new RequestError(400,'Choose the collection day.');
        if(prior&&(prior.payload.stations['No Sign']!==op.noSign||prior.payload.practice!==op.practice||prior.payload.day!==op.day)&&rows.some(r=>['audit','draft','photo','trash'].includes(r.kind)))
          throw new RequestError(409,'Station assignment cannot change after collection starts.');
        return put('plan',key,{session:s,practice:op.practice,...(op.day?{day:op.day}:{}),stations:{'No Sign':op.noSign,'With Sign':op.noSign==='Station 1'?'Station 2':'Station 1'}});
      }
      case 'attendance':
        return put('attendance',key,{session:s,scheduled,actual:validatePeople([...op.actual,user.email]),handlers:validatePeople(op.handlers),confirmedBy:user.email});
      case 'draft':
        if(!rows.some(r=>r.kind==='attendance'))throw new RequestError(409,'Confirm actual attendance first.');
        return put('draft',collectionKey(op.collection),{collection:op.collection,draft:op.draft},op.version);
      case 'audit': {
        if(!rows.some(r=>r.kind==='attendance'))throw new RequestError(409,'Confirm actual attendance first.');
        const ck=collectionKey(op.collection);
        if(op.audit.outcome==='measured'&&!photoTypes.every(t=>rows.some(r=>r.kind==='photo'&&r.record_key===photoKey(op.collection,t)&&r.payload.link)))
          throw new RequestError(409,'Both the bin and tarp photos must be uploaded before saving measurements.');
        const trash=rows.find(r=>r.kind==='trash'&&r.record_key===ck)?.payload.corrections;
        const saved=await put('audit',ck,{collection:op.collection,audit:op.audit});
        await put('metrics',ck,{collection:op.collection,metrics:metrics(op.audit,trash)});
        return saved;
      }
      case 'trash': {
        // A live count has no video behind it, so it carries no recording reference and needs no video authorization.
        const live=op.capture==='live';
        if(live===Boolean(op.recordingRef))throw new RequestError(400,'Clip counts need a recording reference. Live counts cannot have one.');
        if(!live&&process.env.STUDY_MODE==='field'&&process.env.FIELD_VIDEO_AUTHORIZED!=='1')throw new RequestError(403,'Field video recording is awaiting authorization.');
        const ck=collectionKey(op.collection);
        if(rows.some(r=>r.kind==='assignment'&&r.payload.reviewer===user.email))throw new RequestError(403,'The assigned independent reviewer cannot handle this session’s trash data.');
        if(new Set(op.events.map(e=>e.id)).size!==op.events.length ||
          op.events.filter(e=>e.material==='PET').length!==op.corrections.aiPet ||
          op.events.filter(e=>e.material==='AL').length!==op.corrections.aiAl)
          throw new RequestError(400,'AI event log and totals do not match.');
        const audit=rows.find(r=>r.kind==='audit'&&r.record_key===ck)?.payload.audit;
        const saved=await put('trash',ck,{collection:op.collection,corrections:op.corrections,verified:verified(op.corrections),
          camera:op.camera,events:op.events,modelHash:op.modelHash,capture:op.capture,...(op.recordingRef?{recordingRef:op.recordingRef}:{})});
        await put('metrics',ck,{collection:op.collection,metrics:metrics(audit,op.corrections)});
        return saved;
      }
      case 'final': {
        const sessionPlan=rows.find(r=>r.kind==='plan')?.payload;
        const plan=sessionPlan?.stations;
        if(!plan||!rows.some(r=>r.kind==='attendance'))throw new RequestError(409,'Save station assignments and actual attendance.');
        for(const slot of photoSlots) {
          const collection={...s,phase:slot.phase,condition:slot.condition,station:plan[slot.condition]} as Collection;
          if(!rows.some(r=>r.kind==='audit'&&r.record_key===collectionKey(collection)&&r.payload.audit?.outcome==='measured')||
             !rows.some(r=>r.kind==='photo'&&r.record_key===photoKey(collection,slot.type)&&r.payload.link))
            throw new RequestError(409,'All four measurements and eight photos are required. Unsafe collections remain incomplete.');
        }
        const result=await put('final',key,{session:s,complete:true,practice:sessionPlan?.practice});
        if(!sessionPlan?.practice&&!rows.some(r=>r.kind==='assignment'))await assign(db,key,s,await list(db,key),user);
        return result;
      }
      case 'review': return assign(db,key,s,rows,user);
      case 'sync': return null;
    }
  });
  let reviewPublished: boolean|undefined, reviewed: number|undefined;
  if(['final','review','sync'].includes(op.action)){
    try{reviewPublished=await publish(key); if(user.role==='admin'&&reviewPublished)reviewed=await importRatings(key,user);}
    catch{reviewPublished=false;}
  }
  const synced=op.action==='draft'?undefined:await sync(key);
  return json({record:output,synced,reviewPublished,reviewed});
}
async function addPhoto(req:Request,user:User) {
  const data=await req.formData();
  const c=collectionSchema.parse(JSON.parse(String(data.get('collection'))));
  const type=z.enum(['Bin','Tarp','Unclear']).parse(data.get('type'));
  const uploadId=z.uuid().parse(data.get('uploadId'));
  const file=data.get('photo');
  if(!(file instanceof File)||file.size===0||file.size>3_500_000 || !/^image\//.test(file.type))throw new RequestError(400,'Select an image smaller than 3.5 MB.');
  if(data.get('privacy')!=='confirmed'||(type==='Tarp'&&data.get('materialOnTarp')!=='confirmed'))
    throw new RequestError(400,'Confirm the photo framing and collection sequence.');
  const key=sessionKey(c), recordKey=type==='Unclear'?photoKey(c,type+uploadId):photoKey(c,type);
  let jpeg:Buffer;
  try{jpeg=await sharp(Buffer.from(await file.arrayBuffer()),{limitInputPixels:40_000_000}).rotate().resize({width:1800,height:1800,fit:'inside',withoutEnlargement:true}).jpeg({quality:84}).toBuffer();}
  catch{throw new RequestError(400,'The image could not be decoded. Use a JPEG or PNG image.');}
  if(galleryEnabled())await checkMasterAccess();else await checkPhotoFolder();
  const hash=createHash('sha256').update(jpeg).digest('hex');
  const reserved=await withTransaction(async db=>{
    await lock(db,key);
    const rows=await list(db,key);
    if(rows.some(r=>r.kind==='assignment'&&r.payload.reviewer===user.email))throw new RequestError(403,'Independent reviewers cannot edit their assigned sessions.');
    if(rows.some(r=>r.kind==='final'))throw new RequestError(409,'The audit is finalized.');
    if(!rows.some(r=>r.kind==='attendance'))throw new RequestError(409,'Confirm actual attendance first.');
    mapping(rows,c);
    if(type==='Tarp'&&!rows.some(r=>r.kind==='photo'&&r.record_key===photoKey(c,'Bin')&&r.payload.link))
      throw new RequestError(409,'Upload the as-found bin photo first.');
    const prior=rows.find(r=>r.kind==='photo'&&r.record_key===recordKey);
    if(prior){if(prior.payload.hash!==hash) throw new RequestError(409,'A different image is reserved for this slot. Retry using the original image.');return prior;}
    if(galleryEnabled()){
      await lock(db,'sheet-photo-allocation');
      const result=await db.query("SELECT coalesce(max((payload->>'galleryRow')::int),-91)+92 AS slot FROM bts_entry WHERE kind='photo'");
      const galleryRow=Number(result.rows[0].slot);
      if(galleryRow>92*32)throw new RequestError(409,'QA gallery is full. Contact the administrator.');
      return save(db,'photo',recordKey,key,{collection:c,type,photoId:randomUUID(),galleryRow,hash,link:null},user.email);
    }
    return save(db,'photo',recordKey,key,{collection:c,type,photoId:randomUUID(),fileId:await allocateDriveId(),hash,link:null},user.email);
  });
  if(!reserved.payload.link) {
    const {fileId,photoId}=reserved.payload;
    // Reviewer sees a random filename. Private condition metadata is stored in the database and master workbook.
    const row=reserved.payload.galleryRow;
    if(row)await writePhoto(jpeg,photoId,row,[type+' photo',c.date,c.station,c.phase,c.condition,'Record '+reserved.row_no].join('   •   '));
    const link=row?photoUrl(row):await uploadPhoto(fileId,photoId+'.jpg',jpeg,{photoId});
    await withTransaction(async db=>{
      await lock(db,key);
      const current=(await list(db,key)).find(r=>r.kind==='photo'&&r.record_key===recordKey);
      if(current?.payload.link)return;
      await save(db,'photo',recordKey,key,{...reserved.payload,link,uploadedAt:new Date().toISOString()},reserved.actor);
    });
  }
  return json({uploaded:true,synced:await sync(key)});
}
export async function handleRequest(req:Request,context:{params:Promise<{path:string[]}>}) {
  try {
    const endpoint=(await context.params).path.join('/');
    if(req.method==='POST'){
      const endpointUrl=new URL(req.url);
      const protocol=process.env.VERCEL==='1'?'https:':endpointUrl.protocol;
      const host=req.headers.get('host')??endpointUrl.host;
      if(req.headers.get('origin')!==protocol+'//'+host)throw new RequestError(403,'Requests must come from this application.');
    }
    if(endpoint==='cron'&&req.method==='GET') {
      const secret=process.env.CRON_SECRET;
      const given=req.headers.get('authorization')??'';
      if(!secret||secret.length<32||!timingSafeEqual(createHash('sha256').update(given).digest(),createHash('sha256').update('Bearer '+secret).digest()))
        throw new RequestError(401,'Unauthorized.');
      const pending=(await database().query<{session_key:string}>(`SELECT DISTINCT session_key FROM bts_entry
        WHERE (kind <> 'draft' AND synced_version < version) OR kind = 'assignment' ORDER BY session_key LIMIT 75`)).rows;
      const systemUser={role:'admin',email:'google-sheet-sync',name:'Google Sheet sync',keyHash:''} as User;
      let failures=0;
      for(const {session_key:key} of pending){
        try{
          if(await publish(key))await importRatings(key,systemUser);
          if(!await sync(key))failures++;
        }catch{failures++;}
      }
      return json({sessions:pending.length,failures},failures?503:200);
    }
    if(endpoint==='login'&&req.method==='POST')return await login(req);
    if(endpoint==='logout'&&req.method==='POST')return new Response(null,{status:204,headers:{'Set-Cookie':cookieName+'=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'}});
    const user=viewer(req);
    if(!user)throw new RequestError(401,'Sign in to continue.');
    if(endpoint==='picture'&&req.method==='GET'){
      const id=z.uuid().parse(new URL(req.url).searchParams.get('id'));
      const r=(await database().query("SELECT payload, actor FROM bts_entry WHERE kind='photo' AND payload->>'photoId'=$1",[id])).rows[0];
      if(!r?.payload.galleryRow || !r.payload.link || (r.actor!==user.email && user.role!=='admin'))throw new RequestError(404,'Photo unavailable.');
      const jpeg=await readPhoto(r.payload.galleryRow,id,r.payload.hash);
      return new Response(new Uint8Array(jpeg),{headers:{'Content-Type':'image/jpeg','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
    }
    if(endpoint==='me'&&req.method==='GET')return json({name:user.name,email:user.email,role:user.role,mode:process.env.STUDY_MODE??'disabled',
      countingAllowed:process.env.STUDY_MODE==='test'||(process.env.STUDY_MODE==='field'&&process.env.FIELD_AUTHORIZED==='1'),
      videoAllowed:process.env.STUDY_MODE==='test'||(process.env.STUDY_MODE==='field'&&process.env.FIELD_AUTHORIZED==='1'&&process.env.FIELD_VIDEO_AUTHORIZED==='1')});
    if(endpoint==='dashboard'&&req.method==='GET'){
      if(user.role!=='admin')throw new RequestError(403,'Administrator access required.');
      const r=await database().query<RecordRow>("SELECT * FROM bts_entry WHERE kind IN ('plan','trash','audit','photo','assignment','rating','metrics','final') ORDER BY updated_at DESC LIMIT 400");
      return json({records:r.rows.map(({kind,session_key,payload,version,synced_version})=>({kind,session_key,payload,version,synced_version}))});
    }
    if((endpoint==='session'||endpoint==='schedule')&&req.method==='GET') {
      const params=new URL(req.url).searchParams;
      const s=sessionSchema.parse(Object.fromEntries(params));
      const key=sessionKey(s), rows=await list(database(),key);
      if(rows.some(r=>r.kind==='assignment'&&r.payload.reviewer===user.email))throw new RequestError(403,'Independent reviewers cannot open their assigned sessions.');
      if(endpoint==='schedule')return json({shifts:await schedule(s)});
      return json({records:rows});
    }
    requireStudyEnabled();
    if(endpoint==='session'&&req.method==='POST'){
      const body=await req.json();
      const rows=await list(database(),sessionKey(sessionSchema.parse(body)));
      if(rows.some(r=>r.kind==='assignment'&&r.payload.reviewer===user.email))throw new RequestError(403,'Independent reviewers cannot edit their assigned sessions.');
      return await update(body,user);
    }
    if(endpoint==='photo'&&req.method==='POST') return await addPhoto(req,user);
    throw new RequestError(404,'Page not found.');
  } catch(e) {
    if(e instanceof RequestError)return json({error:e.message},e.status);
    if(e instanceof z.ZodError)return json({error:e.issues[0]?.message??'Invalid request.'},400);
    const message=e instanceof Error?e.message:'';
    if(message==='Drive resource is not restricted to named accounts.'||message==='Google credentials are unconfigured.'||/^Google API returned HTTP \d+$/.test(message)||/^[A-Z_]+ is unconfigured\.$/.test(message))
      return json({error:message},503);
    console.error('Beyond the Sign request failed:',e instanceof Error ? e.name : 'Unknown');
    return json({error:'The request could not be completed. Retry or ask the study administrator.'},500);
  }
}
