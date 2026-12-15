export type SavedRecording<T>={id:string;owner:string;expires:number;blob:Blob;details:T};
function database() {
  return new Promise<IDBDatabase>((resolve,reject)=>{
    const r=indexedDB.open('bts-private-recordings',1);
    r.onupgradeneeded=()=>r.result.createObjectStore('sessions',{keyPath:'id'});
    r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
  });
}
async function edit<T>(mode:IDBTransactionMode, operation:(store:IDBObjectStore)=>IDBRequest<T>) {
  const db=await database();
  try{return await new Promise<T>((resolve,reject)=>{
    const tx=db.transaction('sessions',mode);
    const request=operation(tx.objectStore('sessions'));
    tx.oncomplete=()=>resolve(request.result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
  });}finally{db.close();}
}
export function storeRecording<T>(recording:SavedRecording<T>) { return edit('readwrite',s=>s.put(recording)); }
export async function recordings<T>(owner:string){
  const all=await edit('readonly',s=>s.getAll()) as SavedRecording<T>[];
  await Promise.all(all.filter(r=>r.expires<=Date.now()).map(r=>removeRecording(r.id)));
  return all.filter(r=>r.owner===owner&&r.expires>Date.now()).reverse();
}
export function removeRecording(id:string) { return edit('readwrite',s=>s.delete(id)); }
