import { OAuth2Client } from 'google-auth-library';

let uploader: OAuth2Client | undefined;
async function photoHeaders() {
  if (!uploader) {
    const {client_id,client_secret,refresh_token}=JSON.parse(env('PHOTO_OAUTH_JSON'));
    if(!client_id||!client_secret||!refresh_token)throw new Error('Missing photo credentials');
    const account=new OAuth2Client(client_id,client_secret);
    account.setCredentials({refresh_token});
    const response=await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)',{
      headers:new Headers(await account.getRequestHeaders()),redirect:'error',cache:'no-store',
    });
    if(!response.ok||(await response.json()).user?.emailAddress?.toLowerCase()!==env('PHOTO_OAUTH_EMAIL').toLowerCase())
      throw new Error('Photo account mismatch');
    uploader=account;
  }
  return new Headers(await uploader.getRequestHeaders());
}
import { GoogleAuth } from 'google-auth-library';

let auth: GoogleAuth | undefined;
const sheets = 'https://sheets.googleapis.com/v4/spreadsheets';
const drive = 'https://www.googleapis.com/drive/v3';
export class GoogleError extends Error {
  constructor(public status: number) { super('Google API returned HTTP '+status); }
}
async function google<T>(url:string, method='GET', body?:BodyInit, contentType='application/json',asOwner=false): Promise<T> {
  if (!auth) {
    const credentialJson=process.env.GOOGLE_CREDENTIALS_JSON;
    const clientEmail=process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
    const privateKey=process.env.GOOGLE_PRIVATE_KEY;
    const credentials=credentialJson
      ? JSON.parse(credentialJson)
      : clientEmail&&privateKey
        ? {type:'service_account',client_email:clientEmail,private_key:privateKey.replace(/\\n/g,'\n')}
        : undefined;
    if(!credentials)throw new Error('Google credentials are unconfigured.');
    auth = new GoogleAuth({credentials,scopes:[
      'https://www.googleapis.com/auth/spreadsheets','https://www.googleapis.com/auth/drive',
    ]});
  }
  const client = await auth.getClient();
  const authorization = asOwner ? await photoHeaders() : await client.getRequestHeaders();
  const headers = new Headers(authorization);
  if (body) headers.set('Content-Type',contentType);
  const r = await fetch(url,{method,headers,body,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(20000)});
  if (!r.ok) throw new GoogleError(r.status);
  return r.status===204?undefined as T:await r.json() as T;
}
function env(key:string) {
  const value=process.env[key];
  if (!value) throw new Error(key+' is unconfigured.');
  return value;
}
const workbook = (which:'MASTER'|'SIGNUP') => sheets+'/'+encodeURIComponent(env(which+'_SHEET_ID'));
export async function readRows(which:'MASTER'|'SIGNUP', range:string) {
  const response=await google<{values?:Array<Array<string|number|boolean>>}>(workbook(which)+'/values/'+encodeURIComponent(range));
  return response.values??[];
}
export async function writeRows(which:'MASTER'|'SIGNUP',range:string, values:unknown[][]) {
  await google(workbook(which)+'/values/'+encodeURIComponent(range)+'?valueInputOption=RAW','PUT',JSON.stringify({values}));
}
export async function sheetBatch(which:'MASTER'|'SIGNUP',requests:unknown[]) {
  return google<{replies:Array<Record<string,unknown>>}>(workbook(which)+':batchUpdate','POST',JSON.stringify({requests}));
}
export async function requireRestrictedDrive(id:string) {
  let pageToken:string|undefined;
  do {
    const url=new URL(drive+'/files/'+encodeURIComponent(id)+'/permissions');
    url.searchParams.set('supportsAllDrives','true');
    url.searchParams.set('fields','nextPageToken,permissions(type,role)');
    if(pageToken)url.searchParams.set('pageToken',pageToken);
    const response=await google<{nextPageToken?:string;permissions?:Array<{type:string}>}>(url.toString());
    if(!response.permissions?.length||response.permissions.some(p=>p.type==='anyone'||p.type==='domain'))
      throw new Error('Drive resource is not restricted to named accounts.');
    pageToken=response.nextPageToken;
  }while(pageToken);
}
export const checkPhotoFolder=()=>requireRestrictedDrive(env('PHOTOS_FOLDER_ID'));
export const checkMasterAccess=()=>requireRestrictedDrive(env('MASTER_SHEET_ID'));
export const checkSignupAccess=()=>requireRestrictedDrive(env('SIGNUP_SHEET_ID'));
export async function allocateDriveId() {
  const {ids}=await google<{ids:[string]}>(drive+'/files/generateIds?count=1&space=drive','GET',undefined,undefined,true);
  return ids[0];
}
export async function uploadPhoto(id:string, filename:string, data:Buffer, metadata:Record<string,string>) {
  const folder = env('PHOTOS_FOLDER_ID');
  await requireRestrictedDrive(folder);
  const boundary = 'bts_'+crypto.randomUUID();
  const head=Buffer.from('--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify({
    id,name:filename,parents:[folder],mimeType:'image/jpeg',appProperties:metadata,
  })+'\r\n--'+boundary+'\r\nContent-Type: image/jpeg\r\n\r\n');
  try {
    await google('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true','POST',
      new Uint8Array(Buffer.concat([head,data,Buffer.from('\r\n--'+boundary+'--\r\n')])), 'multipart/related; boundary='+boundary,true);
  } catch(error) {
    if (!(error instanceof GoogleError) || error.status!==409) throw error;
  }
  const saved=await google<{parents:string[];size:string;appProperties:Record<string,string>;ownedByMe:boolean}>(
    drive+'/files/'+encodeURIComponent(id)+'?fields=parents,size,appProperties,ownedByMe','GET',undefined,undefined,true);
  if(!saved.ownedByMe || !saved.parents?.includes(folder) || Number(saved.size)!==data.length || saved.appProperties?.photoId!==metadata.photoId)
    throw new Error('Drive upload verification failed');
  await requireRestrictedDrive(id);
  return 'https://drive.google.com/file/d/'+id+'/view';
}
export async function grantReview(fileId:string,email:string) {
  await checkPhotoFolder();
  await requireRestrictedDrive(fileId);
  const endpoint=drive+'/files/'+encodeURIComponent(fileId)+'/permissions';
  const {permissions=[]}=await google<{permissions?:Array<{id:string,emailAddress?:string}>}>(endpoint+'?supportsAllDrives=true&fields=permissions(id,emailAddress)');
  const existing=permissions.find(p=>p.emailAddress?.toLowerCase()===email);
  if (existing) return existing.id;
  const access=await google<{id:string}>(endpoint+'?sendNotificationEmail=false&supportsAllDrives=true','POST',JSON.stringify({type:'user',role:'reader',emailAddress:email}));
  return access.id;
}
