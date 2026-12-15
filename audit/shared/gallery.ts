import sharp from 'sharp';
import {createHash} from 'node:crypto';
import {checkMasterAccess,readRows,sheetBatch} from './google';

const width=120, height=90, block=92, sheetId=781629413;
export const galleryEnabled=()=>process.env.STUDY_MODE==='test' &&
  digest(Buffer.from(process.env.MASTER_SHEET_ID??''))==='9dae14323cf21fcdb6ad5b45d43a378c6d46a1869b2c46b1390c1609c50c2bb5';
export const photoUrl=(row:number)=>'https://docs.google.com/spreadsheets/d/'+process.env.MASTER_SHEET_ID+'/edit#gid='+sheetId+'&range=A'+row;
const digest=(jpeg:Buffer)=>createHash('sha256').update(jpeg).digest('hex');
export async function readPhoto(row:number,id:string,hash:string) {
  if(!galleryEnabled()||!Number.isSafeInteger(row)||row<1) throw Error('Gallery unavailable');
  await checkMasterAccess();
  const rows=await readRows('MASTER',"'BTS Photos'!DQ"+row+':DS'+(row+block-1));
  if(rows[0]?.[0]!==id||rows[0]?.[1]!==hash)throw Error('Photo identity mismatch');
  const data=Buffer.from(rows.slice(1).flat().join(''),'base64');
  if(digest(data)!==hash) throw Error('Photo checksum mismatch');
  return data;
}
export async function writePhoto(jpeg:Buffer,id:string,row:number,label:string) {
  if(!galleryEnabled()) throw Error('Gallery unavailable');
  await checkMasterAccess();
  const hash=digest(jpeg);
  const occupied=await readRows('MASTER',"'BTS Photos'!DQ"+row+':DR'+row);
  if(occupied[0]?.[0]){
    await readPhoto(row,id,hash);
    return;
  }
  const chunks=jpeg.toString('base64').match(/.{1,40000}/g)??[];
  if(chunks.length>3*(block-1))throw Error('Photo too large');
  const rgb=await sharp(jpeg).resize(width,height,{fit:'contain',background:'#edf2f0'}).removeAlpha().raw().toBuffer();
  const start=row-1;
  const requests:unknown[]=[];
  const size=(a:number,b:number,pixelSize:number)=>({updateDimensionProperties:{range:{sheetId,dimension:'ROWS',startIndex:a,endIndex:b},properties:{pixelSize},fields:'pixelSize'}});
  requests.push(size(start,start+1,36),size(start+1,start+height+1,5),size(start+height+1,start+block,16));
  const header={sheetId,startRowIndex:start,endRowIndex:start+1,startColumnIndex:0,endColumnIndex:width};
  requests.push({mergeCells:{range:header,mergeType:'MERGE_ALL'}},
    {updateCells:{start:{sheetId,rowIndex:start,columnIndex:0},rows:[{values:[{userEnteredValue:{stringValue:label},userEnteredFormat:{backgroundColor:{red:0.04,green:0.22,blue:0.2},verticalAlignment:'MIDDLE',horizontalAlignment:'CENTER',textFormat:{bold:true,fontSize:11,foregroundColor:{red:1,green:1,blue:1}}}}]}],fields:'userEnteredValue,userEnteredFormat'}});
  const rows=Array.from({length:height},(_,y)=>({values:Array.from({length:width},(_,x)=>{
    const i=3*(y*width+x);
    return {userEnteredFormat:{backgroundColor:{red:rgb[i]/255,green:rgb[i+1]/255,blue:rgb[i+2]/255}}};
  })}));
  requests.push({updateCells:{start:{sheetId,rowIndex:start+1,columnIndex:0},rows,fields:'userEnteredFormat.backgroundColor'}});
  const text=(value:string)=>({userEnteredValue:{stringValue:value}});
  const stored=[{values:[text(id),text(hash),text(String(jpeg.length))]}];
  for(let i=0;i<chunks.length;i+=3)stored.push({values:chunks.slice(i,i+3).map(text)});
  requests.push({updateCells:{start:{sheetId,rowIndex:start,columnIndex:width},rows:stored,fields:'userEnteredValue'}});
  await sheetBatch('MASTER',requests);
  await readPhoto(row,id,hash);
}
